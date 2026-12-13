/**
 * The provider list: enable/disable, model order, model visibility.
 *
 * These are the decisions the settings page makes with a toggle and an arrow,
 * so they must survive a restart in the store — not live only in the UI.
 *
 *   node test/providers.mjs
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cv-code-providers-'))
process.env.CV_CODE_NO_WARM = '1'

const { normalizeChannels } = await import('../lib/channels.js')
const { updateChannel, ledger } = await import('../lib/manage.js')
const { BridgeAdapter } = await import('../lib/adapter.js')
const mod = await import('../index.js')

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

let raw = [
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    command: 'codebuddy',
    args: ['--acp'],
    models: [
      { id: 'hy4std', name: 'Hy4 std', efforts: [{ id: 'high', name: 'High' }] },
      { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 200_000 },
    ],
  },
]
let live = normalizeChannels({ channels: raw })

const deps = {
  ctx: { get: () => undefined },
  getChannels: () => live,
  getRaw: () => raw,
  commit: (next) => {
    live = normalizeChannels({ channels: next })
    raw = next.map((entry) => ({ ...entry }))
    return live
  },
}

console.log('\n[1] enabled is the default and only the exception is stored')
check('channel starts enabled', live[0].enabled === true)
await updateChannel(deps, { id: 'codebuddy', patch: { enabled: false } })
check('stored as false', raw[0].enabled === false, JSON.stringify(raw[0]))
check('normalized as false', live[0].enabled === false)
await updateChannel(deps, { id: 'codebuddy', patch: { enabled: true } })
check('true removes the field', raw[0].enabled === undefined, JSON.stringify(raw[0]))

console.log('\n[2] model order and visibility are stored')
await updateChannel(deps, {
  id: 'codebuddy',
  patch: {
    models: [
      { id: 'glm-5.4', name: 'GLM-5.4', disabled: true },
      { id: 'hy4std', name: 'Hy4 std' },
      { id: 'my-model', name: 'My Model', custom: true },
    ],
  },
})
const models = live[0].models
check('order kept', models[0].id === 'glm-5.4' && models[2].id === 'my-model', JSON.stringify(models))
check('disabled kept', models[0].disabled === true)
check('custom kept', models[2].custom === true)
check(
  'what the page cannot see is not erased',
  JSON.stringify(models[1].efforts) === '[{"id":"high","name":"High"}]',
  JSON.stringify(models[1]),
)

console.log('\n[3] a disabled model does not reach the model picker')
const adapter = new BridgeAdapter({ get: () => undefined }, live)
const listed = await adapter.listModels('bridge-codebuddy')
check('hidden model filtered', !listed.some((model) => model.id === 'glm-5.4'), JSON.stringify(listed))
check('visible model offered', listed.some((model) => model.id === 'hy4std'))
check('custom model offered', listed.some((model) => model.id === 'my-model'))
check('order follows the list', listed[0].id === 'hy4std' && listed[1].id === 'my-model', JSON.stringify(listed.map((m) => m.id)))

console.log('\n[4] every model disabled lists nothing instead of re-discovering')
await updateChannel(deps, {
  id: 'codebuddy',
  patch: { models: models.map((model) => ({ id: model.id, name: model.name, disabled: true })) },
})
const none = await new BridgeAdapter({ get: () => undefined }, live).listModels('bridge-codebuddy')
check('empty result', none.length === 0, JSON.stringify(none))

console.log('\n[5] a per-model context window survives normalization')
await updateChannel(deps, {
  id: 'codebuddy',
  patch: { models: [{ id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 200_000 }] },
})
check('kept', live[0].models[0].contextWindow === 200_000, JSON.stringify(live[0].models[0]))
const resolved = await new BridgeAdapter({ get: () => undefined }, live).resolveModel('bridge-codebuddy', 'glm-5.4')
check('used by resolveModel', resolved.context.contextWindow === 200_000, String(resolved.context.contextWindow))

console.log('\n[6] the ledger tells the page what it needs')
const rows = await ledger(deps.ctx, live)
check('enabled reported', rows[0].enabled === true)
check('models are objects', typeof rows[0].models[0] === 'object' && rows[0].models[0].id === 'glm-5.4')
check('default label known', rows[0].defaultLabel === 'CodeBuddy', String(rows[0].defaultLabel))

console.log('\n[7] a disabled channel is not registered as a provider route')
{
  const state = { adapters: [], tools: [], effects: [] }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers) {
        state.adapters.push([...providers])
        const dispose = () => {}
        dispose.replace = (next) => {
          state.adapters.push([...next])
        }
        return dispose
      },
    },
    tools: { register: () => () => {} },
    inject(_deps, callback) {
      callback(ctx)
      return () => {}
    },
    webServer: { register: () => () => {} },
    effect(factory) {
      state.effects.push(factory())
      return () => {}
    },
    get: () => undefined,
  }
  // The plugin reads its store on start; seed it through the file it owns.
  const { writeStore } = await import('../lib/store.js')
  writeStore([
    { id: 'on', command: 'codebuddy' },
    { id: 'off', command: 'opencode', enabled: false },
  ])
  mod.apply(ctx, { channels: [] })
  check('one registration', state.adapters.length === 1, String(state.adapters.length))
  check('only the enabled route', state.adapters[0]?.join(',') === 'bridge-on', state.adapters[0]?.join(','))
}

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`)
process.exit(failures === 0 ? 0 : 1)
