import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply, Config, defaultProviders, inject } from './index.js'

const chat = 'xingchiapi', vision = 'xingchiapi-vision'
const answer = (content = [{ type: 'text', text: 'ok' }]) => ({ role: 'assistant', content })
const call = id => ({ type: 'tool-call', id, name: 'demo', arguments: '{}' })
const result = toolCallId => ({ role: 'tool', toolCallId, content: [] })
const user = n => ({ role: 'user', n })

function sessionWith(n, {system = true, provider = chat, tools = false} = {}) {
  const surface = { nodes: [], replaceGeneration: 0 }
  const events = []
  const route = { provider, model: 'offline' }
  const state = { value: route, meta: { registered: true } }
  function add(message, type = message.role + '/message') {
    const seq = events.length
    events.push({ seq, message, type }, { seq: seq + 1, type: 'step/end' })
    surface.nodes.push(seq)
    return seq
  }
  if (system) add({ role: 'system' })
  for (let i = 0; i < n; i++) {
    if (tools) {
      add(answer([call(`a-${i}`), call(`b-${i}`)]))
      add(result(`b-${i}`)); add(result(`a-${i}`))
    } else {
      add(user(i)); add(answer())
    }
  }
  const session = {
    surface, add, route, events, state,
    requestHeader: () => ({config:route}),
    get seq() { return events.length },
    deriveMessages: () => surface.nodes.map(i => events[i].message).filter(Boolean),
    deriveEventMessage: e => e.message,
    readonlyView: () => ({
      getState: key => key === 'compactionAnsweredRoute' ? state : undefined,
      readEvents: async (a,b) => events.slice(a,b)
    }),
    replace(start, end) {
      const a = surface.nodes.indexOf(start), b = surface.nodes.indexOf(end)
      assert.ok(a >= 0 && b >= a)
      const seq = events.length
      events.push({seq, message: user('checkpoint'), type: 'user/message'})
      surface.nodes.splice(a,b-a+1,seq)
      surface.replaceGeneration++
    }
  }
  return session
}

function harness(session, impl, providerIds = defaultProviders) {
  let middleware, onError
  const calls = [], warnings = [], infos = []
  const config = { auto: true, modelPolicies: [], summarizationProvider: '' }
  const ctx = {
    logger: { warn: s => warnings.push(s), info: s => infos.push(s) },
    on(key, fn) {
      if (key==='agent/request-error') { onError=fn; return }
      assert.equal(key,'agent/pre-step'); middleware = fn
    },
    compaction: {
      constructor: { name: 'BasicCompactionEngine' },
      config,
      async compactRegion(start, end, agent, signal) {
        calls.push({ start, end, agent, signal })
        if (impl) return impl(start,end,agent,signal)
        agent.session.replace(start,end)
      }
    }
  }
  apply(ctx, { providerIds })
  const run = (provider = chat, next = () => 'ok', signal = new AbortController().signal, current = session) =>
    middleware({ agent: { session: current }, signal, modelSelection: { provider, model: 'offline' } },next)
  const limit = (overrides={})=>onError({agent:{session},provider:chat,turn:1,step:1,signal:new AbortController().signal,
    failure:{code:'INVALID_REQUEST',message:'xingchiapi API error (400): {"code":"session_turn_limit_exceeded"}'},...overrides},async()=>'delegated')
  return {run, limit, calls, warnings, infos, config, engine:ctx.compaction}
}
const replies = s => s.deriveMessages().filter(m => m.role === 'assistant').length

test('Xingchi recovery is mounted inside the isolated standard compaction group', () => {
  const patch = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
  for (const id of ['standard','chat','ptc','minimal','cordis']) {
    assert.match(patch, new RegExp(`^- id: preset-${id}$`, 'm'))
  }
  assert.equal((patch.match(/name: dsh-xingchi-auto-compact/g) ?? []).length,6)
  assert.equal((patch.match(/isolate:\n\s+compaction: true/g) ?? []).length,5)
})

test('only the exact provider ids are eligible; unrelated sessions need no history access', async () => {
  assert.deepEqual(inject,['compaction'])
  assert.deepEqual(Config({}).providerIds, ['xingchiapi','xingchiapi-vision','openminds'])
  const h = harness(null)
  for (const id of ['xingchiapi-test','XingchiApi','xingchiapi-vision2','other','',null]) {
    assert.equal(await h.run(id),'ok')
  }
  assert.equal(h.calls.length,0)
})

