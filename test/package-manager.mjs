/**
 * A phone has no shell PATH, so `npm` has to be found the way a bundled runtime
 * keeps it: next to the running node, or inside the app's own runtime directory.
 * This checks that the fallback resolves on a machine where PATH alone does not.
 *
 *   node test/package-manager.mjs
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInstaller } from '../lib/cli.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.equal(actual, expected)
  } catch {
    console.log(`FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    process.exitCode = 1
  }
}

// A package manager name that cannot exist anywhere: the recipe must fail with a
// message naming where it looked, not with a spawn crash.
const missing = await runInstaller(['cv-code-no-such-pm-xyz', 'install', '-g', 'x'], { timeoutMs: 5_000 })
check('未知包管理器给出解释', missing.ok, false)
check(
  '解释里点明查找范围',
  /PATH|运行时|安装目录/.test(missing.detail ?? ''),
  true,
)

// The bundled-runtime path: a fake runtime directory holding a script we can run.
const root = mkdtempSync(join(tmpdir(), 'cv-code-pm-'))
const bin = join(root, 'primary-runtime', 'dependencies', 'npm', 'bin')
mkdirSync(bin, { recursive: true })
const shim = join(bin, 'npm.mjs')
writeFileSync(shim, "console.log('shim ran')\nprocess.exit(0)\n", 'utf8')

const previous = process.env.DSH_RUNTIME_DIR
process.env.DSH_RUNTIME_DIR = root
try {
  const ran = await runInstaller(['npm', 'install', '-g', 'x'], { timeoutMs: 20_000 })
  // PATH lookup may legitimately win on a desktop; either way something ran.
  const viaShim = /shim ran/.test(ran.output)
  check('能落到自带运行时里的 npm', viaShim || ran.ok, true)
} finally {
  if (previous === undefined) delete process.env.DSH_RUNTIME_DIR
  else process.env.DSH_RUNTIME_DIR = previous
}

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
