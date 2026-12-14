/**
 * Channel management: add, edit, remove, key storage — the paths the settings
 * page and the agent tool share.
 *
 *   node test/manage.mjs
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cv-code-manage-'))

const { normalizeChannels } = await import('../lib/channels.js')
const {
  addChannel,
  updateChannel,
  removeChannel,
  installChannel,
  storeKey,
  ledger,
  presetsForUi,
} = await import('../lib/manage.js')
const { installRecipeFor } = await import('../lib/presets.js')

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

let raw = []
let live = []
const secrets = new Map()

const ctx = {
  get(name) {
    if (name === 'credentials') {
      return {
        async set(ref, value) {
          secrets.set(ref, value)
        },
        async describe(ref) {
          return { configured: secrets.has(ref) }
        },
      }
    }
    return undefined
  },
}

const deps = {
  ctx,
  getChannels: () => live,
  getRaw: () => raw,
  commit: (next) => {
    const normalized = normalizeChannels({ channels: next })
    const snapshot = next
    raw = snapshot
    live = normalized
    return normalized
  },
}

console.log('\n[1] add from a preset')
await addChannel(deps, { id: 'codebuddy', preset: 'codebuddy' })
check('channel created', live.length === 1 && live[0].id === 'codebuddy')
check('kind is acp', live[0]?.kind === 'acp')
check('default args', JSON.stringify(live[0]?.args) === '["--acp"]', JSON.stringify(live[0]?.args))
check('raw keeps the definition', raw[0]?.command === 'codebuddy', JSON.stringify(raw[0]))

console.log('\n[2] duplicate and unknown preset are refused')
let duplicate = ''
try {
  await addChannel(deps, { id: 'codebuddy', preset: 'codebuddy' })
} catch (error) {
  duplicate = error.code ?? ''
}
check('duplicate refused', duplicate === 'INVALID_ARGS', duplicate)
let unknown = ''
try {
  await addChannel(deps, { id: 'nope', preset: 'nope' })
} catch (error) {
  unknown = error.code ?? ''
}
check('unknown preset refused', unknown === 'INVALID_ARGS', unknown)

console.log('\n[3] a custom channel accepts every parameter')
await addChannel(deps, {
  id: 'claude',
  command: 'claude',
  args: ['--acp', '--verbose'],
  cwd: '/tmp',
  mode: 'plan',
  model: 'opus',
  timeoutMs: 60000,
  contextWindow: 128000,
})
const claude = live.find((channel) => channel.id === 'claude')
check('args kept', claude?.args.length === 2, JSON.stringify(claude?.args))
check('cwd kept', claude?.cwd === '/tmp')
check('mode kept', claude?.mode === 'plan')
check('model kept', claude?.model === 'opus')
check('timeout kept', claude?.timeoutMs === 60000)
check('context window kept', claude?.contextWindow === 128000, String(claude?.contextWindow))

console.log('\n[4] update changes one field and leaves the rest')
await updateChannel(deps, { id: 'claude', patch: { mode: 'acceptEdits', contextWindow: 64000 } })
const updated = live.find((channel) => channel.id === 'claude')
check('mode changed', updated?.mode === 'acceptEdits')
check('context window updated', updated?.contextWindow === 64000, String(updated?.contextWindow))
check('command untouched', updated?.command === 'claude')
check('args untouched', updated?.args.length === 2)

console.log('\n[5] an empty value clears the field')
await updateChannel(deps, { id: 'claude', patch: { cwd: '' } })
check('cwd cleared', live.find((channel) => channel.id === 'claude')?.cwd === undefined)

console.log('\n[6] env is merged and cleaned')
await updateChannel(deps, { id: 'claude', patch: { env: { FOO: 'bar' } } })
check('env set', live.find((channel) => channel.id === 'claude')?.env?.FOO === 'bar')
await updateChannel(deps, { id: 'claude', patch: { env: {} } })
check('env cleared', live.find((channel) => channel.id === 'claude')?.env === undefined)

console.log('\n[7] keys land under the channel name')
const stored = await storeKey(ctx, { id: 'codebuddy', secret: 'sk-1' }, live)
check('stored', secrets.get(stored.credential) === 'sk-1', [...secrets.keys()].join(','))

console.log('\n[8] ledger reports install state without starting a conversation')
const rows = await ledger(ctx, live)
check('one row per channel', rows.length === 2)
const codebuddyRow = rows.find((row) => row.id === 'codebuddy')
check('install probed', typeof codebuddyRow.installed === 'boolean')
check('args rendered', Array.isArray(codebuddyRow.args))

console.log('\n[9] remove only touches the target')
await removeChannel(deps, { id: 'claude' })
check('claude gone', !live.some((channel) => channel.id === 'claude'))
check('codebuddy kept', live.some((channel) => channel.id === 'codebuddy'))
let missing = ''
try {
  await removeChannel(deps, { id: 'ghost' })
} catch (error) {
  missing = error.code ?? ''
}
check('unknown id refused', missing === 'INVALID_ARGS', missing)

console.log('\n[10] presets describe themselves')
const presets = presetsForUi()
check('presets listed', presets.length > 0)
check('each names a command', presets.every((preset) => typeof preset.command === 'string'))

console.log('\n[11] only a known command gets an install entry')
check(
  'preset row carries the npm recipe',
  codebuddyRow.installer === 'npm install -g @tencent-ai/codebuddy-code',
  String(codebuddyRow.installer),
)
check('recipe is not stored with the channel', raw[0]?.install === undefined, JSON.stringify(raw[0]))
await addChannel(deps, { id: 'custom', command: 'my-own-agent' })
const customRow = (await ledger(ctx, live)).find((row) => row.id === 'custom')
check('no recipe for a hand-typed command', customRow?.installer === undefined, String(customRow?.installer))
let refused = ''
try {
  await installChannel(deps, { id: 'custom' })
} catch (error) {
  refused = error.code ?? ''
}
check('install refused without a recipe', refused === 'NO_INSTALLER', refused)
let ghostInstall = ''
try {
  await installChannel(deps, { id: 'ghost' })
} catch (error) {
  ghostInstall = error.code ?? ''
}
check('install of an unknown channel refused', ghostInstall === 'INVALID_ARGS', ghostInstall)
const byPath = installRecipeFor('/usr/local/bin/codebuddy')
check('a path gets no recipe', byPath === undefined, String(byPath))
const byShim = installRecipeFor('codebuddy.cmd')
check(
  'a Windows shim still matches its preset',
  byShim?.join(' ') === 'npm install -g @tencent-ai/codebuddy-code',
  String(byShim),
)

console.log('\n[12] doubao CLI is a built-in preset')
const doubaoEntry = presets.find((preset) => preset.id === 'doubao')
check('doubao preset listed', doubaoEntry?.command === 'doubao', JSON.stringify(doubaoEntry))
check('doubao uses acp serve', doubaoEntry?.args?.join(' ') === 'acp serve', String(doubaoEntry?.args))
check(
  'doubao npm recipe',
  installRecipeFor('doubao')?.join(' ') === 'npm install -g @bytedance/doubao-cli',
  String(installRecipeFor('doubao')),
)
check(
  'doubao shim matches',
  installRecipeFor('doubao.cmd')?.join(' ') === 'npm install -g @bytedance/doubao-cli',
)

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`)
process.exit(failures === 0 ? 0 : 1)
