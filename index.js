import z from '@deepseek-ai/schemastery'

export const inject = ['compaction']
export const defaultProviders = Object.freeze(['xingchiapi', 'xingchiapi-vision'])
export const Config = z.object({ providerIds: z.array(z.string().min(1)).default([...defaultProviders]) })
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
function sameProvider(engine, session, provider) {
  const state = session.readonlyView().getState('compactionAnsweredRoute')
  if (!state?.meta?.registered || state.error || state.meta.error) return false
  const route = state.value
  if (!route?.provider || !route.model) return false
  const config = engine.config
  const policy = config.modelPolicies.find(p => p.provider === route.provider && p.model === route.model)
  const override = policy?.summarizationProvider ?? config.summarizationProvider
  return (override === '' ? route.provider : override) === provider
}

export function apply(ctx, config) {
  const providers = new Set(config?.providerIds ?? defaultProviders)
  const running = new WeakSet()
  const failed = new WeakMap()
  const warn = text => ctx.logger.warn(`[Xingchi] ${text}`)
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
          if (!sameProvider(engine, session, provider)) {
            warn('无法确认摘要与本次请求同渠道，跳过轮数压缩')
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
