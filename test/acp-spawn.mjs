/**
 * A channel whose CLI is not installed must fail as "this agent does not run",
 * never as an uncaught 'error' event on the child process — that exception
 * takes the whole harness down, which is what happened when a preset was added
 * before its npm package was installed.
 *
 * Resolution now catches the missing command before any spawn happens, so the
 * code is `ACP_NOT_INSTALLED`; `ACP_SPAWN_FAILED` stays for a binary that
 * resolves but cannot start (a bad interpreter, a permission problem).
 *
 *   node test/acp-spawn.mjs
 */

import { warmConnection } from '../lib/acp.js'

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

const channel = { command: 'cv-code-no-such-agent', args: ['--acp'] }

let caught
try {
  await warmConnection(channel)
  caught = undefined
} catch (error) {
  caught = error
}

check('warmConnection rejects instead of killing the process', caught !== undefined)

check(
  'the failure says the command could not be spawned',
  caught?.code === 'ACP_NOT_INSTALLED' || caught?.code === 'ACP_SPAWN_FAILED',
  caught === undefined ? 'resolved' : `${caught.code}: ${caught.message}`,
)

check(
  'the message names the command that is missing',
  typeof caught?.message === 'string' && caught.message.includes('cv-code-no-such-agent'),
  caught?.message,
)

// Reaching this line at all is the point: an unheard 'error' event would have
// thrown here and killed the process before any check could run.
check('the failure is an Error with a code', caught instanceof Error && typeof caught.code === 'string')

if (failures > 0) {
  console.log(`${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('all checks passed')
}
