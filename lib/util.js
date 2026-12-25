import fs from 'node:fs'
import path from 'node:path'

export const META_START = '<!-- dsh-ctf:meta:start -->'
export const META_END = '<!-- dsh-ctf:meta:end -->'

export function nowIso() {
  return new Date().toISOString()
}

export function randomId(prefix = '') {
  return `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
}

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** Windows 认为保留名是“点之前的名字”，例如 CON.txt 同样非法。 */
function isReservedWindowsName(name) {
  return RESERVED_WINDOWS_NAMES.test(String(name).split('.')[0])
}

/** A single path segment that is safe on macOS, Windows, and Linux. */
export function safeSegment(value, fallback = '未命名') {
  let name = String(value ?? '').normalize('NFC').trim()
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
  name = name.replace(/[. ]+$/g, '')
  name = name.replace(/\s+/g, ' ').trim()
  if (name === '' || name === '.' || name === '..') name = fallback
  if (isReservedWindowsName(name)) name = `_${name}`
  if (name.length > 100) name = name.slice(0, 100)
  return name || fallback
}

export function safeFileName(value, fallback = '附件.bin') {
  const base = path.basename(String(value ?? '').replaceAll('\\', '/'))
  let name = base.normalize('NFC').trim()
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
  name = name.replace(/[. ]+$/g, '')
  if (name === '' || name === '.' || name === '..') name = fallback
  if (isReservedWindowsName(name)) name = `_${name}`
  if (name.length > 160) {
    const ext = path.extname(name).slice(0, 20)
    name = `${name.slice(0, Math.max(1, 160 - ext.length))}${ext}`
  }
  return name || fallback
}

export function uniqueEntryName(parent, requested, options = {}) {
  const safe = options.file ? safeFileName(requested) : safeSegment(requested)
  const ext = options.file ? path.extname(safe) : ''
  const stem = ext ? safe.slice(0, -ext.length) : safe
  let candidate = safe
  let n = 2
  while (fs.existsSync(path.join(parent, candidate))) {
    candidate = `${stem} (${n})${ext}`
    n += 1
  }
  return candidate
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function writeTextAtomic(file, content, mode) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  if (mode !== undefined) fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, file)
  if (mode !== undefined) fs.chmodSync(file, mode)
}

export function writeJsonAtomic(file, value, mode) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode)
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function readJsonOrUndefined(file) {
  try {
    return readJson(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

export function decodeBase64Payload(value) {
  if (typeof value !== 'string') throw new Error('附件内容不是 base64 字符串')
  const text = value.replace(/^data:[^,]*;base64,/, '')
  return Buffer.from(text, 'base64')
}

export function buildMetaBlock({ needsRemote, hasAttachments, solved }) {
  const lines = [META_START, solved ? '本题已解出' : '本题未解出']
  if (needsRemote === true) lines.push('本题需要远程环境')
  else if (needsRemote === null) lines.push('本题是否需要远程环境未确认')
  if (!hasAttachments) lines.push('本题没有附件')
  lines.push(META_END)
  return lines.join('\n')
}

export function composeDescription(description, flags) {
  const body = String(description ?? '').replace(/\r\n/g, '\n').trimEnd()
  return `${body}${body ? '\n\n' : ''}${buildMetaBlock(flags)}\n`
}

export function replaceMetaBlock(text, flags) {
  const block = buildMetaBlock(flags)
  // 用最后一次出现的位置：如果原始题干里恰好有同名字符串，插件追加的状态块在末尾。
  const a = text.lastIndexOf(META_START)
  const b = text.lastIndexOf(META_END)
  if (a !== -1 && b !== -1 && b > a) {
    return `${text.slice(0, a)}${block}${text.slice(b + META_END.length)}`
  }
  return `${text.trimEnd()}${text.trimEnd() ? '\n\n' : ''}${block}\n`
}

export function short(text, max = 300) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

export function existsFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

export function listFiles(dir, limit = 200) {
  const out = []
  if (!fs.existsSync(dir)) return out
  const walk = (current, depth) => {
    if (out.length >= limit || depth > 3) return
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else out.push(path.relative(dir, full))
      if (out.length >= limit) return
    }
  }
  walk(dir, 0)
  return out
}

export function fileSize(dir) {
  let total = 0
  if (!fs.existsSync(dir)) return 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += fileSize(full)
    else total += fs.statSync(full).size
  }
  return total
}

export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
