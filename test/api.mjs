/**
 * The settings page's data plane: what `/state` hands the page, and that the
 * two new toggles (provider enabled, model visible) round-trip through `/update`.
 *
 *   node test/api.mjs
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cv-code-api-'))
process.env.CV_CODE_NO_WARM = '1'

const { normalizeChannels } = await import('../lib/channels.js')
const { handleApi } = await import('../lib/api.js')
const { writeStore } = await import('../lib/store.js')

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

writeStore([
  {
    id: 'ghost',
    label: 'Ghost',
    // A name no machine has, so both the ledger and the version scan answer
    // without starting a process.
    command: 'cv-code-definitely-not-installed',
    args: ['--acp'],
    models: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta', disabled: true },
    ],
  },
])

let raw = [
  {
    id: 'ghost',
    label: 'Ghost',
    command: 'cv-code-definitely-not-installed',
    args: ['--acp'],
    models: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta', disabled: true },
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
  adapter: () => ({ stream: async function* () {} }),
}

/** One request/response exchange against the real handler. */
async function exchange(method, path, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: `/cv-code${path}`,
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  let status = 0
  let text = ''
  const res = {
    writeHead(code) {
      status = code
    },
    end(value) {
      text += value ?? ''
    },
  }
  await handleApi(req, res, deps)
  return { status, body: text.length > 0 ? JSON.parse(text) : {} }
}

console.log('\n[1] /state carries what the page renders')
const state = await exchange('GET', '/state')
check('200', state.status === 200, String(state.status))
const route = state.body.routes?.[0]
check('one route', state.body.routes?.length === 1)
check('enabled reported', route.enabled === true)
// No preset knows this command, so the name falls back to the channel id —
// which is exactly what the ⊕ button restores.
check('default label falls back to the id', route.defaultLabel === 'ghost', String(route.defaultLabel))
check('models are objects', route.models?.[0]?.id === 'alpha')
check('hidden flag survives', route.models?.[1]?.disabled === true)
check('host named', typeof state.body.host === 'string' && state.body.host.length > 0)
check('checkedAt is a time', typeof state.body.checkedAt === 'number')
check('scan answered per channel', state.body.scanned?.[0]?.installed === false, JSON.stringify(state.body.scanned))

console.log('\n[2] the provider toggle round-trips')
const off = await exchange('POST', '/update', { id: 'ghost', patch: { enabled: false } })
check('update accepted', off.status === 200, JSON.stringify(off.body))
check('channel disabled', live[0].enabled === false)
check('not stored as true', raw[0].enabled === false)
const afterOff = await exchange('GET', '/state')
check('page sees it off', afterOff.body.routes?.[0]?.enabled === false)

console.log('\n[3] the model toggle round-trips')
const patch = await exchange('POST', '/update', {
  id: 'ghost',
  patch: {
    models: [
      { id: 'beta', name: 'Beta' },
      { id: 'alpha', name: 'Alpha', disabled: true },
      { id: 'gamma', name: 'Gamma', custom: true },
    ],
  },
})
check('update accepted', patch.status === 200, JSON.stringify(patch.body))
const afterModels = await exchange('GET', '/state')
const models = afterModels.body.routes?.[0]?.models ?? []
check('order kept', models[0]?.id === 'beta' && models[1]?.id === 'alpha', JSON.stringify(models))
check('alpha hidden', models[1]?.disabled === true)
check('custom kept', models[2]?.custom === true)

console.log('\n[4] a forced scan is answered and cached-cheap')
const scan = await exchange('POST', '/scan-all', { force: true })
check('200', scan.status === 200, String(scan.status))
check('one result', scan.body.results?.length === 1)
check('missing command reported', scan.body.results?.[0]?.installed === false)
check('host echoed', typeof scan.body.host === 'string')

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`)
process.exit(failures === 0 ? 0 : 1)
