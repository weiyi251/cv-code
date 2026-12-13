import { spawn } from 'node:child_process'

function probe(command) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawn(command, ['--version'], { stdio: 'ignore', shell: false })
    } catch (error) {
      done(`throw: ${error.message}`)
      return
    }
    child.on('error', (error) => done(`error: ${error.code ?? ''} ${error.message}`))
    child.on('exit', (code) => done(`exit ${code}`))
    setTimeout(() => {
      child.kill('SIGKILL')
      done('timeout (treated as installed)')
    }, 5000).unref?.()
  })
}

for (const name of ['pnpm', 'pnpm.cmd', 'node', 'node.exe']) {
  console.log(`${name.padEnd(10)} -> ${await probe(name)}`)
}
console.log('PATH has D:\\APP\\node:', (process.env.PATH ?? '').split(';').includes('D:\\APP\\node'))
