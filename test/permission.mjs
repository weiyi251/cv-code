/**
 * An approval outcome must become the option the agent actually offered, and a
 * read-only channel must keep refusing before anything is asked.
 *
 *   node test/permission.mjs
 */

import assert from 'node:assert/strict'
import { permissionFromOutcome, permissionResult } from '../lib/acp.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch {
    console.log(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`)
    process.exitCode = 1
  }
}

const options = [
  { optionId: 'allow-once', kind: 'allow_once' },
  { optionId: 'allow-always', kind: 'allow_always' },
  { optionId: 'reject-once', kind: 'reject_once' },
]

check('批准选 allow_once', permissionFromOutcome(options, 'allowed-once'), {
  outcome: { outcome: 'selected', optionId: 'allow-once' },
})
check('拒绝选 reject_once', permissionFromOutcome(options, 'rejected'), {
  outcome: { outcome: 'selected', optionId: 'reject-once' },
})
check('取消不选任何项', permissionFromOutcome(options, 'cancelled'), { outcome: { outcome: 'cancelled' } })
check('没有 allow_once 时退到 allow_always', permissionFromOutcome([{ optionId: 'aa', kind: 'allow_always' }], 'allowed-once'), {
  outcome: { outcome: 'selected', optionId: 'aa' },
})
check('没有拒绝项时以取消收场', permissionFromOutcome([{ optionId: 'aa', kind: 'allow_always' }], 'rejected'), {
  outcome: { outcome: 'cancelled' },
})

check('只读通道直接拒写', permissionResult(options, 'edit', 'read-only'), {
  outcome: { outcome: 'selected', optionId: 'reject-once' },
})
check('只读通道允许读', permissionResult(options, 'read', 'read-only'), {
  outcome: { outcome: 'selected', optionId: 'allow-always' },
})
check('只读通道拒删', permissionResult(options, 'delete', 'read-only'), {
  outcome: { outcome: 'selected', optionId: 'reject-once' },
})
check('只读通道拒绝执行命令', permissionResult(options, 'execute', 'read-only'), {
  outcome: { outcome: 'selected', optionId: 'reject-once' },
})
check('只读通道允许搜索', permissionResult(options, 'search', 'read-only'), {
  outcome: { outcome: 'selected', optionId: 'allow-always' },
})
check('没有可选项时不静默放行', permissionResult([], 'edit', 'read-only'), {
  outcome: { outcome: 'cancelled' },
})
check('只给了 allow 的请求在只读下以取消收场', permissionResult([{ optionId: 'aa', kind: 'allow_always' }], 'execute', 'read-only'), {
  outcome: { outcome: 'cancelled' },
})
check('未知 kind 按默认放行', permissionResult(options, 'other'), {
  outcome: { outcome: 'selected', optionId: 'allow-always' },
})

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
