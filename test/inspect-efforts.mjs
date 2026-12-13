/**
 * Which agents report reasoning effort levels, and through which field.
 *
 * "Only CodeBuddy has thinking levels" is either "the others never offered them"
 * or "we failed to read where they offered them" — the stored catalogue answers
 * which.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const file = join(homedir(), '.dsh', 'cv-code', 'channels.json')
const store = JSON.parse(readFileSync(file, 'utf8'))

for (const channel of store.channels ?? []) {
  const models = channel.models ?? []
  const withEfforts = models.filter((model) => (model.efforts ?? []).length > 0)
  console.log(`\n=== ${channel.id} (${models.length} models)`)
  console.log(`  with efforts: ${withEfforts.length}`)
  for (const model of withEfforts.slice(0, 3)) {
    console.log(`    ${model.id}: ${(model.efforts ?? []).map((effort) => effort.id).join(', ')}`)
  }
  const options = channel.configOptions ?? []
  console.log(`  configOptions: ${options.map((option) => `${option.id}[${(option.options ?? []).length}]`).join(', ') || '(none)'}`)
  const effortOption = options.find((option) => /effort|thought|reason/i.test(option.id))
  if (effortOption !== undefined) {
    console.log(`  effort option: ${effortOption.id} current=${effortOption.currentValue} values=${(effortOption.options ?? []).map((entry) => entry.id).join('/')}`)
  }
  const sample = models[0]
  if (sample !== undefined) {
    console.log(`  sample model shape: ${JSON.stringify(sample).slice(0, 220)}`)
  }
}
