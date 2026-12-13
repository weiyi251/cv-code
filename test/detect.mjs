/**
 * Local-CLI discovery checks: resolution, the Windows cmd.exe launch form, and
 * the version probe. Run on a machine with nothing installed and it prints the
 * misses; run on a real desktop and it prints what the settings page will show.
 */

import { launchSpec, resolveExecutable, versionOf } from '../lib/exec.js'
import { spawn } from 'node:child_process'

const names = ['node', 'npm', 'pnpm', 'codebuddy', 'opencode', 'claude', 'gemini', 'copilot', 'dsh']

for (const name of names) {
  const path = resolveExecutable(name)
  console.log(`${name.padEnd(10)} ${path ?? '—— 没找到'}`)
}

console.log('')
for (const name of ['node', 'npm', 'pnpm', 'codebuddy', 'opencode']) {
  const result = await versionOf(name)
  console.log(`${name.padEnd(10)} ${result.installed ? (result.version ?? '(无输出)') : '—— 未安装'}`)
}

console.log('')

// The launch form matters on its own: a spec that spawns must actually speak.
function echo(args) {
  return new Promise((done) => {
    const spec = launchSpec('codebuddy', args)
    if (spec === undefined) {
      done('—— codebuddy 未安装，跳过')
      return
    }
    let out = ''
    const child = spawn(spec.file, spec.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: spec.verbatim,
    })
    child.stdout.on('data', (chunk) => (out += chunk.toString('utf8')))
    child.stderr.on('data', (chunk) => (out += chunk.toString('utf8')))
    child.on('error', (error) => done(`spawn 失败: ${error.message}`))
    child.on('exit', (code) => done(`exit ${code}: ${out.split(/\r?\n/)[0] ?? ''}`))
    setTimeout(() => child.kill('SIGKILL'), 8000).unref?.()
  })
}

console.log(`launchSpec(codebuddy, ['--version']) -> ${await echo(['--version'])}`)
