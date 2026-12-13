/**
 * Durable state for CV Code's own channels.
 *
 * Configuration in the profile patch is the *seed*: the routes a deployment
 * ships with. Anything the user adds or removes afterwards belongs to the
 * plugin, so it lives in the plugin's own file and takes effect without a
 * restart. That also keeps the user's patch file out of the write path, which
 * is what the profile's own editor asks of plugins.
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

function homeDirectory() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim()
  return join(homedir(), '.dsh')
}

export function storePath() {
  return join(homeDirectory(), 'cv-code', 'channels.json')
}

/**
 * Where the ACP session ids live.
 *
 * A session id is the only handle an agent gives back to its own conversation.
 * Keeping it in memory alone means a restart, a model switch, or the ten-minute
 * idle reaper all look to the agent like a user who never spoke before — which
 * is exactly the "它不记得之前" report. The file is small and advisory: a stale
 * id costs one failed `session/load` and falls back to a new session.
 */
export function sessionsPath() {
  return join(homeDirectory(), 'cv-code', 'sessions.json')
}

/** The remembered key → `{ sessionId, at }` map, or an empty one. */
export function readSessions() {
  const path = sessionsPath()
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw error
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return {}
    if (parsed.sessions === null || typeof parsed.sessions !== 'object') return {}
    return parsed.sessions
  } catch {
    return {}
  }
}

const MAX_REMEMBERED_SESSIONS = 64

/**
 * Replace the remembered map, keeping the newest entries.
 * @param sessions - the complete map to persist.
 */
export function writeSessions(sessions) {
  const path = sessionsPath()
  const kept = Object.entries(sessions)
    .filter(([, entry]) => typeof entry?.sessionId === 'string' && entry.sessionId.length > 0)
    .sort((left, right) => (right[1].at ?? 0) - (left[1].at ?? 0))
    .slice(0, MAX_REMEMBERED_SESSIONS)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(
    temporary,
    `${JSON.stringify({ version: 1, sessions: Object.fromEntries(kept) }, null, 2)}\n`,
    { mode: 0o600 },
  )
  renameSync(temporary, path)
}

/**
 * Read the stored channel list.
 * @returns the stored channels, or undefined when no file exists yet.
 */
export function readStore() {
  const path = storePath()
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (!Array.isArray(parsed.channels)) return undefined
    return parsed.channels
  } catch {
    // A corrupt file must not take the plugin down; configuration still seeds it.
    return undefined
  }
}

/**
 * Replace the stored channel list atomically.
 * @param channels - the complete list to persist.
 */
export function writeStore(channels) {
  const path = storePath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ version: 1, channels }, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}
