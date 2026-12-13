/**
 * Where a CLI lives on this machine, and the exact argv that starts it.
 *
 * The plugin runs on two very different hosts. On a phone (dshgo) the only
 * toolchain is the one the app ships, so "install" is the only way to get an
 * agent. On a desktop the user already has node, npm and often several coding
 * CLIs installed — a channel should drive *that* installation, the same binary
 * the person runs in their own terminal, instead of installing a second copy
 * somewhere private.
 *
 * Two Windows facts shape this module: npm installs `.cmd` shims rather than
 * `.exe`, and Node refuses to spawn a `.cmd` without a shell (EINVAL since
 * 20.12, ENOENT before that). So resolution has to honor PATHEXT, and the
 * launch spec has to be routed through cmd.exe with the whole command line
 * wrapped in quotes.
 */

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const WINDOWS = process.platform === 'win32'

/** Whether one path is an existing regular file. */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Directories a bare name is looked up in, beyond PATH.
 *
 * PATH alone misses the installs people actually use: npm's global prefix is
 * next to the node binary (not always exported), and package managers that do
 * not edit PATH (bun, volta, pnpm's own home, Homebrew on Apple Silicon) land
 * in fixed places.
 * @param env - the environment to resolve against.
 */
function searchDirectories(env) {
  const seen = new Set()
  const dirs = []
  const push = (dir) => {
    if (typeof dir !== 'string' || dir.length === 0) return
    const normalized = dir.replace(/[/\\]+$/, '')
    if (normalized.length === 0 || seen.has(normalized)) return
    seen.add(normalized)
    dirs.push(normalized)
  }

  for (const dir of (env.PATH ?? env.Path ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    push(dir.trim())
  }

  // npm -g puts bins beside the node that installed them.
  if (typeof process.execPath === 'string' && process.execPath.length > 0) {
    push(dirname(process.execPath))
  }

  const home = homedir()
  if (WINDOWS) {
    push(join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm'))
    push(join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'pnpm'))
    push(join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Microsoft', 'WindowsApps'))
    push(join(home, '.bun', 'bin'))
    push(join(home, '.volta', 'bin'))
    push(join(home, '.cargo', 'bin'))
  } else {
    push('/usr/local/bin')
    push('/usr/bin')
    push('/opt/homebrew/bin')
    push('/opt/local/bin')
    push(join(home, '.local', 'bin'))
    push(join(home, '.bun', 'bin'))
    push(join(home, '.volta', 'bin'))
    push(join(home, '.cargo', 'bin'))
    push(join(home, '.npm-global', 'bin'))
    push(join(home, 'Library', 'pnpm'))
  }
  return dirs
}

/**
 * Suffixes a bare name may carry, in the order worth trying.
 *
 * `.exe` before `.cmd`: a native build is what a vendor ships when it has one,
 * and it is the only form that needs no shell.
 */
function extensions(env) {
  if (!WINDOWS) return ['']
  const declared = (env.PATHEXT ?? '').split(';').map((item) => item.trim().toLowerCase())
  const ordered = ['.exe', '.cmd', '.bat', '.com', ...declared]
  return [...new Set(ordered.filter((item) => item.length > 0))]
}

/**
 * Absolute path of one command, or undefined when this machine has no such file.
 *
 * An absolute path is verified as-is. A bare name is searched through PATH plus
 * the well-known install directories. Anything else — a relative path with a
 * separator — is resolved against `cwd`, because guessing a base is how a
 * channel silently runs a different binary than the one on screen.
 * @param command - bare name or path, as the channel spells it.
 * @param options - `env` and `cwd` for the lookup.
 */
export function resolveExecutable(command, options = {}) {
  const env = options.env ?? process.env
  if (typeof command !== 'string' || command.trim().length === 0) return undefined
  const wanted = command.trim()
  const suffixed = (base) => {
    const list = extensions(env)
    // A name that already ends in a known suffix is tried exactly once.
    if (WINDOWS && extensions(env).some((ext) => wanted.toLowerCase().endsWith(ext))) return [base]
    return list.map((ext) => base + ext)
  }

  if (isAbsolute(wanted) || /[/\\]/.test(wanted)) {
    const base = isAbsolute(wanted) ? wanted : resolve(options.cwd ?? process.cwd(), wanted)
    for (const candidate of suffixed(base)) {
      if (isFile(candidate)) return candidate
    }
    return undefined
  }

  for (const dir of searchDirectories(env)) {
    for (const candidate of suffixed(join(dir, wanted))) {
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

/** Quote one argument for a cmd.exe command line. */
function quoteForCmd(value) {
  if (value.length === 0) return '""'
  if (!/[\s"&|<>^()]/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

/**
 * The exact file and argv to hand `child_process.spawn`.
 *
 * On Windows a `.cmd`/`.bat` is a batch file, and Node will not execute one
 * without a shell. The safe form — the one cross-spawn settled on — is
 * `cmd.exe /d /s /c "…"` with the entire command line as ONE argument, itself
 * quoted, and verbatim arguments so Node does not re-quote it.
 * @param command - bare name or path.
 * @param args - arguments for the executable itself.
 * @param options - `env` and `cwd` for resolution.
 * @returns `{ file, args, verbatim, resolved }`, or undefined when not installed.
 */
export function launchSpec(command, args = [], options = {}) {
  const env = options.env ?? process.env
  const resolved = resolveExecutable(command, options)
  if (resolved === undefined) return undefined

  const list = args.map(String)
  if (WINDOWS && /\.(cmd|bat)$/i.test(resolved)) {
    const inner = [quoteForCmd(resolved), ...list.map(quoteForCmd)].join(' ')
    return {
      file: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `"${inner}"`],
      verbatim: true,
      resolved,
    }
  }
  return { file: resolved, args: list, verbatim: false, resolved }
}

/**
 * Ask one executable for its version.
 *
 * Only used where a version is worth a process start (the settings page's
 * per-channel detail), never during a list refresh.
 * @param command - bare name or path.
 * @param options - `env`, `cwd`, `timeoutMs`.
 * @returns `{ installed, path, version }` — version is the first line of output.
 */
export function versionOf(command, options = {}) {
  const spec = launchSpec(command, ['--version'], options)
  if (spec === undefined) {
    return Promise.resolve({ installed: false, path: undefined, version: undefined })
  }
  return new Promise((resolvePromise) => {
    let output = ''
    let settled = false
    const done = (version) => {
      if (settled) return
      settled = true
      resolvePromise({ installed: true, path: spec.resolved, version })
    }
    let child
    try {
      child = spawn(spec.file, spec.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: spec.verbatim,
      })
    } catch (error) {
      resolvePromise({ installed: false, path: undefined, version: undefined, detail: error.message })
      return
    }
    const append = (chunk) => {
      output += chunk.toString('utf8')
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', () => done(undefined))
    child.on('exit', () => {
      const first = output.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0)
      done(first === undefined ? undefined : first.slice(0, 120))
    })
    setTimeout(() => {
      child.kill('SIGKILL')
      done(undefined)
    }, options.timeoutMs ?? 6000).unref?.()
  })
}
