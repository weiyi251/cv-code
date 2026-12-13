/**
 * apply() wiring: the entry point must register routes and the tool from a
 * bare context, and must tolerate an empty or invalid configuration without
 * taking the process down.
 *
 *   node test/apply.mjs
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep the plugin's own store out of the real home directory.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cv-code-home-'))
// Warming spawns the real agents; the wiring test must not start processes.
process.env.CV_CODE_NO_WARM = '1'

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

const mod = await import('../index.js')

function makeContext() {
  const state = { adapters: [], tools: [], effects: [] }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) {
        state.adapters.push({ providers, adapter })
        const dispose = () => {}
        dispose.replace = () => {}
        return dispose
      },
    },
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
    },
    inject(_deps, callback) {
      callback(ctx)
      return () => {}
    },
    webServer: {
      register() {
        return () => {}
      },
    },
    effect(factory) {
      const disposer = factory()
      state.effects.push(disposer)
      return () => {}
    },
    get() {
      return undefined
    },
  }
  return { ctx, state }
}

console.log('\n[1] empty configuration still installs the tool')
{
  const { ctx, state } = makeContext()
  mod.apply(ctx, { channels: [] })
  check('no adapter registered', state.adapters.length === 0, String(state.adapters.length))
  check('tool registered once', state.tools.length === 1)
  check('tool carries the expected name', state.tools[0].name === 'cv_code', state.tools[0].name)
  check('tool exposes an action parameter', state.tools[0].parameters.required.includes('action'))
  check('tool renders text', typeof state.tools[0].output.render === 'function')
}

console.log('\n[2] configured channels register provider routes')
{
  const { ctx, state } = makeContext()
  mod.apply(ctx, {
    channels: [
      { id: 'cb', command: 'codebuddy', label: 'CodeBuddy' },
      { id: 'cc', command: 'claude', args: ['--acp'] },
    ],
  })
  check('one adapter call', state.adapters.length === 1, String(state.adapters.length))
  const providers = state.adapters[0]?.providers ?? []
  check('both routes registered', providers.length === 2 && providers.includes('bridge-cb') && providers.includes('bridge-cc'), providers.join(','))
  const adapter = state.adapters[0].adapter
  const info = adapter.providerInfo('bridge-cb')
  check('providerInfo preserves the id', info.id === 'bridge-cb', info.id)
  check('providerInfo names the channel', info.name === 'CodeBuddy', info.name)
  const model = await adapter.resolveModel('bridge-cc', 'anything')
  check('model resolves', model.id === 'anything' && model.context.contextWindow > 0)
  check('unknown provider is refused clearly', (() => {
    try {
      adapter.providerInfo('nope')
      return false
    } catch (error) {
      return error.code === 'UNKNOWN_PROVIDER'
    }
  })())
}

console.log('\n[3] a broken configuration degrades instead of throwing')
{
  const { ctx, state } = makeContext()
  let threw = false
  try {
    mod.apply(ctx, { channels: [{ id: 'Bad Id', command: 'x' }] })
  } catch (error) {
    threw = true
  }
  check('apply did not throw', !threw)
  check('nothing was registered as a route', state.adapters.length === 0)
  check('the tool is still available for repair', state.tools.length === 1)
}

console.log('\n[4] an unknown provider is refused by name')
{
  const { ctx, state } = makeContext()
  mod.apply(ctx, { channels: [{ id: 'cb', command: 'codebuddy' }] })
  const adapter = state.adapters[0].adapter
  let code = ''
  try {
    adapter.providerInfo('bridge-ghost')
  } catch (error) {
    code = error.code ?? ''
  }
  check('UNKNOWN_PROVIDER', code === 'UNKNOWN_PROVIDER', code)
}

console.log('\n[5] the adapter satisfies every method the registry calls directly')
{
  const { ctx, state } = makeContext()
  mod.apply(ctx, { channels: [{ id: 'cb', command: 'codebuddy' }] })
  const adapter = state.adapters[0].adapter
  // The registry calls these without an optional chain, so a missing member is
  // a TypeError in the middle of a measurement, not a graceful degrade.
  for (const name of [
    'providerInfo',
    'providerRetryPolicy',
    'imageRequestPricing',
    'imageRequestTarget',
    'listModels',
    'resolveModel',
    'prepareCall',
    'stream',
  ]) {
    check(`adapter.${name} is callable`, typeof adapter[name] === 'function')
  }
  check('no image pricing is declared', adapter.imageRequestPricing('bridge-cb', 'any') === undefined)
  // The shape is `ImageRequestTarget`: `readImageRequest` reads these four
  // fields, so a target missing `maxImageBytes` fails the attachment read.
  const target = adapter.imageRequestTarget('bridge-cb', 'any', {
    type: 'image',
    attachment: { attachmentId: 'sha256:x', mediaType: 'image/png', bytes: 30, width: 10, height: 20 },
  })
  check(
    'image target describes the request copy',
    target.width === 10 &&
      target.height === 20 &&
      typeof target.maxImageBytes === 'number' &&
      typeof target.imageTargetBytes === 'number',
    JSON.stringify(target),
  )
  const model = await adapter.resolveModel('bridge-cb', 'any')
  check('context window defaults to 200k', model.context.contextWindow === 200_000, String(model.context.contextWindow))
}

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`)
process.exit(failures === 0 ? 0 : 1)
