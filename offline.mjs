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
  assert.equal(calls.length,3)
  assert.equal(calls[2].provider,vision.provider)
  assert.equal(s.surface.replaceGeneration,3)
  console.log('PASS: switching away from the last answer route still compacts via Basic default')
  const runVision = () => ctx.waterfall('agent/pre-step',{agent:{session:s},signal,modelSelection:vision},()=>Promise.resolve('entered'))
  for (let step=216; step<=280; step++) toolStep(step, vision)
  const before = [...s.surface.nodes]
  fail = true
  assert.equal(await runVision(),'entered')
  assert.equal(calls.length,4)
  assert.equal(calls[3].provider,vision.provider)
  assert.deepEqual(s.surface.nodes,before)
  assert.equal(s.snapshotEvents().at(-1).type,'compaction/end')
  assert.match(s.snapshotEvents().at(-1).data.error,/offline injected failure/)
  toolStep(281,vision)
  await runVision()
  assert.equal(calls.length,4)
  console.log('PASS: no cross-provider summary, failed summary closed, next step did not retry')

  fail = false
  s.append('turn/end',{turn:1,reason:{kind:'completed'}})
  await ctx.compaction.compactNow({session:s,runMaintenance:fn=>fn(signal)},signal)
  assert.equal(calls.length,5)
  assert.equal(s.surface.replaceGeneration,4)
  assert.equal(s.deriveMessages()[1].source.kind,'compact-checkpoint')
  console.log('PASS: idle Basic compactNow remains available after a failed automatic attempt')

  // Only two new answers, but enough tokens to trip Basic's native headroom rule.
  contextWindow = 100000
  s.append('turn/start',{turn:2})
  s.append('request/header',{header:{config:vision}})
  for (const step of [282,283]) {
    const position = {turn:2,step}
    s.append('step/start',position)
    const content = [{type:'text',text:'x'.repeat(step===282 ? 150000 : 72000)}]
    append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
    append('assistant/message',{...position,message:llm.createAssistantMessage({source:vision,content:[{type:'text',text:'ok'}]})})
    s.append('step/end',position)
  }
  assert.ok(ctx.tokenMeter.measure(s).totalTokens > 34464)
  await runVision()
  assert.equal(s.surface.replaceGeneration,5)
  assert.equal(calls.length,6)
  assert.ok(ctx.tokenMeter.measure(s).totalTokens < 34464)
  console.log('PASS: native token-pressure compaction still runs below 85 replies')
} finally {
  detach?.()
  await data?.close()
  await ctx.fiber.dispose()
}

