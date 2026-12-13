/**
 * Thinking levels on a channel nobody has discovered.
 *
 * Settings-page discovery stores each model's `efforts` in the channel. A fresh
 * install has no stored list: the picker still shows the models (they come from
 * the live answer) and, before this, showed them without any thinking level —
 * the phone symptom. The fix asks the agent once and caches the answer.
 *
 *   node test/model-efforts.mjs
 */

import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cv-code-efforts-'))
process.env.CV_CODE_NO_WARM = '1'
const starts = join(process.env.DSH_HOME, 'starts.log')
process.env.FAKE_ACP_STARTS = starts

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, 'fixtures', 'fake-acp.mjs')

const { normalizeChannels } = await import('../lib/channels.js')
const { BridgeAdapter } = await import('../lib/adapter.js')

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}

const startsSoFar = () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean).length : 0)

const live = normalizeChannels({
  channels: [
    {
      id: 'fake',
      label: 'Fake',
      command: process.execPath,
      args: [fixture],
      // No `models`: this is the fresh-install shape.
    },
  ],
})
const adapter = new BridgeAdapter({ get: () => undefined }, live)

console.log('\n[1] an undiscovered channel still reports thinking levels')
const first = await adapter.resolveModel('bridge-fake', 'model-a')
const ids = (first.reasoning?.efforts ?? []).map((effort) => effort.id).join(',')
check('efforts reach the picker', ids === 'low,medium,high', ids)
check('name kept', first.name === 'model-a', first.name)
check('context window falls back', first.context.contextWindow === 200_000, String(first.context.contextWindow))

console.log('\n[2] the catalogue is read once, not once per model')
await adapter.resolveModel('bridge-fake', 'model-b')
await adapter.listModels('bridge-fake')
check('one process start', startsSoFar() === 1, String(startsSoFar()))

console.log('\n[3] a stored catalogue wins and costs nothing')
{
  const stored = normalizeChannels({
    channels: [
      {
        id: 'fake2',
        label: 'Fake 2',
        command: process.execPath,
        args: [fixture],
        models: [
          { id: 'model-a', name: 'Model A', efforts: [{ id: 'max', name: 'Max' }] },
          { id: 'model-b', name: 'Model B' },
        ],
      },
    ],
  })
  const before = startsSoFar()
  const resolved = await new BridgeAdapter({ get: () => undefined }, stored).resolveModel('bridge-fake2', 'model-a')
  check('stored efforts used', resolved.reasoning?.efforts?.[0]?.id === 'max', JSON.stringify(resolved.reasoning))
  check('no extra process', startsSoFar() === before, String(startsSoFar() - before))
  const plain = await new BridgeAdapter({ get: () => undefined }, stored).resolveModel('bridge-fake2', 'model-b')
  check('model without levels stays level-less', plain.reasoning === undefined, JSON.stringify(plain.reasoning))
  check('still no extra process', startsSoFar() === before, String(startsSoFar() - before))
}

console.log('\n[4] a missing CLI is remembered, not retried per model')
{
  const dead = normalizeChannels({
    channels: [
      {
        id: 'dead',
        label: 'Dead',
        command: join(process.env.DSH_HOME, 'not-a-real-binary.exe'),
        args: [],
      },
    ],
  })
  const offline = new BridgeAdapter({ get: () => undefined }, dead)
  const resolved = await offline.resolveModel('bridge-dead', 'model-a')
  check('no efforts without an agent', resolved.reasoning === undefined)
  check('models list is empty', (await offline.listModels('bridge-dead')).length === 0)
}

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`)
process.exit(failures === 0 ? 0 : 1)
