import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'

export const name = 'zenith-dsh-compact'

const MARKER_TYPE = 'zenith_compact_result'

function emitResult(payload) {
  process.stdout.write(`${JSON.stringify({ type: MARKER_TYPE, ...payload })}\n`)
}

function formatError(err) {
  if (err && typeof err === 'object' && err.name === 'ManualCompactionError') {
    switch (err.code) {
      case 'busy':
        return 'Compaction is unavailable because this session has an active compaction or is not idle.'
      case 'cancelled':
        return 'Compaction cancelled.'
      case 'changed':
        return 'The history selected for compaction changed before it could be replaced.'
      case 'summary':
        return err.message || 'Compaction could not produce a useful summary.'
      case 'commit':
        return 'Compaction did not finish cleanly; inspect the current session state before retrying.'
      case 'persistence':
        return 'Compaction finished, but the session could not be saved.'
      default:
        break
    }
  }
  return err instanceof Error ? err.message : String(err)
}

async function normalizeDir(dirPath) {
  let resolved
  try {
    resolved = await realpath(dirPath)
  } catch {
    resolved = resolve(dirPath)
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function parseModelOptions(rawModel) {
  const trimmed = (rawModel ?? '').trim()
  if (!trimmed) return {}
  const slash = trimmed.indexOf('/')
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash),
      model: trimmed.slice(slash + 1),
    }
  }
  return { model: trimmed }
}

async function verifyHeader(header, sessionId, expectedCwd) {
  if (header?.origin === 'subagent') {
    throw new Error(`Session "${sessionId}" is a subagent session and cannot be compacted directly.`)
  }
  if (expectedCwd && header?.cwd) {
    const [actual, expected] = await Promise.all([
      normalizeDir(header.cwd),
      normalizeDir(expectedCwd),
    ])
    if (actual !== expected) {
      throw new Error(`Session "${sessionId}" belongs to a different project directory.`)
    }
  }
}

async function runCompact(ctx, controller) {
  await ctx.get('loader')?.await()

  const sessionId = (process.env.ZENITH_DSH_COMPACT_SESSION_ID ?? '').trim()
  if (!sessionId) {
    throw new Error('Missing dsh session ID for compaction.')
  }
  const expectedCwd = (process.env.ZENITH_DSH_COMPACT_CWD ?? '').trim()
  const agentOptions = parseModelOptions(process.env.ZENITH_DSH_COMPACT_MODEL)

  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const persistence = ctx.get('sessionPersistence')
  const compaction = ctx.get('compaction')
  const tokenMeter = ctx.get('tokenMeter')
  if (!agents || !sessions || !persistence || !compaction || !tokenMeter) {
    throw new Error('This dsh profile is missing required compaction services.')
  }

  // Validate stored metadata before taking a write lease via resume.
  const query = ctx.get('sessionQuery')
  if (query && typeof query.observeSession === 'function') {
    let observation
    try {
      observation = await query.observeSession(sessionId)
      await verifyHeader(observation.header, sessionId, expectedCwd)
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new Error(`dsh session "${sessionId}" was not found.`)
      }
      throw err
    } finally {
      if (observation && typeof observation[Symbol.dispose] === 'function') {
        observation[Symbol.dispose]()
      }
    }
  }

  let handle
  try {
    handle = await agents.resume({
      resumeSessionId: sessionId,
      agentOptions,
      signal: controller.signal,
    })
    const agent = handle.agent
    await verifyHeader(agent.session.header, sessionId, expectedCwd)

    const beforeTokens = tokenMeter.measure(agent.session).totalTokens
    const result = await compaction.compactNow(agent, controller.signal)
    const afterTokens = tokenMeter.measure(agent.session).totalTokens
    const contextLimit = agent.session.requestContext()?.contextWindow ?? null

    await sessions.flush(agent.session)

    if (result === null) {
      emitResult({
        ok: true,
        compacted: false,
        beforeTokens,
        afterTokens,
        contextLimit,
        message: 'No compactable history yet.',
      })
      return
    }

    const shadowedCount = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0
    const shadowedTokens = Number.isFinite(result.shadowedTokenCount) ? result.shadowedTokenCount : 0
    const message = shadowedTokens > 0
      ? `Compacted ${shadowedCount} history items (~${shadowedTokens.toLocaleString('en-US')} tokens).`
      : `Compacted ${shadowedCount} history items.`

    emitResult({
      ok: true,
      compacted: true,
      shadowedCount,
      shadowedTokens,
      beforeTokens,
      afterTokens,
      contextLimit,
      message,
    })
  } finally {
    if (handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose()
      } catch {
        // Best-effort lease release on exit.
      }
    }
  }
}

export function apply(ctx) {
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort(), 'zenith-dsh-compact.abort')

  const exit = (code) => {
    if (typeof ctx.appExit === 'function') {
      ctx.appExit(code)
    } else {
      process.exitCode = code
    }
  }

  void runCompact(ctx, controller)
    .then(() => exit(0))
    .catch((err) => {
      emitResult({
        ok: false,
        message: formatError(err),
      })
      exit(1)
    })
}