test('providerIds accepts exact custom ids and an empty list disables automatic compaction', async () => {
  const alias = 'my-xingchi-alias'
  const s = sessionWith(85,{provider:alias}), h = harness(s,undefined,[alias])
  await h.run(alias)
  assert.equal(h.calls.length,1)
  assert.equal(replies(s),20)

  for (const [provider,ids] of [[chat,[alias]],[`${alias}-vision`,[alias]],[chat,[]]]) {
    const isolated = harness(sessionWith(85),undefined,ids)
    await isolated.run(provider)
    assert.equal(isolated.calls.length,0)
  }
  assert.throws(() => Config({providerIds:['']}))
})

for (const provider of [chat,vision,'openminds']) test(`${provider}: 84 is untouched, 85 preserves system + checkpoint + 20 whole exchanges`, async () => {
  const s = sessionWith(84,{provider}), h = harness(s)
  await h.run(provider)
  assert.equal(h.calls.length,0)
  s.add(user(84)); s.add(answer())
  const old = [...s.surface.nodes]
  let next = 0
  const signal = new AbortController().signal
  assert.equal(await h.run(provider,() => ++next,signal),1)
  assert.equal(next,1)
  assert.equal(h.calls[0].start,old[1]); assert.equal(h.calls[0].end,old[130])
  assert.equal(h.calls[0].signal,signal)
  assert.equal(s.surface.nodes[0],old[0]); assert.deepEqual(s.surface.nodes.slice(2),old.slice(-40))
  assert.equal(replies(s),20)
  await h.run(provider); assert.equal(h.calls.length,1)
  assert.match(h.infos[0],/85 → 20/)
})

test('one long tool loop, including reversed parallel results, needs no user turns', async () => {
  const s = sessionWith(85,{system:false,tools:true}), h = harness(s)
  const old = [...s.surface.nodes]
  await h.run()
  assert.equal(h.calls[0].start,0); assert.equal(h.calls[0].end,old[194])
  assert.deepEqual(s.surface.nodes.slice(1),old.slice(195))
  assert.equal(replies(s),20)
})

test('cut moves back before an unfinished tool group, keeping the whole group', async () => {
  const s = sessionWith(85), h = harness(s)
  s.events[s.surface.nodes[130]].message = answer([call('open')])
  s.add(result('open'))
  await h.run()
  assert.equal(replies(s),21); assert.equal(s.deriveMessages()[2].n,64)
})

test('no safe cut, orphaned result or duplicate call id never invokes Basic', async () => {
  for (const m of [answer([call('open')]),result('orphan'),answer([call('a'),call('a')])]) {
    const s = sessionWith(85), h = harness(s)
    s.events[s.surface.nodes[1]].message = m
    assert.equal(await h.run(),'ok'); assert.equal(h.calls.length,0)
    assert.match(h.warnings[0],/工具/)
  }
})

test('empty projections preserve positional alignment including an empty system head', async () => {
  const s = sessionWith(86), h = harness(s)
  const old = [...s.surface.nodes]
  s.events[0].message = null; s.events[old[2]].message = null
  await h.run()
  assert.equal(h.calls[0].start,old[1]); assert.equal(h.calls[0].end,old[132])
  assert.deepEqual(s.surface.nodes.slice(2),old.slice(-40))
})

test('restart, manual replacement and nonmonotone checkpoint seq are counted from current surface', async () => {
  const s = sessionWith(150)
  s.replace(s.surface.nodes[1],s.surface.nodes[132])
  const checkpoint = s.surface.nodes[1]
  assert.ok(checkpoint > s.surface.nodes[2])
  const first = harness(s); await first.run(); assert.equal(first.calls.length,0)
  s.add(answer()); const restored = harness(s); await restored.run()
  assert.equal(restored.calls[0].start,checkpoint); assert.equal(replies(s),20)
  const fresh = harness(s); await fresh.run(); assert.equal(fresh.calls.length,0)
})

test('switching channels still compacts with Basic default route of the last answer', async () => {
  const s = sessionWith(85,{provider:'previous'}), h = harness(s)
  await h.run(vision)
  assert.equal(h.calls.length,1)
  assert.equal(replies(s),20)
  assert.equal(h.warnings.length,0)
})