async function checkSwitchRecovery(resets, enableBackup) {
  const host = new Context()
  const target = {provider:'openminds',model:'gpt-6.1-sol'}
  const backup = {provider:'offline-backup',model:'summary-only'}
  const routes = []
  class ResettingLLM extends Offline {
    async resolveModelInfo(provider) {
      return {context:{contextWindow:provider===target.provider ? 100000 : 500000}}
    }
    async *stream(options) {
      const {provider,model,purpose} = options
      assert.equal(purpose,'compaction')
      routes.push({provider,model})
      if (provider===source.provider && routes.length<=resets) {
        throw Object.assign(Error('Connection error: TLS handshake reset (ECONNRESET)'),{code:'ECONNRESET'})
      }
      yield {type:'text-delta',index:0,text:'Recovered checkpoint.'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  let storage, leave
  try {
    for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-token-meter']) await host.plugin(mod(name).default)
    await host.plugin(ResettingLLM)
    await host.plugin(mod('dsh-compaction-basic').default)
    await host.plugin(plugin,enableBackup ? {fallbackProvider:backup.provider,fallbackModel:backup.model} : {})
    storage = await host.sessionData.create(mod('dsh-session').buildSessionHeader('offline-switch'))
    const s = host.sessions.prepare(storage,{mode:'create'})
    await storage.flush()
    leave = host.sessions.enter(s)
    host.sessions.announce(s)
    const append = (type,payload) => s.append(type,payload,{surfaceOp:'append'})
    s.append('turn/start',{turn:1})
    append('system/message',{message:llm.createSystemMessage('offline')})
    s.append('request/header',{header:{config:source}})
    for (const step of [1,2]) {
      const position = {turn:1,step}
      s.append('step/start',position)
      const content = [{type:'text',text:'x'.repeat(step===1 ? 150000 : 72000)}]
      append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
      append('assistant/message',{...position,message:llm.createAssistantMessage({source,content:[{type:'text',text:'ok'}]})})
      s.append('step/end',position)
    }
    assert.equal(s.deriveMessages().filter(m=>m.role==='assistant').length,2)
    assert.ok(host.tokenMeter.measure(s).totalTokens > 34464)
    const decision = host.waterfall('agent/pre-step',{agent:{session:s},signal,modelSelection:target},async ()=>'entered')
    if (resets===2 && !enableBackup) {
      await assert.rejects(decision,{code:'MODEL_SWITCH_COMPACTION_FAILED'})
      assert.deepEqual(routes,[source,source])
      assert.equal(s.surface.replaceGeneration,0)
      console.log('PASS: no implicit backup, failed switch preserves history')
      return
    }
    assert.equal(await decision,'entered')
    assert.deepEqual(routes,resets===1 ? [source,source] : [source,source,backup])
    const summaries = s.snapshotEvents().filter(e=>e.type==='compaction/summary')
    assert.equal(summaries.length,1)
    const {provider,model} = summaries[0].data
    assert.deepEqual({provider,model},resets===1 ? source : backup)
    assert.equal(s.surface.replaceGeneration,1)
    assert.ok(host.tokenMeter.measure(s).totalTokens < 34464)
    console.log('PASS: OpenMinds switch recovered via',provider,model)
  } finally {
    leave?.()
    await storage?.close()
    await host.fiber.dispose()
  }
}
await checkSwitchRecovery(1,true)
await checkSwitchRecovery(2,true)
await checkSwitchRecovery(2,false)

async function checkTurnLimitRecovery() {
  const host = new Context()
  const routes = []
  class UpstreamFailureLLM extends Offline {
    async *stream({provider,model,purpose}) {
      routes.push({provider,model,purpose})
      if (routes.length<=2) {
        const failure = {code:'UNKNOWN',message:'upstream_error: Upstream request failed'}
        yield {type:'finish',reason:{kind:'error',failure}}
        return
      }
      yield {type:'text-delta',index:0,text:'Recovered checkpoint.'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  let storage, leave
  try {
    for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-token-meter']) await host.plugin(mod(name).default)
    await host.plugin(UpstreamFailureLLM)
    await host.plugin(mod('dsh-compaction-basic').default)
    await host.plugin(plugin,{})
    storage = await host.sessionData.create(mod('dsh-session').buildSessionHeader('offline-turn-limit'))
    const s = host.sessions.prepare(storage,{mode:'create'})
    await storage.flush()
    leave = host.sessions.enter(s)
    host.sessions.announce(s)
    const agent = {session:s}
    const append = (type,payload) => s.append(type,payload,{surfaceOp:'append'})
    s.append('turn/start',{turn:1})
    append('system/message',{message:llm.createSystemMessage('offline')})
    s.append('request/header',{header:{config:source}})
    for (let step=1; step<=85; step++) {
      const position = {turn:1,step}
      const content = [{type:'text',text:`message ${step}`}]
      s.append('step/start',position)
      append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
      append('assistant/message',{...position,message:llm.createAssistantMessage({source,content})})
      s.append('step/end',position)
    }
    const before = s.deriveMessages()
    const position = {turn:1,step:86}
    const proposal = {agent,...position,signal,modelSelection:source,messages:[]}
    assert.equal(await host.waterfall('agent/pre-step',proposal,async ()=>'entered'),'entered')
    const route = {...source,purpose:'compaction'}
    assert.deepEqual(routes,[route,route])
    assert.deepEqual(s.deriveMessages(),before)
    assert.match(s.snapshotEvents().at(-1).data.error,/Upstream request failed/)

    s.append('step/start',position)
    const prompt = llm.createUserMessage({source:{kind:'user'},content:[{type:'text',text:'continue'}]})
    append('user/message',prompt)
    const failure = {code:'INVALID_REQUEST',message:'xingchiapi API error (400): {"code":"session_turn_limit_exceeded","message":"当前会话模型已回复100轮，达到上限。"}'}
    let delegated = 0
    const reject = () => host.waterfall('agent/request-error',{
      agent,...position,provider:source.provider,failure,retryPolicy:undefined,signal
    },async () => { delegated++ })
    assert.deepEqual(await reject(),{kind:'retry'})
    assert.equal(delegated,0)
    assert.deepEqual(routes,[route,route,route])
    assert.equal(s.surface.replaceGeneration,1)
    assert.equal(s.deriveMessages()[1].source.kind,'compact-checkpoint')
    assert.deepEqual(s.deriveMessages().slice(2),[...before.slice(-40),prompt])
    assert.equal(await reject(),undefined)
    assert.equal(delegated,1)
    assert.equal(routes.length,3)
    assert.equal(s.surface.replaceGeneration,1)
    console.log('PASS: two upstream failures at 85, turn limit recovers once and retains the pending prompt')
  } finally {
    leave?.()
    await storage?.close()
    await host.fiber.dispose()
  }
}
await checkTurnLimitRecovery()

async function checkSmallBudgetSwitch() {
  const root = new Context()
  const host = root.isolate('compaction')
  const target = {provider:'openminds',model:'gpt-6.1-sol'}
  const routes = []
  class BudgetLLM extends Offline {
    async resolveModelInfo(provider,model) {
      return provider===target.provider && model===target.model
        ? {context:{contextWindow:128000},defaultMaxTokens:56000}
        : {context:{contextWindow:500000}}
    }
    async *stream({provider,model,purpose}) {
      routes.push({provider,model,purpose})
      yield {type:'text-delta',index:0,text:'Small budget checkpoint.'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  let storage, leave
  try {
    for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-token-meter']) await host.plugin(mod(name).default)
    await host.plugin(BudgetLLM)
    await root.plugin(mod('dsh-compaction-basic').default)
    await root.plugin(plugin,{})
    await host.plugin(mod('dsh-compaction-basic').default)
    assert.notEqual(root.compaction,host.compaction)
    const config = host.compaction.config
    const original = JSON.stringify(config)
    assert.equal(72000-config.headroomTokens,6464)
    assert.equal(Math.floor(72000*config.retainRatio),11520)
    storage = await host.sessionData.create(mod('dsh-session').buildSessionHeader('offline-small-budget'))
    const s = host.sessions.prepare(storage,{mode:'create'})
    await storage.flush()
    leave = host.sessions.enter(s)
    host.sessions.announce(s)
    const agent = {session:s}
    const append = (type,payload) => s.append(type,payload,{surfaceOp:'append'})
    s.append('turn/start',{turn:1})
    append('system/message',{message:llm.createSystemMessage('offline')})
    s.append('request/header',{header:{config:source}})
    const switchModel = async step => {
      const proposal = {agent,turn:1,step,signal,modelSelection:target,messages:[]}
      assert.equal(await host.waterfall('agent/pre-step',proposal,async ()=>'entered'),'entered')
      assert.equal(host.compaction.config,config)
      assert.equal(JSON.stringify(host.compaction.config),original)
    }
    // Host-only recovery cannot reach the preset's isolated Basic instance.
    await assert.rejects(switchModel(1),{
      code:'MODEL_SWITCH_COMPACTION_FAILED',message:/11520.*6464/
    })
    await host.plugin(plugin,{})
    await switchModel(1)
    assert.deepEqual(routes,[])
    assert.equal(s.surface.replaceGeneration,0)
    console.log('PASS: 72000 message budget permits short OpenMinds switch without changing Basic defaults')

    for (let step=1; step<=10; step++) {
      const position = {turn:1,step}
      s.append('step/start',position)
      const content = [{type:'text',text:'x'.repeat(32000)}]
      append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
      append('assistant/message',{...position,message:llm.createAssistantMessage({source,content:[{type:'text',text:'ok'}]})})
      s.append('step/end',position)
    }
    assert.ok(host.tokenMeter.measure(s).totalTokens>72000)
    await switchModel(11)
    assert.deepEqual(routes,[{...source,purpose:'compaction'}])
    assert.equal(s.surface.replaceGeneration,1)
    assert.equal(s.deriveMessages()[1].source.kind,'compact-checkpoint')
    assert.ok(host.tokenMeter.measure(s).totalTokens<57600)
    console.log('PASS: 72000 message budget still triggers real Basic compaction for long OpenMinds switches')
  } finally {
    leave?.()
    await storage?.close()
    await host.fiber.dispose()
  }
}
await checkSmallBudgetSwitch()

async function checkClientNotAllowedSwitch(ordinary403 = false) {
  const host = new Context()
  const target = {provider:'openminds',model:'gpt-6.1-sol'}
  const routes = []
  class ClientPolicyLLM extends Offline {
    async *stream({provider,model,purpose}) {
      routes.push({provider,model,purpose})
      if (routes.length === 1) {
        const code = ordinary403 ? 'invalid_api_key' : 'client_not_allowed'
        throw Object.assign(Error(`xingchiapi API error (403): {"code":"${code}"}`),{status:403})
      }
      yield {type:'text-delta',index:0,text:'OpenMinds checkpoint.'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  let storage, leave
  try {
    for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-token-meter']) await host.plugin(mod(name).default)
    await host.plugin(ClientPolicyLLM)
    await host.plugin(mod('dsh-compaction-basic').default)
    await host.plugin(plugin,{})
    const config = host.compaction.config
    const original = JSON.stringify(config)
    storage = await host.sessionData.create(mod('dsh-session').buildSessionHeader('offline-client-policy'))
    const s = host.sessions.prepare(storage,{mode:'create'})
    await storage.flush()
    leave = host.sessions.enter(s)
    host.sessions.announce(s)
    const append = (type,payload) => s.append(type,payload,{surfaceOp:'append'})
    s.append('turn/start',{turn:1})
    append('system/message',{message:llm.createSystemMessage('offline')})
    s.append('request/header',{header:{config:source}})
    for (const step of [1,2]) {
      const position = {turn:1,step}
      s.append('step/start',position)
      const content = [{type:'text',text:'x'.repeat(step===1 ? 150000 : 72000)}]
      append('user/message',llm.createUserMessage({source:{kind:'user'},content}))
      append('assistant/message',{...position,message:llm.createAssistantMessage({source,content:[{type:'text',text:'ok'}]})})
      s.append('step/end',position)
    }
    const proposal = {agent:{session:s},turn:1,step:3,signal,modelSelection:target,messages:[]}
    if (ordinary403) {
      await assert.rejects(host.waterfall('agent/pre-step',proposal,async ()=>'entered'),/403/)
      assert.deepEqual(routes,[{...source,purpose:'compaction'}])
      assert.equal(s.surface.replaceGeneration,0)
      assert.equal(JSON.stringify(host.compaction.config),original)
      console.log('PASS: ordinary 403 stays on xingchiapi without cross-route retry')
    } else {
      assert.equal(await host.waterfall('agent/pre-step',proposal,async ()=>'entered'),'entered')
      assert.deepEqual(routes,[{...source,purpose:'compaction'}, {...target,purpose:'compaction'}])
      assert.equal(routes.length,2)
      assert.equal(routes[1].provider,'openminds')
      const summary = s.snapshotEvents().filter(e=>e.type==='compaction/summary').at(-1).data
      assert.deepEqual({provider:summary.provider,model:summary.model},target)
      assert.equal(s.surface.replaceGeneration,1)
      assert.equal(s.deriveMessages()[1].source.kind,'compact-checkpoint')
      assert.equal(JSON.stringify(host.compaction.config),original)
      console.log('PASS: client_not_allowed switches Basic compaction once to OpenMinds')
    }
  } finally {
    leave?.()
    await storage?.close()
    await host.fiber.dispose()
  }
}
await checkClientNotAllowedSwitch()
await checkClientNotAllowedSwitch(true)

async function checkPausedModelManual() {
  const host = new Context()
  const paused = {provider:'openminds',model:'gpt-6.3-astra'}
  const routes = []
  class PausedModelLLM extends Offline {
    async *stream({provider,model,purpose}) {
      routes.push({provider,model,purpose})
      if (routes.length === 1) throw Object.assign(Error(
        'openminds API error (400): {"code":"invalid_request_error","message":"gpt-6.3-astra 已暂停使用，恢复时间另行通知。请改用 gpt-6-astra (Codex 输入 /model 切换)。"}',
      ),{status:400})
      yield {type:'text-delta',index:0,text:'Replacement model checkpoint.'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  let storage, leave
  try {
    for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-token-meter']) await host.plugin(mod(name).default)
    await host.plugin(PausedModelLLM)
    await host.plugin(mod('dsh-compaction-basic').default)
    await host.plugin(plugin,{})
    storage = await host.sessionData.create(mod('dsh-session').buildSessionHeader('offline-paused-model'))
    const s = host.sessions.prepare(storage,{mode:'create'})
    await storage.flush()
    leave = host.sessions.enter(s)
    host.sessions.announce(s)
    const append = (type,payload) => s.append(type,payload,{surfaceOp:'append'})
    s.append('turn/start',{turn:1})
    append('system/message',{message:llm.createSystemMessage('offline')})
    s.append('request/header',{header:{config:paused}})
    for (let step=1; step<=3; step++) {
      const position = {turn:1,step}
      s.append('step/start',position)
      append('user/message',llm.createUserMessage({source:{kind:'user'},content:[{type:'text',text:`question ${step} ${'context '.repeat(2000)}`}]}))
      append('assistant/message',{...position,message:llm.createAssistantMessage({source:paused,content:[{type:'text',text:`answer ${step}`} ]})})
      s.append('step/end',position)
    }
    s.append('turn/end',{turn:1,reason:{kind:'completed'}})
    const agent = {session:s,runMaintenance:task=>task(signal)}
    const result = await host.compaction.compactNow(agent,signal)
    assert.ok(result)
    assert.deepEqual(routes,[
      {...paused,purpose:'compaction'},
      {provider:'openminds',model:'gpt-6-astra',purpose:'compaction'},
    ])
    const summary = s.snapshotEvents().filter(e=>e.type==='compaction/summary').at(-1).data
    assert.equal(summary.model,'gpt-6-astra')
    console.log('PASS: manual /compact retries a provider-paused Basic summary model once using its recommendation')
  } finally {
    leave?.()
    await storage?.close()
    await host.fiber.dispose()
  }
}
await checkPausedModelManual()
