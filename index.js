import z from '@deepseek-ai/schemastery'
import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'

export const inject = ['compaction']
export const defaultProviders = Object.freeze(['xingchiapi', 'xingchiapi-vision', 'openminds'])
export const Config = z.object({
  providerIds: z.array(z.string().min(1)).default([...defaultProviders]),
  fallbackProvider: z.string().default(''),
  fallbackModel: z.string().default('')
})
const trigger = 85, retain = 20, maxPrefix = 85, maxPasses = 3, retryInterval = 5

async function inspect(session, minimum) {
  const nodes = [...session.surface.nodes]
  const seq = session.seq
  let messages = session.deriveMessages()
  // Empty system/assistant messages can occupy a surface position but project to null.
  if (messages.length !== nodes.length && messages.filter(m => m.role === 'assistant').length >= minimum) {
    const log = await session.readonlyView().readEvents(0, seq)
    if (seq !== session.seq) throw Error('surface changed')
    messages = nodes.map(n => {
      const event = log[n]
      if (event.seq !== n) throw Error('invalid surface')
      return session.deriveEventMessage(event) ?? { role: event.type === 'system/message' ? 'system' : 'empty' }
    })
  }
  const replies = []
  for (const [i, message] of messages.entries()) {
    if (message.role === 'assistant') replies.push(i)
  }
  return { nodes, messages, replies, seq }
}

function select({ nodes, messages, replies }) {
  const first = Number(messages[0].role === 'system')
  const limit = Math.min(replies.length - retain, maxPrefix)
  let end = -1
  const pending = new Set()
  // Leave the next user prompt in the tail. Basic checks both cuts again.
  for (let i = first; i < replies[limit]; i++) {
    const { role, content, toolCallId } = messages[i]
    if (role === 'assistant') {
      for (const block of content) {
        if (block.type !== 'tool-call') continue
        if (!block.id || pending.has(block.id)) return null
        pending.add(block.id)
      }
    } else if (role === 'tool' && !pending.delete(toolCallId)) return null
    if (!pending.size && (role === 'assistant' || role === 'tool')) end = i
  }
  return end < first ? null : [nodes[first], nodes[end]]
}

// Pinned to Basic's resolved configuration and answered-route projection.
function canSummarize(engine, session, provider) {
  const state = session.readonlyView().getState('compactionAnsweredRoute')
  if (!state?.meta?.registered || state.error || state.meta.error) return false
  const route = state.value
  if (!route?.provider || !route.model) return false
  const config = engine.config
  const policy = config.modelPolicies.find(p => p.provider === route.provider && p.model === route.model)
  const override = policy?.summarizationProvider ?? config.summarizationProvider
  // Basic defaults to the last answering model even during a switch.
  return override === '' || override === provider
}

function turnLimit(failure) {
  const limit = 'session_turn_limit_exceeded'
  if (failure.code === limit) return true
  if (failure.code !== 'INVALID_REQUEST' || typeof failure.message !== 'string') return false
  const start = failure.message.indexOf('{')
  if (start < 0) return false
  try {
    const body = JSON.parse(failure.message.slice(start))
    return (body.code ?? body.error?.code) === limit
  } catch { return false }
}

function transient(error) {
  let retry = false
  for (let i = 0; error && i < 5; i++, error = error.cause) {
    const status = error.status ?? error.statusCode
    if (error.name === 'AbortError' || (status >= 400 && status < 500) ||
        /\b(?:INVALID_REQUEST|session_turn_limit_exceeded|AUTHENTICATION_FAILED|PERMISSION_DENIED)\b/i.test(`${error.code} ${error.message}`)) return false
    if (error.name === 'TimeoutError' || /\b(?:upstream_error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|UND_ERR_SOCKET)\b/i.test(`${error.code} ${error.message}`)) retry = true
  }
  return retry
}

