/**
 * Reopening a session must wait for its replay to go quiet.
 *
 * Speaking during the replay burst is what turned "继续" into `cancelled`. The
 * helper must return only after the burst stops, and must not hang forever on an
 * agent that keeps talking.
 *
 *   node test/replay-quiet.mjs
 */

import assert from 'node:assert/strict'
import { waitForReplayQuiet } from '../lib/acp.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.equal(actual, expected)
  } catch {
    console.log(`FAIL ${name}: expected ${expected}, got ${actual}`)
    process.exitCode = 1
  }
}

const fake = () => {
  const listeners = []
  return {
    connection: { onNotification: (fn) => listeners.push(fn) },
    push: (message) => {
      for (const fn of listeners) fn(message)
    },
  }
}

// A burst of three updates, then silence: resolution must land after the burst.
{
  const { connection, push } = fake()
  const started = Date.now()
  const timer = setTimeout(() => {
    push({ method: 'session/update' })
    push({ method: 'session/update' })
    push({ method: 'session/update' })
  }, 30)
  await waitForReplayQuiet(connection, 80, 2_000)
  clearTimeout(timer)
  const elapsed = Date.now() - started
  check('等回放安静后才返回', elapsed >= 100, true)
  check('不会超时结束', elapsed < 1_000, true)
}

// An endless replay still proceeds at the cap.
{
  const { connection, push } = fake()
  const interval = setInterval(() => push({ method: 'session/update' }), 20)
  const started = Date.now()
  await waitForReplayQuiet(connection, 80, 300)
  clearInterval(interval)
  const elapsed = Date.now() - started
  check('无休止回放也会在封顶时返回', elapsed >= 250 && elapsed < 900, true)
}

// Noise that is not a session update must not hold the wait open.
{
  const { connection, push } = fake()
  const interval = setInterval(() => push({ method: 'other/notification' }), 20)
  const started = Date.now()
  await waitForReplayQuiet(connection, 80, 2_000)
  clearInterval(interval)
  check('无关通知不算回放', Date.now() - started < 400, true)
}

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