test('manual-only Basic, unknown route, stale projection and cross-provider overrides do not dispatch', async () => {
  const s = sessionWith(85), h = harness(s)
  h.engine.constructor.name = 'CustomEngine'; await h.run(); h.engine.constructor.name = 'BasicCompactionEngine'
  h.config.auto = false; await h.run(); h.config.auto = true
  s.state.meta.registered = false; await h.run(); s.state.meta.registered = true
  s.state.value = null; await h.run(); s.state.value = s.route
  h.config.summarizationProvider = 'other'; await h.run()
  h.config.summarizationProvider = ''
  h.config.modelPolicies = [{...s.route,summarizationProvider:vision}]; await h.run()
  assert.equal(h.calls.length,0)
  h.config.modelPolicies[0].model = 'different'; await h.run(); assert.equal(h.calls.length,1)
})

test('explicit Basic summary provider must match the Xingchi provider', async () => {
  const s = sessionWith(85,{provider:'previous'}), h = harness(s)
  h.config.summarizationProvider = 'other'
  await h.run(vision)
  assert.equal(h.calls.length,0)
  h.config.summarizationProvider = vision
  await h.run(vision)
  assert.equal(h.calls.length,1)
  assert.equal(replies(s),20)
})

test('failed attempts wait five replies unless history is replaced; warnings redact errors', async () => {
  for (const fn of [() => {throw Error('sensitive upstream message')}, () => null]) {
    const s = sessionWith(85), h = harness(s,fn)
    assert.equal(await h.run(),'ok'); s.add(answer()); await h.run(); await h.run()
    assert.equal(h.calls.length,1); assert.equal(h.warnings.length,1)
    assert.doesNotMatch(h.warnings[0],/sensitive/)
    s.replace(s.surface.nodes[1],s.surface.nodes[2]); await h.run(); assert.equal(h.calls.length,2)
  }
})

test('resume at 90 and 95 after failures at 85 and 90', async () => {
  const s = sessionWith(85), attempts = []
  const h = harness(s,(a,b)=>{
    attempts.push(replies(s))
    if (attempts.length < 3) throw Error('upstream_error: Upstream request failed')
    s.replace(a,b)
  })
  for (let n=85;n<=95;n++) {
    if (n>85) s.add(answer())
    await h.run(); await h.run()
  }
  assert.deepEqual(attempts,[85,90,95])
  assert.equal(replies(s),20)
})

test('explicit limit bypasses cooldown only once per step, even with enough history to retry again', async()=>{
  const s=sessionWith(125), h=harness(s,(a,b)=>{
    if (h.calls.length===1) throw Error('upstream_error')
    s.replace(a,b)
  })
  await h.run()
  assert.deepEqual(await h.limit(),{kind:'retry'})
  assert.equal(replies(s),40)
  assert.equal(await h.limit(),'delegated')
  assert.equal(h.calls.length,2)
  assert.deepEqual(await h.limit({step:2}),{kind:'retry'})
  assert.equal(replies(s),20)
  assert.equal(await h.limit({step:3}),'delegated')
})

test('unrelated errors, unselected providers, unsafe history and aborted requests never retry', async()=>{
  const s=sessionWith(85), h=harness(s)
  for(const data of [{failure:{code:'INVALID_REQUEST',message:'bad input'}},{provider:'other'},{signal:AbortSignal.abort()}])
    assert.equal(await h.limit(data),'delegated')
  h.config.auto=false
  assert.equal(await h.limit(),'delegated')
  assert.equal(h.calls.length,0)
  for(const impl of [()=>null,()=>{throw Error('bad request')},()=>{s.surface.replaceGeneration++}]) {
    const fail=harness(s,impl)
    assert.equal(await fail.limit(),'delegated')
    assert.equal(await fail.limit(),'delegated')
    assert.equal(fail.calls.length,1)
  }
})

test('a mention of the limit in an unrelated 400 is not a turn-limit error', async () => {
  const h = harness(sessionWith(85))
  const failure = {code:'INVALID_REQUEST',message:'HTTP 400: {"code":"bad_field","message":"unknown field session_turn_limit_exceeded"}'}
  assert.equal(await h.limit({failure}),'delegated')
  assert.equal(h.calls.length,0)
})

test('cancellation during emergency compaction preserves the host error path', async () => {
  const c = new AbortController(), h = harness(sessionWith(85),()=>c.abort())
  assert.equal(await h.limit({signal:c.signal}),'delegated')
  assert.equal(h.calls.length,1)
  assert.equal(h.warnings.length,0)
})

