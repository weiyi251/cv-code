/**
 * The reasoning reflow only ever adds a newline: no word is rewritten, code stays
 * code, and punctuation that belongs to the sentence does not start a new line.
 *
 *   node test/reasoning.mjs
 */

import assert from 'node:assert/strict'
import { reasonBreak } from '../lib/acp.js'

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

check('中文句号后断行', reasonBreak('先看报错。', '接着查依赖'), '\n接着查依赖')
check('英文句号后断行', reasonBreak('Check the log.', ' Then trace'), '\nThen trace')
check('问号后断行', reasonBreak('端口占用？', '换一个端口'), '\n换一个端口')
check('逗号不断行', reasonBreak('先看报错，', '再看依赖'), '再看依赖')
check('句末标点跟随不断行', reasonBreak('先看报错。', '。然后呢'), '。然后呢')
check('已换行不重复', reasonBreak('先看报错。\n', '接着查依赖'), '接着查依赖')
check('空白块不处理', reasonBreak('先看报错。', '   '), '   ')
check('首块不处理', reasonBreak('', '开头'), '开头')
check('代码围栏内不动', reasonBreak('示例：\n```\nconst a = 1.', 'const b = 2\n```'), 'const b = 2\n```')
check('围栏结束后恢复', reasonBreak('```\ncode.\n```\n说完了。', '下一句'), '\n下一句')
check('中文省略号结尾不断行', reasonBreak('就这些…', '继续'), '继续')

console.log(process.exitCode === 1 ? `${checks} checks, failures above` : 'all checks passed')
