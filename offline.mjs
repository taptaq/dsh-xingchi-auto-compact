import {createRequire} from 'node:module'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import * as plugin from './index.js'
const req = createRequire(join(process.env.DSH_INSTALL_DIR,'package.json'))
const mod = id => req('@deepseek-ai/' + id)
assert.equal(req('./package.json').version, '0.3.0-rc.1')
const {Context, Service} = mod('cordis')
const llm = mod('dsh-llm')
const ctx = new Context()
const calls = []
const source = {provider:'xingchiapi',model:'offline'}
const alias = {...source,provider:'my-xingchi-alias'}
const providerIds = [source.provider,'xingchiapi-vision',alias.provider]
const signal = new AbortController().signal
let fail = false
let contextWindow = 500000
class Offline extends Service {
  constructor(ctx) { super(ctx,'llm') }
  imageRequestPricing() { return undefined }
  async resolveModelInfo() { return {context:{contextWindow}} }
  async *stream(options) {
    calls.push(options)
    if (fail) throw Error('offline injected failure')
    yield {type:'text-delta',index:0,text:'Offline checkpoint.'}
    yield {type:'finish',reason:{kind:'stop'}}
  }
}
let data, detach
try {
  for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-token-meter']) await ctx.plugin(mod(name).default)
  await ctx.plugin(Offline)
  await ctx.plugin(mod('dsh-compaction-basic').default)
  await ctx.plugin(plugin,{providerIds})
  console.log('Mounted engine:',ctx.compaction.constructor.name)
  assert.equal(ctx.get('sessionPersistence'), undefined)
  data = await ctx.sessionData.create(mod('dsh-session').buildSessionHeader('offline-check'))
  const s = ctx.sessions.prepare(data,{mode:'create'})
  await data.flush()
  detach = ctx.sessions.enter(s)
  ctx.sessions.announce(s)
  const append = (type, payload) => s.append(type,payload,{surfaceOp:'append'})
  s.append('turn/start',{turn:1})
  append('system/message',{message:llm.createSystemMessage('offline')})
  s.append('request/header',{header:{config:source}})
  const run = (modelSelection=source) => ctx.waterfall('agent/pre-step',{agent:{session:s},signal,modelSelection},()=>Promise.resolve('entered'))
  for (let step=1; step<=85; step++) {
    const position = {turn:1,step}
    s.append('step/start',position)
    const content = [{type:'text',text:`message ${step}`}]
    append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
    append('assistant/message',{...position,message:llm.createAssistantMessage({source,content})})
    s.append('step/end',position)
    if (step===84) { assert.equal(await run(),'entered'); assert.equal(calls.length,0) }
  }
  const tail = s.deriveMessages().slice(-40)
  assert.equal(await run(),'entered')
  assert.deepEqual(s.snapshotEvents().slice(-4).map(e=>e.type),['compaction/start','compaction/summary','user/message','compaction/end'])
  assert.equal(calls.length,1)
  assert.equal(calls[0].purpose,'compaction')
  assert.equal(calls[0].provider,source.provider)
  assert.equal(calls[0].signal,signal)
  assert.equal(calls[0].messages.filter(m=>m.role==='assistant').length,65)
  assert.equal(s.surface.replaceGeneration,1)
  assert.equal(s.deriveMessages()[1].source.kind,'compact-checkpoint')
  assert.deepEqual(s.deriveMessages().slice(2),tail)
  assert.equal(await run(),'entered')
  assert.equal(calls.length,1)
  console.log('PASS: real Cordis + Basic + token meter + memory session; 84 → 85 → 20')

  // A second threshold in the same turn must consume the prior checkpoint, not old log events.
  function toolStep(step, route = source) {
    const position = {turn:1,step}
    const id = `tool-${step}`
    const content = [{type:'tool-call', id, name:'demo', arguments:JSON.stringify({step})}]
    s.append('step/start',position)
    append('assistant/message',{...position,message:llm.createAssistantMessage({source:route,content})})
    const message = llm.createToolResultMessage({callId:id,content:[{type:'text',text:'offline response'}],isError:false})
    append('tool/result',{ ...position, message, callId:id })
    s.append('step/end',position)
  }
  for (let step=86; step<=150; step++) toolStep(step,alias)
  assert.ok(Number.isFinite(ctx.tokenMeter.measure(s).totalTokens))
  const toolTail = s.deriveMessages().slice(-40)
  assert.equal(await run(alias),'entered')
  assert.equal(calls.length,2)
  assert.equal(calls[1].provider,alias.provider)
  assert.equal(calls[1].messages[1].source.kind,'compact-checkpoint')
  assert.equal(calls[1].messages.filter(m=>m.role==='tool').length,45)
  assert.equal(s.surface.replaceGeneration,2,s.snapshotEvents().at(-1).data.error)
  assert.equal(s.deriveMessages().length,42)
  assert.deepEqual(s.deriveMessages().slice(2),toolTail)
  console.log('PASS: configured custom provider alias summarizes through Basic; tool pairs retained')

  const vision = {...source,provider:'xingchiapi-vision'}
  for (let step=151; step<=215; step++) toolStep(step, vision)
  await run()
  assert.equal(calls.length,2)
  const runVision = () => ctx.waterfall('agent/pre-step',{agent:{session:s},signal,modelSelection:vision},()=>Promise.resolve('entered'))
  const before = [...s.surface.nodes]
  fail = true
  assert.equal(await runVision(),'entered')
  assert.equal(calls.length,3)
  assert.equal(calls[2].provider,vision.provider)
  assert.deepEqual(s.surface.nodes,before)
  assert.equal(s.snapshotEvents().at(-1).type,'compaction/end')
  assert.match(s.snapshotEvents().at(-1).data.error,/offline injected failure/)
  toolStep(216,vision)
  await runVision()
  assert.equal(calls.length,3)
  console.log('PASS: no cross-provider summary, failed summary closed, next step did not retry')

  fail = false
  s.append('turn/end',{turn:1,reason:{kind:'completed'}})
  await ctx.compaction.compactNow({session:s,runMaintenance:fn=>fn(signal)},signal)
  assert.equal(calls.length,4)
  assert.equal(s.surface.replaceGeneration,3)
  assert.equal(s.deriveMessages()[1].source.kind,'compact-checkpoint')
  console.log('PASS: idle Basic compactNow remains available after a failed automatic attempt')

  // Only two new answers, but enough tokens to trip Basic's native headroom rule.
  contextWindow = 100000
  s.append('turn/start',{turn:2})
  s.append('request/header',{header:{config:vision}})
  for (const step of [217,218]) {
    const position = {turn:2,step}
    s.append('step/start',position)
    const content = [{type:'text',text:'x'.repeat(step===217 ? 150000 : 72000)}]
    append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
    append('assistant/message',{...position,message:llm.createAssistantMessage({source:vision,content:[{type:'text',text:'ok'}]})})
    s.append('step/end',position)
  }
  assert.ok(ctx.tokenMeter.measure(s).totalTokens > 34464)
  await runVision()
  assert.equal(s.surface.replaceGeneration,4)
  assert.equal(calls.length,5)
  assert.ok(ctx.tokenMeter.measure(s).totalTokens < 34464)
  console.log('PASS: native token-pressure compaction still runs below 85 replies')
} finally {
  detach?.()
  await data?.close()
  await ctx.fiber.dispose()
}