// Basic validates the target budget before pruning or calling the summarizer.
// Only adapt its default reserve. An explicit retention policy takes precedence.
function adjustedPressureConfig(config, {provider, model}, error) {
  const key = `${provider}/${model}`
  if (error?.targetKey !== key) return
  const prefix = `BasicCompactionConfig: ${key} `
  if (!error.message?.startsWith(prefix)) return
  const conflict = /^retainTokens \((\d+)\) must be less than threshold tokens (\d+)$/.exec(error.message.slice(prefix.length))
  if (!conflict) return
  const policy = config.modelPolicies.find(p => p.provider === provider && p.model === model)
  if (policy?.headroomTokens !== undefined || policy?.retainTokens !== undefined ||
      policy?.retainRatio !== undefined || policy?.thresholdRatio !== undefined ||
      config.headroomTokens !== 65536 || config.retainTokens !== undefined ||
      config.retainRatio !== 0.16 || config.thresholdRatio !== 0.8) return
  const threshold = Number(conflict[2])
  const budget = threshold + config.headroomTokens
  if (threshold <= 0 || Math.floor(budget * config.retainRatio) !== Number(conflict[1])) return
  const headroomTokens = Math.ceil(budget / 5)
  if (headroomTokens >= config.headroomTokens) return
  return {...config, headroomTokens}
}

