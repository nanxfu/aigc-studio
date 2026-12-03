#!/usr/bin/env node
/** 原生桥「在文件管理器中显示」路径校验（不加载 Electron）。 */

import assert from 'node:assert/strict'

import { isSafeLocalAbsolutePath } from '../electron/path-safety.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

await check('Windows：允许本机盘符绝对路径', () => {
  assert.equal(isSafeLocalAbsolutePath('C:\\Users\\Alice\\outputs\\01.png', 'win32'), true)
  assert.equal(isSafeLocalAbsolutePath('D:/data/aigc/01.png', 'win32'), true)
  assert.equal(isSafeLocalAbsolutePath('C:\\', 'win32'), true)
})

await check('Windows：拒绝 UNC、设备命名空间与相对路径', () => {
  assert.equal(isSafeLocalAbsolutePath('\\\\server\\share\\01.png', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath('//server/share/01.png', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath('\\\\?\\UNC\\server\\share\\01.png', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath('C:relative\\01.png', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath('..\\outputs\\01.png', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath('outputs\\01.png', 'win32'), false)
})

await check('POSIX：允许绝对路径，拒绝相对路径与远程路径', () => {
  assert.equal(isSafeLocalAbsolutePath('/home/alice/aigc/01.png', 'linux'), true)
  assert.equal(isSafeLocalAbsolutePath('/Volumes/Data/aigc/01.png', 'darwin'), true)
  assert.equal(isSafeLocalAbsolutePath('outputs/01.png', 'linux'), false)
  assert.equal(isSafeLocalAbsolutePath('//server/share/01.png', 'linux'), false)
  assert.equal(isSafeLocalAbsolutePath('C:\\Users\\Alice\\01.png', 'linux'), false)
})

await check('通用：拒绝空值、控制字符与超长路径', () => {
  assert.equal(isSafeLocalAbsolutePath('', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath(null, 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath('C:\\Users\\A\u0000\\01.png', 'win32'), false)
  assert.equal(isSafeLocalAbsolutePath(`C:\\${'a'.repeat(4096)}`, 'win32'), false)
})

summary()
