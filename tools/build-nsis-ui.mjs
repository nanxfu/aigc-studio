#!/usr/bin/env node
/**
 * 编译 build/nsis-ui/ 为 x86-unicode NSIS 插件 DLL（.tmp/nsis-ui/AigcSetupUI.dll）。
 *
 * 自动选择编译器：
 *   1. 优先 MSVC cl.exe（GitHub Actions windows-latest 自带，或本地已安装 VS Build Tools）；
 *   2. 退回 MinGW-w64 i686-w64-mingw32-g++（免管理员便携版 llvm-mingw，支持 AIGC_MINGW_BIN 或 D:\Tools\llvm-mingw\bin）。
 *
 * 用法：
 *   node tools/build-nsis-ui.mjs
 *   node tools/build-nsis-ui.mjs --check   # 仅校验产物是否存在且为 32 位 PE DLL
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC_DIR = join(ROOT, 'build', 'nsis-ui')
const OUT_DIR = join(ROOT, '.tmp', 'nsis-ui')
const OUT_DLL = join(OUT_DIR, 'AigcSetupUI.dll')

const REQUIRED_EXPORTS = [
  'ShowInstall',
  'AttachProgress',
  'SetProgress',
  'ShowDone',
  'ShowUninstall',
  'ShowUninstallDone',
  'Close',
]

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts })
  return res
}

function findMinGwCompiler() {
  const candidates = []
  if (process.env.AIGC_MINGW_BIN) {
    candidates.push(join(process.env.AIGC_MINGW_BIN, 'i686-w64-mingw32-g++.exe'))
    candidates.push(join(process.env.AIGC_MINGW_BIN, 'i686-w64-mingw32-g++'))
  }
  candidates.push('i686-w64-mingw32-g++.exe')
  candidates.push('D:\\Tools\\llvm-mingw\\bin\\i686-w64-mingw32-g++.exe')
  candidates.push('C:\\Tools\\llvm-mingw\\bin\\i686-w64-mingw32-g++.exe')

  for (const bin of candidates) {
    if (bin.includes('\\') || bin.includes('/')) {
      if (existsSync(bin)) return bin
      continue
    }
    const probe = run('where.exe', [bin])
    if (probe.status === 0 && probe.stdout.trim()) {
      return probe.stdout.trim().split(/\r?\n/)[0].trim()
    }
  }
  return null
}

function hasMsvcCl() {
  const probe = run('where.exe', ['cl.exe'])
  return probe.status === 0 && probe.stdout.trim().length > 0
}

async function verifyPe32Dll(dllPath) {
  const info = await stat(dllPath)
  if (!info.isFile() || info.size < 8192) {
    throw new Error(`插件产物异常：${dllPath}（${info.size} bytes）`)
  }
  const buf = await readFile(dllPath)
  if (buf[0] !== 0x4d || buf[1] !== 0x5a) throw new Error('不是合法 PE 文件（缺 MZ 头）')
  const peOff = buf.readUInt32LE(0x3c)
  if (buf.toString('ascii', peOff, peOff + 4) !== 'PE\0\0') throw new Error('不是合法 PE 文件（缺 PE 签名）')
  const machine = buf.readUInt16LE(peOff + 4)
  if (machine !== 0x014c) {
    throw new Error(`架构错误：machine=0x${machine.toString(16)}，NSIS x86-unicode 需要 0x014c (i386)`)
  }
  const rawAscii = buf.toString('latin1')
  const missing = REQUIRED_EXPORTS.filter((name) => !rawAscii.includes(name))
  if (missing.length > 0) {
    throw new Error(`缺少导出函数：${missing.join(', ')}`)
  }
  return info.size
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('SKIP: build-nsis-ui 仅在 Windows 上执行')
    return
  }
  if (process.argv.includes('--check')) {
    if (!existsSync(OUT_DLL)) {
      throw new Error(`未找到 ${OUT_DLL}，请先运行 npm run nsis-ui:build`)
    }
    const size = await verifyPe32Dll(OUT_DLL)
    console.log(`OK: ${OUT_DLL} (${(size / 1024).toFixed(1)} KB, i386 PE DLL)`)
    return
  }

  await mkdir(OUT_DIR, { recursive: true })
  const srcCpp = join(SRC_DIR, 'plugin.cpp')
  const defFile = join(SRC_DIR, 'AigcSetupUI.def')

  const preferMinGw = process.argv.includes('--mingw')
  const mingw = findMinGwCompiler()
  const useMsvc = !preferMinGw && hasMsvcCl()

  if (useMsvc) {
    console.log('Using MSVC cl.exe (x86-unicode)...')
    const objFile = join(OUT_DIR, 'plugin.obj')
    const res = run('cl.exe', [
      '/nologo',
      '/O2',
      '/MT',
      '/EHsc',
      '/utf-8',
      '/std:c++17',
      '/DUNICODE',
      '/D_UNICODE',
      `/Fo${objFile}`,
      '/LD',
      srcCpp,
      `/Fe${OUT_DLL}`,
      '/link',
      `/DEF:${defFile}`,
      '/SUBSYSTEM:WINDOWS',
      '/MACHINE:X86',
      'user32.lib',
      'gdi32.lib',
      'gdiplus.lib',
      'dwmapi.lib',
      'ole32.lib',
      'uuid.lib',
      'shell32.lib',
      'comctl32.lib',
    ], { cwd: OUT_DIR })
    if (res.status !== 0) {
      console.error(res.stdout || '')
      console.error(res.stderr || '')
      throw new Error(`MSVC 编译失败（exit ${res.status}）`)
    }
  } else if (mingw) {
    console.log(`Using MinGW: ${mingw}`)
    const res = run(mingw, [
      '-shared',
      '-O2',
      '-std=c++17',
      '-municode',
      '-DUNICODE',
      '-D_UNICODE',
      '-static-libgcc',
      '-static-libstdc++',
      '-Wl,--enable-stdcall-fixup',
      '-Wl,--subsystem,windows',
      '-s',
      srcCpp,
      defFile,
      '-o',
      OUT_DLL,
      '-luser32',
      '-lgdi32',
      '-lgdiplus',
      '-ldwmapi',
      '-lole32',
      '-luuid',
      '-lshell32',
      '-lcomctl32',
    ], { cwd: OUT_DIR })
    if (res.status !== 0) {
      console.error(res.stdout || '')
      console.error(res.stderr || '')
      throw new Error(`MinGW 编译失败（exit ${res.status}）`)
    }
  } else {
    throw new Error('未找到可用的 32 位 C++ 编译器（需要 MSVC x86 cl.exe 或 llvm-mingw i686-w64-mingw32-g++.exe）')
  }

  const size = await verifyPe32Dll(OUT_DLL)
  console.log(`OK: built ${OUT_DLL} (${(size / 1024).toFixed(1)} KB, i386 PE DLL, ${REQUIRED_EXPORTS.length} exports verified)`)
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
