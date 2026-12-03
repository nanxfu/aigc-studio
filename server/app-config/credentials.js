/**
 * 全局凭据的加密原语。
 *
 * 文件读写（原子替换、0600 权限、遗留临时文件清理）仍由 facade 统一编排；
 * 本模块只负责主密钥解析与 AES-256-GCM 往返，便于离线测试。
 *
 * @module server/app-config/credentials
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

import { APP_CONFIG_SCHEMA } from './state.js'

/** 解析主进程提供的 32 字节 AES-256-GCM 密钥（64 位 hex）；无效则返回 null（退回 0600 文件）。 */
export function parseCredentialKey(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) return null
  return Buffer.from(trimmed, 'hex')
}

export function encryptSecret(plaintext, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    schema: APP_CONFIG_SCHEMA,
    enc: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  }
}

export function decryptSecret(record, key) {
  const iv = Buffer.from(String(record.iv ?? ''), 'base64')
  const tag = Buffer.from(String(record.tag ?? ''), 'base64')
  const data = Buffer.from(String(record.data ?? ''), 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

