/**
 * The settings page's data plane.
 *
 * A plain webserver route rather than a generated Remote method, because this
 * bundle has no build step. The web server hands a handler the raw Node request
 * and response, so this module owns the exchange.
 *
 * A browser on another origin is refused through Fetch metadata, so a page
 * elsewhere cannot drive the user's channels.
 */

import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { BridgeError } from './channels.js'
import { launchSpec } from './exec.js'
import {
  addChannel,
  detectPresets,
  discoverChannel,
  installChannel,
  removeChannel,
  scanAll,
  scanChannel,
  updateChannel,
  storeKey,
  ledger,
  presetsForUi,
  probeCommand,
  EDITABLE_FIELDS,
  ENV_HINT,
} from './manage.js'

const MAX_BODY_BYTES = 64 * 1024
const signInCache = new Map()
const SIGN_IN_CACHE_MS = 60_000

function send(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function crossOrigin(req) {
  const site = req.headers['sec-fetch-site']
  return typeof site === 'string' && site !== 'same-origin' && site !== 'none'
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new BridgeError('request body too large', 'INVALID_ARGS')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new BridgeError('body 必须是 JSON', 'INVALID_ARGS')
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new BridgeError('body 必须是一个对象', 'INVALID_ARGS')
  }
  return parsed
}

/** Whether the vendor's CLI considers this machine signed in. */
async function signInState(channel) {
  const cached = signInCache.get(channel.id)
  if (cached !== undefined && Date.now() - cached.at < SIGN_IN_CACHE_MS) return cached.value

  const installed = await probeCommand(channel.command)
  if (!installed) {
    const value = { installed: false, signedIn: false, detail: `${channel.command} 没有安装` }
    signInCache.set(channel.id, { at: Date.now(), value })
    return value
  }

  // A `.cmd` shim needs cmd.exe on Windows; `spawn(command)` alone is EINVAL
  // there, which used to look like "未登录" for every npm install.
  const spec = launchSpec(channel.command, [...(channel.args ?? []), '-p', '回复 ok'], {
    env: { ...process.env, ...(channel.env ?? {}) },
    cwd: channel.cwd,
  })
  if (spec === undefined) {
    const value = { installed: false, signedIn: false, detail: `${channel.command} 没有安装` }
    signInCache.set(channel.id, { at: Date.now(), value })
    return value
  }

  const value = await new Promise((resolve) => {
    const child = spawn(spec.file, spec.args, {
      cwd: channel.cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: spec.verbatim,
      env: { ...process.env, CI: '1', ...(channel.env ?? {}) },
    })
    let out = ''
    let err = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      resolve(result)
    }
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8')
      if (out.trim().length > 0) finish({ installed: true, signedIn: true, detail: out.trim().slice(0, 80) })
    })
    child.stderr.on('data', (chunk) => {
      err += chunk.toString('utf8')
      if (/authentication required|not logged in|please use \/login/i.test(err)) {
        finish({ installed: true, signedIn: false, detail: err.trim().slice(0, 200) })
      }
    })
    child.on('error', (error) => finish({ installed: false, signedIn: false, detail: error.message }))
    child.on('exit', () => {
      if (out.trim().length > 0) finish({ installed: true, signedIn: true, detail: out.trim().slice(0, 80) })
      else finish({ installed: true, signedIn: false, detail: err.trim().slice(0, 200) || '没有输出' })
    })
    setTimeout(() => finish({ installed: true, signedIn: false, detail: '探测超时' }), 25_000).unref?.()
  })

  signInCache.set(channel.id, { at: Date.now(), value })
  return value
}

/** Start the vendor's own sign-in surface and report where the user should go. */
async function beginSignIn(channel) {
  const installed = await probeCommand(channel.command)
  if (!installed) throw new BridgeError(`${channel.command} 没有安装，先安装它`, 'CLI_UNAVAILABLE')
  const port = 8100 + Math.floor(Math.random() * 400)
  const spec = launchSpec(channel.command, ['--serve', '--port', String(port)], {
    env: { ...process.env, ...(channel.env ?? {}) },
    cwd: channel.cwd,
  })
  if (spec === undefined) throw new BridgeError(`${channel.command} 没有安装，先安装它`, 'CLI_UNAVAILABLE')
  const child = spawn(spec.file, spec.args, {
    cwd: channel.cwd,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    windowsVerbatimArguments: spec.verbatim,
    env: { ...process.env, CI: '1', ...(channel.env ?? {}) },
  })
  child.unref()

  const url = await new Promise((resolve, reject) => {
    let buffered = ''
    const timer = setTimeout(
      () => reject(new BridgeError('登录服务没有在 20 秒内给出地址', 'TIMEOUT')),
      20_000,
    )
    const onData = (chunk) => {
      buffered += chunk.toString('utf8')
      const match = buffered.match(/https?:\/\/\S+\?password=\S+/)
      if (match !== null) {
        clearTimeout(timer)
        resolve(match[0])
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(new BridgeError(error.message, 'CLI_UNAVAILABLE'))
    })
  })

  signInCache.delete(channel.id)
  return { url, pid: child.pid }
}

