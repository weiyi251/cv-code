/**
 * The chat groups a tool card by a canonical name: only `bash` reads as
 * "正在运行命令". Agents report their own casing (CodeBuddy says "Bash",
 * "Read", "PowerShell"), which used to miss every match and bury shell
 * commands under the generic "正在调用工具" bucket.
 *
 *   node test/tool-name.mjs
 */

import assert from 'node:assert/strict'
import { agentToolName } from '../lib/acp.js'

let checks = 0
const check = (name, actual, expected) => {
  checks += 1
  try {
    assert.equal(actual, expected)
  } catch {
    console.log(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`)
    process.exitCode = 1
  }
}

check('Bash -> bash（命令）', agentToolName('Bash'), 'bash')
check('PowerShell -> pwsh（命令）', agentToolName('PowerShell'), 'pwsh')
check('shell -> bash（命令别名）', agentToolName('shell'), 'bash')
check('Read -> read', agentToolName('Read'), 'read')
check('ViewImage -> read_image', agentToolName('ViewImage'), 'read_image')
check('Glob -> glob', agentToolName('Glob'), 'glob')
check('Edit -> edit', agentToolName('Edit'), 'edit')
check('小写保持', agentToolName('bash'), 'bash')
check('已知规范名保持', agentToolName('apply_patch'), 'apply_patch')
check('未知工具原样保留', agentToolName('dsh_purge_status'), 'dsh_purge_status')
check('空标题给 tool', agentToolName(''), 'tool')
check('非字符串给 tool', agentToolName(undefined), 'tool')

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
