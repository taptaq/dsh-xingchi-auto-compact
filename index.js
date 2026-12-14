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
const trigger = 85, retain = 20, maxPrefix = 85, maxPasses = 3

async function inspect(session) {
  const nodes = [...session.surface.nodes]
  const seq = session.seq
  let messages = session.deriveMessages()
  // Empty system/assistant messages can occupy a surface position but project to null.
  if (messages.length !== nodes.length && messages.filter(m => m.role === 'assistant').length >= trigger) {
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

function transient(error) {
  for (let i = 0; error && i < 5; i++, error = error.cause) {
    if (error.name === 'AbortError' || error.status >= 400) return false
    if (error.name === 'TimeoutError' || /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|UND_ERR_SOCKET)\b/i.test(`${error.code} ${error.message}`)) return true
  }
  return false
}

function installRecovery(ctx, providers, config, warn) {
  const engine = ctx.compaction
  const original = engine.summarize
  if (engine.constructor?.name !== 'BasicCompactionEngine' || typeof original !== 'function' || !providers.size) return
  const provider = config?.fallbackProvider?.trim()
  const model = config?.fallbackModel?.trim()
  if (!!provider !== !!model) warn('备用渠道和模型须同时填写，已关闭备用摘要')
  const scope = new AsyncLocalStorage()
  // Basic registers its model-switch pressure check before the turn counter.
  ctx.on('agent/pre-step', ({agent, modelSelection}, next) =>
    scope.run(providers.has(modelSelection?.provider) ? agent : undefined, next), true)
  ctx.effect(() => {
    const own = Object.getOwnPropertyDescriptor(engine, 'summarize')
    async function recover(input, agent, signal) {
      const run = () => original.call(this, input, agent, signal)
      if (scope.getStore() !== agent) return run()
      try { return await run() } catch (error) {
        signal?.throwIfAborted()
        if (!transient(error)) throw error
      }
      warn('摘要连接中断，稍后重试一次')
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
    engine.summarize = recover
    return () => {
      scope.disable()
      if (engine.summarize !== recover) return
      if (own) Object.defineProperty(engine, 'summarize', own)
      else delete engine.summarize
    }
  })
}

export function apply(ctx, config) {
  const providers = new Set(config?.providerIds ?? defaultProviders)
  const running = new WeakSet()
  const failed = new WeakMap()
  const warn = text => ctx.logger.warn(`[Xingchi] ${text}`)
  installRecovery(ctx, providers, config, warn)
  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    const provider = modelSelection?.provider
    if (!providers.has(provider)) return next()
    signal.throwIfAborted()
    const session = agent.session
    if (running.has(session) || failed.get(session) === session.surface.replaceGeneration) return next()
    running.add(session)
    try {
      const engine = ctx.compaction
      if (engine.constructor?.name === 'BasicCompactionEngine' && engine.config?.auto === true) {
        let snapshot = await inspect(session)
        // Bound catch-up for old histories. Only repeat after proven progress.
        for (let pass = 0; pass < maxPasses && snapshot.replies.length >= trigger; pass++) {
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
          const after = await inspect(session)
          if (session.surface.replaceGeneration <= generation || after.replies.length >= snapshot.replies.length) throw Error('no progress')
          ctx.logger.info(`[Xingchi] 有效模型回复 ${snapshot.replies.length} → ${after.replies.length}`)
          snapshot = after
          if (pass + 1 === maxPasses && after.replies.length >= trigger) warn('本步压缩次数已达上限，仍有较长历史')
        }
      }
    } catch {
      signal.throwIfAborted()
      failed.set(session, session.surface.replaceGeneration)
      warn('轮数压缩失败或无进展，暂停重试，建议空闲时运行 /compact')
    } finally {
      running.delete(session)
    }
    signal.throwIfAborted()
    return next()
  })
}