test('cancellation before or during compaction propagates without calling next', async () => {
  const s = sessionWith(85), c = new AbortController(), h = harness(s,() => c.abort())
  let next = 0
  for (let i=0; i<2; i++) await assert.rejects(h.run(chat,() => ++next,c.signal),{ name:'AbortError' })
  assert.equal(h.calls.length,1); assert.equal(h.warnings.length,0); assert.equal(next,0)
})

test('reentrant middleware cannot request a second summary; a different session is independent', async () => {
  const s = sessionWith(85), other = sessionWith(85)
  const h = harness(s,async (a,b,agent) => {
    if (agent.session === s) {
      await h.run(); await h.run(chat,undefined,undefined,other)
    }
    agent.session.replace(a,b)
  })
  await h.run(); assert.equal(h.calls.length,2); assert.equal(replies(s),20); assert.equal(replies(other),20)
})

test('downstream failure is not swallowed, retried or mistaken for compaction failure', async () => {
  const s = sessionWith(85), h = harness(s)
  let n = 0
  await assert.rejects(h.run(chat,async () => { n++; throw Error('downstream') }),/downstream/)
  assert.equal(n,1); assert.equal(h.warnings.length,0); assert.equal(h.calls.length,1)
})

test('summary retry is scoped to selected agents, cancellable and removed on dispose', async () => {
  const s = sessionWith(2), agent = {session:s}, controller = new AbortController()
  const calls = [], hooks = []
  let dispose, failure = Error('TLS (ECONNRESET)')
  const engine = {constructor:{name:'BasicCompactionEngine'},config:{auto:true,modelPolicies:[],summarizationProvider:''},
    async summarize(input, owner) {
      calls.push(owner)
      if (failure) throw failure
      return 'ok'
    }}
  const original = engine.summarize
  apply({compaction:engine,logger:{warn(){}},effect(fn){dispose=fn()},on(key,fn,prepend){if(key==='agent/pre-step') prepend ? hooks.unshift(fn) : hooks.push(fn)}},Config({}))
  const request = () => engine.summarize({},agent,controller.signal)
  const run = (provider, next=request) => hooks.reduceRight((rest,hook)=>()=>hook({agent,modelSelection:{provider},signal:controller.signal},rest),next)()
  await assert.rejects(run('other'),/ECONNRESET/)
  assert.equal(calls.length,1)
  await assert.rejects(run('openminds'),/ECONNRESET/)
  assert.equal(calls.length,3)
  failure = Error('invalid request')
  await assert.rejects(run('openminds'),/invalid request/)
  assert.equal(calls.length,4)
  failure = Object.assign(Error('timeout'),{code:'ETIMEDOUT'})
  await assert.rejects(run('openminds',async()=>{
    await assert.rejects(engine.summarize({}, {session:sessionWith(1)},controller.signal),/timeout/)
    const pending = request()
    setTimeout(()=>controller.abort(),10)
    return pending
  }),{name:'AbortError'})
  assert.equal(calls.length,6)
  dispose()
  assert.equal(engine.summarize,original)
})

test('a nested client error takes precedence over an upstream wrapper', async () => {
  let calls = 0
  const hooks = [], agent = {session:sessionWith(2)}
  const engine = {constructor:{name:'BasicCompactionEngine'},config:{auto:true},async summarize(){
    calls++
    throw Error('upstream_error: Upstream request failed',{cause:Object.assign(Error('bad request'),{status:400})})
  }}
  apply({compaction:engine,logger:{warn(){}},effect(fn){fn()},on(key,fn,prepend){
    if (key==='agent/pre-step') prepend ? hooks.unshift(fn) : hooks.push(fn)
  }},Config({}))
  const signal = new AbortController().signal
  const run = hooks.reduceRight((rest,hook)=>()=>hook({agent,modelSelection:{provider:chat},signal},rest),()=>engine.summarize({},agent,signal))
  await assert.rejects(run(),/upstream_error/)
  assert.equal(calls,1)
})

