/**
 * Does the terminal seam actually run what an ACP agent writes?
 *
 * CodeBuddy's own shell calls are POSIX: `pwd; ls -la /d/Workspace 2>&1 | head`.
 * Under cmd.exe that printed nothing at all, which is what the agent reported
 * back as "my command tool returns no output".
 *
 *   node test/terminal-shell.mjs
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { POSIX_COMMAND, posixShell } from '../lib/acp.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch {
    console.log(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`)
    process.exitCode = 1
  }
}

const run = (command) =>
  new Promise((resolve) => {
    const shell = posixShell()
    const child =
      POSIX_COMMAND.test(command) && shell !== undefined
        ? spawn(shell, ['-lc', command], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        : spawn(command, [], { stdio: ['ignore', 'pipe', 'pipe'], shell: true, windowsHide: true })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('close', () => resolve(output.trim()))
  })

check('echo 归默认 shell', POSIX_COMMAND.test('echo PROBE_OK'), false)
check('分号是 POSIX 语法', POSIX_COMMAND.test('pwd; ls -la'), true)
check('管道是 POSIX 语法', POSIX_COMMAND.test('gh --version 2>&1 | head -3'), true)
check('/dev/null 是 POSIX 语法', POSIX_COMMAND.test('ls /tmp 2>/dev/null'), true)
check('纯 git 命令归默认 shell', POSIX_COMMAND.test('git --version'), false)

const shell = posixShell()
console.log(JSON.stringify({ platform: process.platform, posixShell: shell ?? null }))

if (shell !== undefined) {
  check('分号串起两条命令', (await run('echo one; echo two')).split(/\r?\n/), ['one', 'two'])
  check('管道可用', (await run('git --version 2>&1 | head -1')).startsWith('git version'), true)
  check(
    'pwd 可用',
    (await run('pwd')).replace(/\\/g, '/').toLowerCase().endsWith('/cv-code'),
    true,
  )
} else if (process.platform === 'win32') {
  console.log('skip: no bash on this machine, cmd is the only shell')
}

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