/**
 * Answer one HTTP exchange.
 * @param req - the Node request the web server matched to this route.
 * @param res - the Node response this handler owns to completion.
 * @param deps - live channel accessors and the plugin context.
 */
export async function handleApi(req, res, deps) {
  if (crossOrigin(req)) {
    send(res, 403, { error: 'cross-origin request refused' })
    return
  }

  const url = new URL(req.url ?? '/', 'http://dsh.invalid')
  const path = url.pathname.replace(/^\/cv-code/, '')
  const ctx = deps.ctx

  try {
    if (req.method === 'GET' && path === '/state') {
      const scanned = await scanAll(deps).catch(() => ({ checkedAt: undefined, results: [] }))
      send(res, 200, {
        routes: await ledger(ctx, deps.getChannels()),
        presets: presetsForUi(),
        // What this machine already runs, so adding a channel can reuse the
        // user's own install instead of offering to install a second copy.
        detected: detectPresets(deps),
        // The account row says where the vendor's login lives, which is the
        // machine name for a CLI that keeps its credentials locally.
        host: hostname(),
        // Versions are cached for minutes; the 检查 button forces a new look.
        checkedAt: scanned.checkedAt,
        scanned: scanned.results,
        fields: EDITABLE_FIELDS,
        envHint: ENV_HINT,
      })
      return
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req)

      if (path === '/add') {
        send(res, 200, { ok: true, ...(await addChannel(deps, body)) })
        return
      }
      if (path === '/update') {
        send(res, 200, { ok: true, ...(await updateChannel(deps, body)) })
        return
      }
      if (path === '/remove') {
        send(res, 200, { ok: true, ...(await removeChannel(deps, body)) })
        return
      }
      if (path === '/key') {
        const result = await storeKey(ctx, body, deps.getChannels())
        send(res, 200, { ok: true, ...result })
        return
      }
      if (path === '/catalogue') {
        send(res, 200, { ok: true, ...(await discoverChannel(deps, body)) })
        return
      }
      // One process start, on demand: the version a channel's detail panel shows.
      if (path === '/scan') {
        send(res, 200, { ok: true, ...(await scanChannel(deps, body)) })
        return
      }
      // The list's version column, refreshed when the user asks.
      if (path === '/scan-all') {
        send(res, 200, { ok: true, host: hostname(), ...(await scanAll(deps, { force: body.force === true })) })
        return
      }
      // Long on purpose: this runs a package manager, so the request stays open
      // until the install finishes or hits its own five-minute ceiling.
      if (path === '/install') {
        send(res, 200, { ok: true, ...(await installChannel(deps, body)) })
        return
      }
      if (path === '/probe') {
        const channel = deps.getChannels().find((candidate) => candidate.id === body.id)
        if (channel === undefined) throw new BridgeError(`没有通道 "${body.id}"`, 'INVALID_ARGS')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 120_000)
        let text = ''
        let reasoning = ''
        try {
          for await (const chunk of deps.adapter().stream({
            provider: channel.provider,
            model: body.model ?? channel.models.find((entry) => entry.disabled !== true)?.id ?? channel.model,
            messages: [
              {
                role: 'user',
                source: { kind: 'user' },
                content: [{ type: 'text', text: '回复 ok' }],
              },
            ],
            signal: controller.signal,
          })) {
            if (chunk.type === 'text-delta') text += chunk.text
            if (chunk.type === 'reasoning-delta') reasoning += chunk.text
          }
        } finally {
          clearTimeout(timer)
          controller.abort()
        }
        send(res, 200, {
          ok: true,
          reply: text.trim().slice(0, 300),
          reasoning: reasoning.trim().slice(0, 300),
        })
        return
      }
      if (path === '/login') {
        const channel = deps.getChannels().find((candidate) => candidate.id === body.id)
        if (channel === undefined) throw new BridgeError(`没有通道 "${body.id}"`, 'INVALID_ARGS')
        send(res, 200, { ok: true, ...(await beginSignIn(channel)) })
        return
      }
      if (path === '/login-status') {
        const channel = deps.getChannels().find((candidate) => candidate.id === body.id)
        if (channel === undefined) throw new BridgeError(`没有通道 "${body.id}"`, 'INVALID_ARGS')
        send(res, 200, { ok: true, ...(await signInState(channel)) })
        return
      }
    }

    send(res, 404, { error: 'not found' })
  } catch (error) {
    send(res, 400, { error: error?.message ?? String(error), code: error?.code ?? 'ERROR' })
  }
}