test('a client_not_allowed summary gets one target-model retry during a switch', async()=>{
  const s=sessionWith(2), agent={session:s}, hooks=[], routes=[]
  const config={auto:true,modelPolicies:[],summarizationProvider:'',summarizationModel:'',maxTokens:512}
  const engine={constructor:{name:'BasicCompactionEngine'},config,async summarize(){
    const policy=this.config.modelPolicies.find(p=>p.provider===s.route.provider&&p.model===s.route.model)
    const route={provider:policy?.summarizationProvider||this.config.summarizationProvider||s.route.provider,
      model:policy?.summarizationModel||this.config.summarizationModel||s.route.model}
    routes.push(route)
    if(routes.length===1) throw Object.assign(Error('xingchiapi API error (403): {"code":"client_not_allowed","type":"permission_error"}'),{status:403})
    return route
  }}
  const original=engine.summarize, disposers=[]
  apply({compaction:engine,logger:{warn(){}},effect(fn){disposers.push(fn())},on(key,fn,prepend){
    if(key==='agent/pre-step') prepend?hooks.unshift(fn):hooks.push(fn)
  }},Config({}))
  const signal=new AbortController().signal, selection={provider:'openminds',model:'gpt-6.1-sol'}
  const run=hooks.reduceRight((next,hook)=>()=>hook({agent,modelSelection:selection,signal},next),()=>engine.summarize({},agent,signal))
  assert.deepEqual(await run(),selection)
  assert.deepEqual(routes,[s.route,selection])
  assert.equal(engine.config,config)
  assert.deepEqual(config.modelPolicies,[])
  for(const dispose of disposers) dispose()
  assert.equal(engine.summarize,original)
})

test('a paused summary model follows the provider-suggested model, including manual compact', async()=>{
  const s=sessionWith(2,{provider:'openminds'}), agent={session:s}, routes=[]
  s.route.model='gpt-6.3-astra'
  const config={auto:true,modelPolicies:[],summarizationProvider:'',summarizationModel:'',maxTokens:512}
  const engine={constructor:{name:'BasicCompactionEngine'},config,async summarize(){
    const policy=this.config.modelPolicies.find(p=>p.provider===s.route.provider&&p.model===s.route.model)
    const route={provider:policy?.summarizationProvider||this.config.summarizationProvider||s.route.provider,
      model:policy?.summarizationModel||this.config.summarizationModel||s.route.model}
    routes.push(route)
    if(routes.length===1) throw Object.assign(Error(
      'openminds API error (400): {"code":"invalid_request_error","message":"gpt-6.3-astra 已暂停使用，恢复时间另行通知。请改用 gpt-6-astra (Codex 输入 /model 切换)。"}',
    ),{status:400})
    return route
  }}
  const disposers=[]
  apply({compaction:engine,logger:{warn(){}},effect(fn){disposers.push(fn())},on(){}},Config({}))
  assert.deepEqual(await engine.summarize({},agent),{provider:'openminds',model:'gpt-6-astra'})
  assert.deepEqual(routes,[{provider:'openminds',model:'gpt-6.3-astra'},{provider:'openminds',model:'gpt-6-astra'}])
  assert.deepEqual(config.modelPolicies,[])
  for(const dispose of disposers) dispose()
})

test('paused-model recovery ignores providers outside the configured Xingchi routes', async()=>{
  const s=sessionWith(2,{provider:'unrelated-provider'}), agent={session:s}, routes=[]
  s.route.model='gpt-6.3-astra'
  const config={auto:true,modelPolicies:[],summarizationProvider:'',summarizationModel:'',maxTokens:512}
  const engine={constructor:{name:'BasicCompactionEngine'},config,async summarize(){
    routes.push(s.route)
    throw Object.assign(Error('gpt-6.3-astra is paused; please use gpt-6-astra'),{status:400})
  }}
  const disposers=[]
  apply({compaction:engine,logger:{warn(){}},effect(fn){disposers.push(fn())},on(){}},Config({}))
  await assert.rejects(engine.summarize({},agent),/paused/)
  assert.equal(routes.length,1)
  assert.deepEqual(config.modelPolicies,[])
  for(const dispose of disposers) dispose()
})

