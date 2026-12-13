/**
 * Local process checks the settings page needs.
 *
 * Nothing here starts a conversation: the goal is to tell "installed" apart from
 * "missing" without paying for a model round trip. Resolution goes through
 * `lib/exec.js`, so a desktop channel finds the CLI the user already runs —
 * including the `.cmd` shims npm installs on Windows — instead of insisting on
 * the app's own bundled environment.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { launchSpec } from './exec.js'

/**
 * Run one install recipe and keep the tail of what it printed.
 *
 * The argv comes from a fixed preset table, never from the request. This is the
 * phone path: with no terminal in the user's hands, the page has to be able to
 * do what `npm install -g …` does. On a desktop it stays available for a channel
 * whose CLI really is missing, but nothing installs anything by itself.
 * @param recipe - argv such as ['npm', 'install', '-g', '<package>'].
 * @param options - timeoutMs, default five minutes.
 */
export function runInstaller(recipe, { timeoutMs = 300_000 } = {}) {
  const [name, ...args] = recipe
  const spec = packageManagerSpec(name, args)
  if (spec === undefined) {
    return Promise.resolve({
      output: '',
      ok: false,
      exitCode: null,
      timedOut: false,
      detail: `找不到 ${name}：PATH、DSH 自带运行时和 node 安装目录里都没有`,
    })
  }

  return new Promise((resolve) => {
    let output = ''
    let settled = false
    let timer
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ output: output.trim(), ...result })
    }
    const child = spawn(spec.file, spec.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      windowsVerbatimArguments: spec.verbatim,
    })
    const append = (chunk) => {
      output = (output + chunk.toString('utf8')).slice(-4_000)
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', (error) => finish({ ok: false, exitCode: null, timedOut: false, detail: error.message }))
    child.on('exit', (code) => finish({ ok: code === 0, exitCode: code ?? null, timedOut: false }))
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, exitCode: null, timedOut: true })
    }, timeoutMs)
    timer.unref?.()
  })
}

/**
 * Resolve a package manager, including the runtime the app ships with.
 *
 * A phone has no shell PATH to speak of: dshgo runs its own Node, and `npm`
 * exists only inside that runtime. Resolving through PATH alone reported "this
 * machine has no npm" on a device that plainly does. The candidates below cover
 * the places a bundled runtime keeps it.
 * @param name - `npm` or `pnpm`.
 * @param args - arguments to pass through.
 * @returns a launch spec, or undefined when nothing resolves.
 */
function packageManagerSpec(name, args) {
  const direct = launchSpec(name, args)
  if (direct !== undefined) return direct

  const nodeDirectory = dirname(process.execPath)
  const bundled = [
    join(nodeDirectory, `${name}.cmd`),
    join(nodeDirectory, name),
    join(nodeDirectory, '..', 'lib', 'node_modules', name, 'bin', `${name}-cli.js`),
    join(nodeDirectory, 'node_modules', name, 'bin', `${name}-cli.js`),
  ]
  for (const candidate of bundled) {
    if (!existsSync(candidate)) continue
    if (candidate.endsWith('.js')) {
      return { file: process.execPath, args: [candidate, ...args], verbatim: false, resolved: candidate }
    }
    return { file: candidate, args, verbatim: false, resolved: candidate }
  }

  // The app ships its own runtime; a package manager there works even when the
  // device has no system Node at all.
  const runtime = process.env.DSH_RUNTIME_DIR ?? join(dirname(process.execPath), '..', 'runtime')
  const shipped = [
    join(runtime, 'primary-runtime', 'dependencies', name, 'bin', `${name}.mjs`),
    join(runtime, 'primary-runtime', 'dependencies', name, 'bin', `${name}.js`),
  ]
  for (const candidate of shipped) {
    if (!existsSync(candidate)) continue
    return { file: process.execPath, args: [candidate, ...args], verbatim: false, resolved: candidate }
  }
  return undefined
}

/**
 * Whether a command resolves on this machine.
 *
 * Resolution is the check: a name that finds no file in PATH or the well-known
 * install directories is missing, and one that resolves is installed. A non-zero
 * exit still means the binary exists, so only a spawn error would count — and
 * resolution already ruled that out.
 * @param command - the executable name or path.
 */
export function probeCommand(command) {
  const spec = launchSpec(command, ['--version'])
  if (spec === undefined) return Promise.resolve(false)

  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawn(spec.file, spec.args, {
        stdio: 'ignore',
        windowsVerbatimArguments: spec.verbatim,
      })
    } catch {
      done(false)
      return
    }
    child.on('error', () => done(false))
    child.on('exit', () => done(true))
    setTimeout(() => {
      child.kill('SIGKILL')
      done(true)
    }, 5000).unref?.()
  })
}