function clientNotAllowed(error) {
  for (let i = 0; error && i < 5; i++, error = error.cause) {
    const message = String(error.message ?? '')
    const status = error.status ?? error.statusCode
    if (error.code === 'client_not_allowed' ||
        ((status === 403 || /\b(?:HTTP|API error)\s*\(?403\b/i.test(message)) && /\bclient_not_allowed\b/.test(message))) return true
  }
  return false
}

function suggestedReplacement(error) {
  for (let i = 0; error && i < 5; i++, error = error.cause) {
    const message = String(error.message ?? '')
    const english = /\b([\w.-]+)\s+(?:is\s+)?paused\b[\s\S]{0,180}?\b(?:please use|use)\s+([\w.-]+)/i.exec(message)
    const chinese = /([\w.-]+)\s*已暂停使用[\s\S]{0,100}?请改用\s*([\w.-]+)/i.exec(message)
    const match = english ?? chinese
    if (match) {
      const paused = match[1].replace(/[.]+$/, '')
      const replacement = match[2].replace(/[.]+$/, '')
      if (paused !== replacement) return {paused, replacement}
    }
  }
}

function switchPausedSummaryModel(engine, agent, error, providers) {
  const suggested = suggestedReplacement(error)
  if (!suggested) return
  const session = agent.session
  const answerState = session.readonlyView().getState('compactionAnsweredRoute')
  if (!answerState?.meta?.registered || answerState.error || answerState.meta.error) return
  const answered = answerState.value
  if (answered != null && (!answered.provider || !answered.model)) return
  const header = session.requestHeader?.()?.config
  const route = answered ?? header
  if (!route?.provider || !route.model) return
  const policies = engine.config.modelPolicies ?? []
  const policy = policies.find(p => p.provider === route.provider && p.model === route.model)
  const provider = policy?.summarizationProvider || engine.config.summarizationProvider || route.provider
  const model = policy?.summarizationModel || engine.config.summarizationModel || route.model
  if (!providers.has(provider)) return
  if (model !== suggested.paused || model === suggested.replacement) return
  const modelPolicies = policies.map(p => p.provider === route.provider && p.model === route.model
    ? {...p, summarizationProvider:provider, summarizationModel:suggested.replacement}
    : p)
  if (!policy) modelPolicies.push({...route, summarizationProvider:provider, summarizationModel:suggested.replacement})
  const local = Object.create(engine)
  Object.defineProperty(local, 'config', {value:{...engine.config, modelPolicies}})
  return local
}

function switchSummaryOwner(engine, agent, selection) {
  if (!selection?.provider || !selection?.model) return
  const session = agent.session
  const answerState = session.readonlyView().getState('compactionAnsweredRoute')
  if (!answerState?.meta?.registered || answerState.error || answerState.meta.error) return
  const answered = answerState.value
  if (answered != null && (!answered.provider || !answered.model)) return
  const header = session.requestHeader?.()?.config
  // Basic switches against the latest request header, but summarizes the latest
  // answered route first. Keep those two roles separate and fail closed if the
  // current selection is not an actual route change.
  if (!header?.provider || !header?.model ||
      (header.provider === selection.provider && header.model === selection.model)) return
  // This is Basic's conversationTarget precedence: answered route, then header.
  const route = answered ?? header
  if (!route?.provider || !route?.model || (route.provider === selection.provider && route.model === selection.model)) return
  const policies = engine.config.modelPolicies ?? []
  const policy = policies.find(p => p.provider === route.provider && p.model === route.model)
  const summaryProvider = policy?.summarizationProvider ?? engine.config.summarizationProvider
  const summaryModel = policy?.summarizationModel ?? engine.config.summarizationModel
  if (summaryProvider || summaryModel) return
  const targetPolicy = policies.find(p => p.provider === selection.provider && p.model === selection.model)
  if (targetPolicy?.summarizationProvider || targetPolicy?.summarizationModel) return
  const modelPolicies = policies.map(p => p.provider === route.provider && p.model === route.model
    ? {...p, summarizationProvider:selection.provider, summarizationModel:selection.model}
    : p)
  if (!policy) modelPolicies.push({...route, summarizationProvider:selection.provider, summarizationModel:selection.model})
  const local = Object.create(engine)
  Object.defineProperty(local, 'config', {value:{...engine.config, modelPolicies}})
  return local
}

function installRecovery(ctx, providers, config, warn) {
  const engine = ctx.compaction
  const original = engine.summarize
  if (engine.constructor?.name !== 'BasicCompactionEngine' || typeof original !== 'function' || !providers.size) return (_, run) => run()
  const provider = config?.fallbackProvider?.trim()
  const model = config?.fallbackModel?.trim()
  if (!!provider !== !!model) warn('备用渠道和模型须同时填写，已关闭备用摘要')
  const scope = new AsyncLocalStorage()
  // Basic registers its model-switch pressure check before the turn counter.
  ctx.on('agent/pre-step', ({agent, modelSelection}, next) =>
    scope.run(providers.has(modelSelection?.provider) ? {agent, modelSelection} : undefined, next), true)
  ctx.effect(() => {
    const own = Object.getOwnPropertyDescriptor(engine, 'summarize')
    const pressure = engine.compactPressure
    const ownPressure = Object.getOwnPropertyDescriptor(engine, 'compactPressure')
    async function checkPressure(agent, header, signal, strict) {
      const run = owner => pressure.call(owner, agent, header, signal, strict)
      if (scope.getStore()?.agent !== agent || !providers.has(header.config.provider)) return run(this)
      try { return await run(this) } catch (error) {
        signal.throwIfAborted()
        const adjusted = adjustedPressureConfig(this.config, header.config, error)
        if (!adjusted) throw error
        const local = Object.create(this)
        Object.defineProperty(local, 'config', {value:adjusted})
        warn(`Basic 默认预留量与保留量冲突，本次预留 ${adjusted.headroomTokens} tokens，重新检查历史`)
        return run(local)
      }
    }
    async function recover(input, agent, signal) {
      const run = () => original.call(this, input, agent, signal)
      const store = scope.getStore()
      try { return await run() } catch (error) {
        signal?.throwIfAborted()
        const pausedFallback = switchPausedSummaryModel(this, agent, error, providers)
        if (pausedFallback) {
          warn('摘要模型已暂停，本次按服务方建议改用替代模型重试一次')
          return original.call(pausedFallback, input, agent, signal)
        }
        if (store?.agent !== agent) throw error
        if (clientNotAllowed(error)) {
          const local = switchSummaryOwner(this, agent, store.modelSelection)
          if (local) {
            warn('原摘要渠道拒绝当前客户端，本次切换摘要改用目标模型重试一次')
            return original.call(local, input, agent, signal)
          }
        }
        if (!transient(error)) throw error
      }
      warn('摘要连接或上游服务异常，稍后重试一次')
      await delay(500, undefined, {signal})
      try { return await run() } catch (error) {
        signal?.throwIfAborted()
        if (!transient(error) || !provider || !model) throw error
        const route = agent.session.readonlyView().getState('compactionAnsweredRoute')?.value
        if (!route?.provider || !route.model) throw error
        const policy = this.config.modelPolicies.find(p => p.provider === route.provider && p.model === route.model)
        const primary = policy?.summarizationProvider ?? this.config.summarizationProvider
        const primaryModel = policy?.summarizationModel ?? this.config.summarizationModel
        if ((primary || route.provider) === provider && (primaryModel || route.model) === model) throw error
        // Only this summary sees the fallback. Concurrent agents keep Basic's policy.
        const local = Object.create(this)
        Object.defineProperty(local, 'config', {value:{...this.config, modelPolicies:[],
          maxTokens:policy?.maxTokens ?? this.config.maxTokens, summarizationProvider:provider, summarizationModel:model}})
        warn('摘要重试失败，使用已配置的备用模型一次')
        return original.call(local, input, agent, signal)
      }
    }
    if (typeof pressure === 'function') engine.compactPressure = checkPressure
    engine.summarize = recover
    return () => {
      scope.disable()
      if (engine.compactPressure === checkPressure) {
        if (ownPressure) Object.defineProperty(engine, 'compactPressure', ownPressure)
        else delete engine.compactPressure
      }
      if (engine.summarize !== recover) return
      if (own) Object.defineProperty(engine, 'summarize', own)
      else delete engine.summarize
    }
  })
  return (agent, run) => scope.run({agent}, run)
}

export function apply(ctx, config) {
  const providers = new Set(config?.providerIds ?? defaultProviders)
  const running = new WeakSet()
  const failed = new WeakMap()
  const warn = text => ctx.logger.warn(`[Xingchi] ${text}`)
  const withRecovery = installRecovery(ctx, providers, config, warn)
  const emergencySteps = new WeakMap()
  async function compact(agent, provider, signal, emergency) {
    signal.throwIfAborted()
    const session = agent.session
    if (running.has(session)) return false
    let snapshot
    running.add(session)
    try {
      const engine = ctx.compaction
      if (engine.constructor?.name === 'BasicCompactionEngine' && engine.config?.auto === true) {
        const minimum = emergency ? retain + 1 : trigger
        snapshot = await inspect(session, minimum)
        const pause = failed.get(session)
        if (!emergency && pause?.generation === session.surface.replaceGeneration && snapshot.replies.length < pause.nextCount) return false
        // Bound catch-up for old histories. Only repeat after proven progress.
        for (let pass = 0; pass < maxPasses && snapshot.replies.length >= minimum; pass++) {
          signal.throwIfAborted()
          if (session.seq !== snapshot.seq) break
          if (!canSummarize(engine, session, provider)) {
            warn('摘要路由未知或显式指定了其他渠道，跳过轮数压缩')
            break
          }
          const range = select(snapshot)
          if (!range) {
            warn('没有安全的工具调用边界，跳过轮数压缩')
            break
          }
          const generation = session.surface.replaceGeneration
          await engine.compactRegion(...range, agent, signal)
          signal.throwIfAborted()
          const after = await inspect(session, minimum)
          if (session.surface.replaceGeneration <= generation || after.replies.length >= snapshot.replies.length) throw Error('no progress')
          ctx.logger.info(`[Xingchi] 有效模型回复 ${snapshot.replies.length} → ${after.replies.length}`)
          failed.delete(session)
          if (emergency) return true
          snapshot = after
          if (pass + 1 === maxPasses && after.replies.length >= trigger) warn('本步压缩次数已达上限，仍有较长历史')
        }
      }
    } catch {
      if (emergency && signal.aborted) return false
      signal.throwIfAborted()
      if (snapshot) failed.set(session, {generation: session.surface.replaceGeneration, nextCount: snapshot.replies.length + retryInterval})
      warn('轮数压缩失败或无进展，新增 5 次回复后再尝试，可在空闲时运行 /compact')
    } finally {
      running.delete(session)
    }
    return false
  }
  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    const provider = modelSelection?.provider
    if (!providers.has(provider)) return next()
    await compact(agent, provider, signal, false)
    signal.throwIfAborted()
    return next()
  })
  ctx.on('agent/request-error', async ({agent, provider, failure, turn, step, signal}, next) => {
    if (signal.aborted || !providers.has(provider)) return next()
    if (!turnLimit(failure)) return next()
    const key = `${turn}/${step}`
    if (emergencySteps.get(agent.session) === key) return next()
    emergencySteps.set(agent.session, key)
    const reduced = await withRecovery(agent, () => compact(agent, provider, signal, true))
    if (reduced && !signal.aborted) return {kind:'retry'}
    return next()
  })
}