test('switch fallback follows Basic default routing and requires a valid route switch', async()=>{
  for(const kind of ['ordinary-403','global-summary','same-route','unregistered-route','target-policy','answered-route-differs-from-header']) {
    const s=sessionWith(2), agent={session:s}, hooks=[], routes=[], warnings=[]
    if(kind==='unregistered-route') s.state.meta.registered=false
    if(kind==='answered-route-differs-from-header') s.state.value={provider:'answered-provider',model:'answered-model'}
    const config={auto:true,modelPolicies:[],summarizationProvider:kind==='global-summary'?'trusted-summary':'',
      summarizationModel:kind==='global-summary'?'approved-model':'',maxTokens:512}
    if(kind==='target-policy') config.modelPolicies.push({provider:'openminds',model:'gpt-6.1-sol',
      summarizationProvider:'trusted-summary',summarizationModel:'approved-model'})
    const engine={constructor:{name:'BasicCompactionEngine'},config,async summarize(){
      const answered=s.state.value
      const summaryRoute=answered?.provider&&answered?.model?answered:s.route
      const policy=this.config.modelPolicies.find(p=>p.provider===summaryRoute.provider&&p.model===summaryRoute.model)
      routes.push(policy?.summarizationProvider||this.config.summarizationProvider||summaryRoute.provider)
      const message=kind==='ordinary-403'?'xingchiapi API error (403): {"code":"invalid_api_key"}':
        'xingchiapi API error (403): {"code":"client_not_allowed"}'
      throw Object.assign(Error(message),{status:403})
    }}
    apply({compaction:engine,logger:{warn(message){warnings.push(message)}},effect(fn){fn()},on(key,fn,prepend){if(key==='agent/pre-step')prepend?hooks.unshift(fn):hooks.push(fn)}},Config({}))
    const agentSignal=new AbortController().signal
    const selection=kind==='same-route'?s.route:{provider:'openminds',model:'gpt-6.1-sol'}
    const run=hooks.reduceRight((next,hook)=>()=>hook({agent,modelSelection:selection,signal:agentSignal},next),()=>engine.summarize({},agent,agentSignal))
    await assert.rejects(run(),/403/)
    if(kind==='answered-route-differs-from-header') {
      assert.equal(routes.length,2,warnings.join('; '))
      assert.deepEqual(routes,[s.state.value.provider,selection.provider],warnings.join('; '))
    } else {
      assert.equal(routes.length,1)
      assert.equal(routes[0],kind==='global-summary'?'trusted-summary':s.route.provider)
    }
  }
})

test('Basic pressure adapts only the failing default budget, without changing shared policy', async () => {
  const agent = {session:sessionWith(2)}, signal = new AbortController().signal
  const hooks = [], disposers = [], target = {provider:'openminds',model:'gpt-6.1-sol'}
  const config = {auto:true,headroomTokens:65536,retainRatio:0.16,thresholdRatio:0.8,modelPolicies:[]}
  const key = 'openminds/gpt-6.1-sol'
  const conflict = Object.assign(Error(`BasicCompactionConfig: ${key} retainTokens (11520) must be less than threshold tokens 6464`),{targetKey:key})
  const seen = []
  const engine = {constructor:{name:'BasicCompactionEngine'},config,async summarize(){},
    async compactPressure(owner,header,abort,strict) {
      assert.equal(owner,agent); assert.equal(abort,signal); assert.equal(strict,true)
      const policy = this.config.modelPolicies.find(p=>p.provider===target.provider && p.model===target.model)
      seen.push(policy?.headroomTokens ?? this.config.headroomTokens)
      if (seen.at(-1)===65536) throw conflict
      assert.equal(this.config.retainRatio,0.16)
      assert.equal(this.config.maxTokens,config.maxTokens)
      return 'checked'
    }}
  const original = engine.compactPressure
  apply({compaction:engine,logger:{warn(){}},effect(fn){disposers.push(fn())},on(key,fn,prepend){
    if (key==='agent/pre-step' && prepend) hooks.push(fn)
  }},Config({}))
  const run = (provider=target.provider)=>hooks[0]({agent,modelSelection:{provider},signal},()=>engine.compactPressure(agent,{config:target},signal,true))
  await assert.rejects(run('other'),e=>e===conflict)
  assert.equal(await run(),'checked')
  assert.deepEqual(seen,[65536,65536,14400])
  assert.deepEqual(config.modelPolicies,[])
  config.modelPolicies.push({...target,retainTokens:11520})
  await assert.rejects(run(),e=>e===conflict)
  config.modelPolicies=[]
  conflict.message='no safe compaction range'
  await assert.rejects(run(),e=>e===conflict)
  assert.equal(seen.length,5)
  for (const dispose of disposers) dispose()
  assert.equal(engine.compactPressure,original)
})

test('catch-up for long histories bounds the prefix and calls, then stops below threshold', async () => {
  for (const [initial, remaining, calls] of [[105,20,1],[170,20,2],[340,85,3]]) {
    const s = sessionWith(initial), h = harness(s)
    await h.run()
    assert.equal(h.calls.length,calls); assert.equal(replies(s),remaining)
    assert.equal(h.calls[0].end,340)
    assert.equal(h.warnings.length,Number(remaining >= 85))
  }
})
