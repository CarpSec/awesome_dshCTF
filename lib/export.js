import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function inlineMarkdown(raw) {
  const parts = String(raw).split(/(`+[^`]*`+)/g)
  return parts.map((part) => {
    if (/^`+[^`]*`+$/.test(part)) {
      const ticks = part.match(/^`+/)?.[0].length ?? 1
      return `<code>${escapeHtml(part.slice(ticks, -ticks))}</code>`
    }
    let text = escapeHtml(part)
    const tokens = []
    text = text.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, (_m, alt, url) => {
      const index = tokens.push(`<img alt="${alt}" src="${url.trim()}" />`) - 1
      return `\u0000${index}\u0000`
    })
    text = text.replace(/\[([^\]]+)\]\(([^)\n]+)\)/g, (_m, label, url) => {
      const index = tokens.push(`<a href="${url.trim()}">${label}</a>`) - 1
      return `\u0000${index}\u0000`
    })
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    // 链接/图片在强调处理之后再还原，避免 URL 里的 __ 或 * 被替换成标签。
    text = text.replace(/\u0000(\d+)\u0000/g, (_m, index) => tokens[Number(index)] ?? '')
    return text.replace(/\n/g, '<br>')
  }).join('')
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
}

function looksLikeTable(lines, index) {
  if (index + 1 >= lines.length) return false
  const header = lines[index]
  const divider = lines[index + 1]
  return /\|/.test(header) && /^\s*\|?\s*:?-{3,}/.test(divider) && divider.includes('|')
}

/** Small, dependency-free Markdown renderer for the generated report. Raw HTML is escaped. */
export function markdownToHtml(markdown) {
  const lines = String(markdown).replace(/\r\n/g, '\n').split('\n')
  const out = []
  let i = 0
  let paragraph = []
  let list = null
  let blockquote = []

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    out.push(`<p>${inlineMarkdown(paragraph.join('\n'))}</p>`)
    paragraph = []
  }
  const flushList = () => {
    if (!list) return
    out.push(`<${list.tag}>${list.items.map(item => `<li>${inlineMarkdown(item)}</li>`).join('')}</${list.tag}>`)
    list = null
  }
  const flushQuote = () => {
    if (blockquote.length === 0) return
    out.push(`<blockquote>${blockquote.map(line => `<p>${inlineMarkdown(line)}</p>`).join('')}</blockquote>`)
    blockquote = []
  }
  const flushAll = () => {
    flushParagraph()
    flushList()
    flushQuote()
  }

  while (i < lines.length) {
    const line = lines[i]
    const fence = line.match(/^```\s*([^\s`]*)?.*$/)
    if (fence) {
      flushAll()
      const code = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i])) {
        code.push(lines[i])
        i += 1
      }
      i += 1
      const language = fence[1] ? ` class="language-${escapeHtml(fence[1])}"` : ''
      out.push(`<pre><code${language}>${escapeHtml(code.join('\n'))}</code></pre>`)
      continue
    }
    if (/^\s*<!--/.test(line)) {
      flushAll()
      i += 1
      continue
    }
    if (/^\s*$/.test(line)) {
      flushAll()
      i += 1
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      flushAll()
      const level = heading[1].length
      out.push(`<h${level}>${inlineMarkdown(heading[2].replace(/\s+#+\s*$/, ''))}</h${level}>`)
      i += 1
      continue
    }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushAll()
      out.push('<hr>')
      i += 1
      continue
    }
    if (looksLikeTable(lines, i)) {
      flushAll()
      const header = splitTableRow(lines[i])
      const aligns = splitTableRow(lines[i + 1]).map(cell => {
        if (/^:.*:$/.test(cell)) return 'center'
        if (/:$/.test(cell)) return 'right'
        return 'left'
      })
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(splitTableRow(lines[i]))
        i += 1
      }
      const head = header.map((cell, n) => `<th style="text-align:${aligns[n] ?? 'left'}">${inlineMarkdown(cell)}</th>`).join('')
      const body = rows.map(row => `<tr>${header.map((_h, n) => `<td style="text-align:${aligns[n] ?? 'left'}">${inlineMarkdown(row[n] ?? '')}</td>`).join('')}</tr>`).join('')
      out.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`)
      continue
    }
    if (/^\s*>/.test(line)) {
      flushParagraph()
      flushList()
      blockquote.push(line.replace(/^\s*>\s?/, ''))
      i += 1
      continue
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/)
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (bullet || ordered) {
      flushParagraph()
      flushQuote()
      const tag = bullet ? 'ul' : 'ol'
      if (!list || list.tag !== tag) {
        flushList()
        list = { tag, items: [] }
      }
      list.items.push((bullet || ordered)[1])
      i += 1
      continue
    }
    const imageOnly = line.trim().match(/^!\[([^\]]*)\]\(([^)\n]+)\)$/)
    if (imageOnly) {
      flushAll()
      out.push(`<figure><img alt="${escapeHtml(imageOnly[1])}" src="${escapeHtml(imageOnly[2].trim())}" /><figcaption>${escapeHtml(imageOnly[1])}</figcaption></figure>`)
      i += 1
      continue
    }
    flushList()
    flushQuote()
    paragraph.push(line)
    i += 1
  }
  flushAll()
  return out.join('\n')
}

const REPORT_CSS = `
@page { size: A4; margin: 18mm 17mm 20mm; }
* { box-sizing: border-box; }
html { color: #1c2430; background: #fff; }
body { margin: 0; font-family: "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; font-size: 10.5pt; line-height: 1.7; overflow-wrap: anywhere; }
h1 { font-size: 22pt; margin: 0 0 15pt; padding-bottom: 8pt; border-bottom: 1.5pt solid #1c2430; break-before: page; }
h1:first-child { break-before: auto; }
h2 { font-size: 16pt; margin: 20pt 0 8pt; padding-bottom: 4pt; border-bottom: .6pt solid #b7c0cc; break-after: avoid; }
h3 { font-size: 12.5pt; margin: 14pt 0 6pt; break-after: avoid; }
h4, h5, h6 { font-size: 11pt; margin: 11pt 0 5pt; break-after: avoid; }
p { margin: 0 0 7pt; }
a { color: #185c9e; text-decoration: none; }
code { font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace; font-size: .9em; background: #eff2f6; padding: .08em .28em; border-radius: 3px; }
pre { background: #f3f5f8; border: .5pt solid #d8dee7; border-radius: 5px; padding: 9pt 10pt; margin: 8pt 0 11pt; white-space: pre-wrap; overflow-wrap: anywhere; break-inside: avoid; }
pre code { background: transparent; padding: 0; font-size: 8.6pt; line-height: 1.5; }
blockquote { margin: 8pt 0; padding: 5pt 10pt; border-left: 3pt solid #9aa6b4; color: #48515d; background: #f7f8fa; }
blockquote p { margin: 0; }
ul, ol { margin: 4pt 0 9pt; padding-left: 21pt; }
li { margin: 2pt 0; }
table { width: 100%; border-collapse: collapse; margin: 8pt 0 11pt; font-size: 9.2pt; break-inside: auto; }
th, td { border: .5pt solid #bdc6d1; padding: 4pt 6pt; vertical-align: top; }
th { background: #edf1f5; font-weight: 600; }
tr { break-inside: avoid; }
hr { border: 0; border-top: .6pt solid #c5ccd6; margin: 14pt 0; }
figure { margin: 10pt 0; text-align: center; break-inside: avoid; }
img { max-width: 100%; max-height: 215mm; object-fit: contain; }
figcaption { font-size: 8.5pt; color: #657080; margin-top: 4pt; }
.doc-title { font-size: 9pt; color: #697586; letter-spacing: .08em; margin-bottom: 16pt; }
`.trim()

export function buildReportHtml(markdown, { title = 'CTF 题解', baseHref } = {}) {
  const body = markdownToHtml(markdown)
  const base = baseHref ? `<base href="${escapeHtml(baseHref)}">` : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${base}
<title>${escapeHtml(title)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="doc-title">${escapeHtml(title)}</div>
${body}
</body>
</html>
`
}

function findChrome() {
  const candidates = [
    process.env.DSH_CTF_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

function findPython() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const candidates = [process.env.DSH_CTF_PYTHON]
  try {
    const runtimes = path.join(home, 'dsh-runtimes')
    if (fs.existsSync(runtimes)) {
      for (const entry of fs.readdirSync(runtimes)) {
        candidates.push(path.join(runtimes, entry, 'dependencies/python/bin/python3'))
        candidates.push(path.join(runtimes, entry, 'dependencies/python/bin/python3.exe'))
      }
    }
  } catch {
    // best effort
  }
  candidates.push('/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3', 'python3', 'python')
  for (const candidate of candidates.filter(Boolean)) {
    if (candidate === 'python3' || candidate === 'python' || fs.existsSync(candidate)) return candidate
  }
  return 'python3'
}

export async function exportDocx(markdownPath, outputPath, templatePath, title = 'CTF 题解') {
  const python = findPython()
  const script = path.join(HERE, '..', 'scripts', 'export_docx.py')
  const args = [script, markdownPath, outputPath, templatePath || '', title]
  const { stdout, stderr } = await execFileAsync(python, args, {
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
    throw new Error(`Word 导出失败：${stdout || stderr || '没有生成有效文件'}`)
  }
  return { path: outputPath, stdout, stderr }
}

export async function exportPdf(markdown, outputPath, { title = 'CTF 题解', baseHref, tmpDir }) {
  const chrome = findChrome()
  if (!chrome) throw new Error('未找到可用于导出 PDF 的 Chrome/Chromium 可执行文件')
  fs.mkdirSync(tmpDir, { recursive: true })
  const htmlPath = path.join(tmpDir, 'report-export.html')
  fs.writeFileSync(htmlPath, buildReportHtml(markdown, { title, baseHref }), 'utf8')
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctf-chrome-'))
  try {
    const { stdout, stderr } = await execFileAsync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--allow-file-access-from-files',
      '--no-pdf-header-footer',
      `--user-data-dir=${profileDir}`,
      `--print-to-pdf=${outputPath}`,
      pathToFileURL(htmlPath).href,
    ], {
      timeout: 120_000,
      maxBuffer: 12 * 1024 * 1024,
    })
    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
      throw new Error(`PDF 导出失败：${stderr || stdout || '没有生成有效文件'}`)
    }
    return { path: outputPath, stdout, stderr, htmlPath }
  } finally {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
}
