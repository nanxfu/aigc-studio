/**
 * 原子写文件：先写同目录临时文件，再 rename 覆盖目标。
 *
 * 背景（真实竞态）：`test/.build/web.test.js` 是多个测试进程共享的构建产物。
 * 之前用 `writeFile(target)` 直接覆盖，若进程 A 正在截断写入、进程 B 恰好读到，
 * 就会读到半截内容并报「web.test.js 没有注册 factory」。这在并行跑测试或
 * 编辑器/另一个 agent 同时触发生成时随机出现，是典型的 flaky 红灯。
 *
 * rename 在同一文件系统上是原子的：读者要么看到旧文件，要么看到完整的新文件。
 * 临时名带 pid + 随机后缀，避免多个写者互相覆盖临时文件。
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * @param {string} target
 * @param {string} data
 * @param {{ tolerateConcurrent?: boolean }} [options]
 *   tolerateConcurrent：目标已由另一个写者（另一个进程 / 另一个并发构建）写好且内容一致时，
 *   把 rename 失败视为成功。Windows 上 rename 不能覆盖「正被读取」的文件，会抛 EPERM；
 *   而并行测试里每个进程都会尝试写同一个共享产物，这种失败不代表内容有问题。
 */
export async function writeFileAtomic(target, data, options = {}) {
  await mkdir(dirname(target), { recursive: true })
  const temp = join(dirname(target), `.${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temp, data, 'utf8')
    // Windows 上 rename 不是"原子覆盖"：目标被另一个进程短暂打开时会 EPERM。
    // 这是并发写者的正常竞争，不是内容错误，短暂退避后重试即可；Linux 一次就成。
    for (let attempt = 1; ; attempt += 1) {
      try {
        await rename(temp, target)
        break
      } catch (error) {
        const retriable = ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)
        if (!retriable || attempt >= 6) throw error
        await delay(20 * attempt)
      }
    }
  } catch (error) {
    if (options.tolerateConcurrent) {
      // 另一个写者已经完成了同样的写入：内容一致即可接受。
      const current = await readFile(target, 'utf8').catch(() => null)
      if (current === data) {
        await rm(temp, { force: true }).catch(() => {})
        return
      }
    }
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}
