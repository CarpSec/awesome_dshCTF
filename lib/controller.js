import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  META_END,
  META_START,
  composeDescription,
  decodeBase64Payload,
  ensureDir,
  existsFile,
  listFiles,
  nowIso,
  randomId,
  readJsonOrUndefined,
  replaceMetaBlock,
  safeFileName,
  safeSegment,
  short,
  uniqueEntryName,
  writeJsonAtomic,
  writeTextAtomic,
} from './util.js'
import { exportDocx, exportPdf } from './export.js'

const PRESET_CATEGORIES = ['Web', 'Pwn', 'Re', 'Crypto', 'Misc', 'Forensics', 'Mobile', 'OSINT']
const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024
const STATE_VERSION = 1
const THEORY_CONSENSUS_AUDIT_CONFIDENCE = 0.9
const THEORY_JUDGE_CONFIRM_CONFIDENCE = 0.8
const AUTO_SUBMIT_TIMEOUT_MS = 5 * 60 * 1000
const NO_SLEEP_RULE = '执行命令要快：不要用 `sleep` 等命令等待或轮询（包括 `for … sleep …` 循环）；长任务放后台运行，需要时间就稍后再查或先结束本轮，不要干等。单条命令尽量在几十秒内返回。'
const TOOL_TEXT_OUTPUT = {
  schema: { type: 'string' },
  render(_args, value) {
    return [{ type: 'text', text: String(value ?? '') }]
  },
}

function sameDirectory(a, b) {
  if (!a || !b) return false
  try {
    return fs.realpathSync(a) === fs.realpathSync(b)
  } catch {
    return path.resolve(String(a)) === path.resolve(String(b))
  }
}

export class CtfController {
  constructor(ctx) {
    this.ctx = ctx
    this.disposed = false
    this.root = null
    this.state = null
    this.toolDisposers = new Map()
    this.judgeResearchBudget = new Map()
    this.autoSubmitTimers = new Map()
    this.autoPumpScheduled = new Set()
    this.home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    this.pointerPath = path.join(this.home, 'ctf-plugin.json')
    this.loadActive()
    this.migrateSettings()
    this.legacyJudgeRepair = Boolean(
      this.state?.theory &&
      this.state.theory.judgeMode !== 'differences' &&
      (this.state.theory.judgeBatchNo ||
        this.state.theory.judgeBatchLimit !== undefined ||
        this.state.theory.judgeNoProgress !== undefined),
    )
    this.solverRecoveryNeeded = Boolean(
      this.state?.theory &&
      this.state.theory.phase === 'needs_review' &&
      Object.keys(this.state.theory.answers ?? {}).length === 0 &&
      String(this.state.theory.error ?? '').includes('未补齐所有题目的结构化答案') &&
      Object.values(this.state.theory.roles ?? {}).some(role => role?.qids?.length),
    )
  }

  log(...args) {
    try {
      console.error('[dsh-ctf]', ...args)
    } catch {
      // ignore
    }
  }

  /** 旧根目录没有 settings 字段；补齐并保证默认值。 */
  migrateSettings() {
    if (!this.state) return
    const previous = this.state.settings ?? {}
    this.state.settings = { autoSubmitFlag: false, ...previous }
  }

  loadActive() {
    try {
      const pointer = readJsonOrUndefined(this.pointerPath)
      if (!pointer?.root) return
      const stateFile = path.join(pointer.root, '.ctf', 'state.json')
      const state = readJsonOrUndefined(stateFile)
      if (state && state.version === STATE_VERSION && sameDirectory(state.root, pointer.root)) {
        this.root = pointer.root
        this.state = state
      } else if (state) {
        this.log('ignoring state file whose recorded root does not match the active root', {
          activeRoot: pointer.root,
          stateRoot: state.root,
        })
      }
    } catch (error) {
      this.log('could not restore active root', error)
    }
  }

  savePointer() {
    if (!this.root) return
    ensureDir(this.home)
    writeJsonAtomic(this.pointerPath, { root: this.root, updatedAt: nowIso() }, 0o600)
  }

  stateFile() {
    return path.join(this.root, '.ctf', 'state.json')
  }

  saveState() {
    if (!this.root || !this.state) return
    this.state.updatedAt = nowIso()
    writeJsonAtomic(this.stateFile(), this.state, 0o600)
  }

  initialized() {
    return Boolean(this.root && this.state)
  }

  assertInitialized() {
    if (!this.state || !this.root) throw new Error('CTF 模式尚未初始化')
  }

  ctfDir() {
    return path.join(this.root, 'CTF')
  }

  theoryDir() {
    return path.join(this.root, '理论题')
  }

  reportDir() {
    return path.join(this.root, '最终题解wp')
  }

  roleFor(sessionId) {
    return this.state?.sessionRoles?.[sessionId]
  }

  assignRole(sessionId, role) {
    this.state.sessionRoles ??= {}
    this.state.sessionRoles[sessionId] = { ...role, root: this.root }
  }

  async ensureWorkspaces() {
    const existing = this.ctx.workspaceRegistry.list()
    const definitions = [
      ['theory', '理论题', this.theoryDir()],
      ['ctf', 'CTF', this.ctfDir()],
      ['report', '最终题解wp', this.reportDir()],
    ]
    const result = {}
    for (const [key, title, dir] of definitions) {
      const real = fs.realpathSync(ensureDir(dir))
      const found = existing.find(workspace => workspace.path === real)
      const workspace = found ?? await this.ctx.workspaceRegistry.create(real, title)
      result[key] = workspace.id
    }
    return result
  }

  async init(rootInput) {
    const input = String(rootInput ?? '').trim()
    if (!input) throw new Error('请填写 CTF 根目录')
    const candidate = path.resolve(input.startsWith('~') ? path.join(os.homedir(), input.slice(1)) : input)
    fs.mkdirSync(candidate, { recursive: true })
    const root = fs.realpathSync(candidate)
    if (!fs.statSync(root).isDirectory()) throw new Error('CTF 根目录必须是文件夹')
    if (this.state && this.root && this.root !== root) {
      throw new Error('已有一个活动 CTF 根目录。请重新启动插件后再初始化另一个根目录')
    }
    this.root = root
    ensureDir(this.ctfDir())
    ensureDir(this.theoryDir())
    ensureDir(this.reportDir())
    ensureDir(path.join(root, '.ctf'))
    const stateFile = path.join(root, '.ctf', 'state.json')
    let existing
    try {
      existing = readJsonOrUndefined(stateFile)
    } catch (error) {
      const stamp = nowIso().replace(/[:.]/g, '-')
      const corruptDir = ensureDir(path.join(root, '.ctf', `corrupt-${stamp}`))
      try { fs.renameSync(stateFile, path.join(corruptDir, 'state.json')) } catch { /* ignore */ }
      this.log('state file unreadable; moved to', corruptDir, error)
      existing = undefined
    }
    if (existing && (existing.version !== STATE_VERSION || !sameDirectory(existing.root, root))) {
      const stamp = nowIso().replace(/[:.]/g, '-')
      const quarantineDir = ensureDir(path.join(root, '.ctf', `stale-${stamp}`))
      try {
        fs.renameSync(stateFile, path.join(quarantineDir, 'state.json'))
        const oldSecrets = path.join(root, '.ctf', 'secrets')
        if (fs.existsSync(oldSecrets)) fs.renameSync(oldSecrets, path.join(quarantineDir, 'secrets'))
      } catch (error) {
        throw new Error(`这个目录的 .ctf 状态不可用（旧版本或属于另一个根目录），自动隔离失败：${error?.message ?? String(error)}`)
      }
      this.log('moved unusable state into', quarantineDir)
      existing = undefined
    }
    const secretsDir = ensureDir(path.join(root, '.ctf', 'secrets'))
    try { fs.chmodSync(path.join(root, '.ctf'), 0o700) } catch { /* ignore */ }
    try { fs.chmodSync(secretsDir, 0o700) } catch { /* ignore */ }
    if (existing && existing.version === STATE_VERSION) {
      this.state = existing
    } else {
      this.state = {
        version: STATE_VERSION,
        root,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        categories: [...PRESET_CATEGORIES],
        workspaceIds: {},
        challenges: {},
        sessionRoles: {},
        theory: null,
        report: null,
        ctfImport: null,
        settings: { autoSubmitFlag: false },
      }
    }
    this.state.root = root
    this.state.categories ??= [...PRESET_CATEGORIES]
    this.state.challenges ??= {}
    this.state.sessionRoles ??= {}
    this.state.settings = { autoSubmitFlag: false, ...(this.state.settings ?? {}) }
    this.state.workspaceIds = { ...(this.state.workspaceIds ?? {}), ...(await this.ensureWorkspaces()) }
    this.saveState()
    this.savePointer()
    // 重置/重新初始化根目录后，之前已存在但当时没有 state 的会话可能还没挂工具；补挂一次。
    for (const agent of this.ctx.agents?.list?.() ?? []) {
      if (!this.roleFor(agent.id)) continue
      try { this.ctx.approval.setPolicy(agent, 'never') } catch { /* ignore */ }
      try { this.attachRole(agent) } catch (error) { this.log('attachRole after init failed', error) }
    }
    this.recoverStaleAutoSubmit()
    this.recoverStaleReport()
    return this.uiState()
  }

  deactivate() {
    if (!this.state) return this.uiState()
    const running = Object.keys(this.state.sessionRoles ?? {})
      .filter(sessionId => this.agentRunning(sessionId))
    if (running.length > 0) {
      throw new Error('还有 CTF 会话正在运行。请先等待它们结束或停止，再更换根目录')
    }
    this.clearAutoSubmitTimeout()
    this.autoPumpScheduled?.clear()
    this.state = null
    this.root = null
    try { fs.rmSync(this.pointerPath, { force: true }) } catch (error) {
      this.log('could not clear active-root pointer', error)
    }
    return this.uiState()
  }

  agentRunning(sessionId) {
    if (!sessionId) return false
    try {
      return this.ctx.agents.get(sessionId)?.status === 'running'
    } catch {
      return false
    }
  }

  roleUi(sessionId, role) {
    if (!role) return null
    return {
      sessionId,
      label: role.label ?? role.kind,
      status: this.agentRunning(sessionId) ? 'running' : (role.status ?? 'idle'),
      kind: role.kind,
    }
  }

  theoryUi() {
    const theory = this.state.theory
    if (!theory) return null
    const roles = []
    for (const [key, role] of Object.entries(theory.roles ?? {})) {
      if (!role?.sessionId) continue
      roles.push({
        key,
        ...this.roleUi(role.sessionId, role),
        label: role.label ?? key,
        questionCount: role.qids?.length ?? null,
        status: this.agentRunning(role.sessionId) ? 'running' : (role.status ?? 'pending'),
      })
    }
    return {
      phase: theory.phase,
      platform: theory.platform ?? null,
      questionCount: theory.questions?.length ?? 0,
      answered: Object.values(theory.answers ?? {}).filter(group => Object.keys(group).length > 0).length,
      decisions: Object.keys(theory.decisions ?? {}).length,
      judgeActive: theory.judgeActive?.length ?? 0,
      judgeQueued: theory.judgeQueue?.length ?? 0,
      submissions: theory.submissions ?? {},
      roles,
      error: theory.error ?? null,
      questions: (theory.questions ?? []).map(question => ({
        id: question.id,
        title: question.title,
        answerFormat: question.answerFormat ?? null,
      })),
    }
  }

  reportUi() {
    const report = this.state.report
    if (!report) return null
    return {
      phase: report.phase,
      template: report.template ?? null,
      leadSessionId: report.leadSessionId ?? null,
      leadStatus: report.leadSessionId
        ? (this.agentRunning(report.leadSessionId) ? 'running' : (report.phase === 'done' ? 'done' : 'idle'))
        : null,
      challengeCount: report.challengeIds?.length ?? 0,
      writers: Object.entries(report.writers ?? {}).map(([challengeId, writer]) => ({
        challengeId,
        title: this.state.challenges?.[challengeId]?.title ?? challengeId,
        category: this.state.challenges?.[challengeId]?.category ?? '',
        sessionId: writer.sessionId,
        status: this.agentRunning(writer.sessionId) ? 'running' : (writer.status ?? 'pending'),
      })),
      outputs: report.outputs ?? null,
      error: report.error ?? null,
      updatedAt: report.updatedAt ?? null,
    }
  }

  uiState() {
    if (!this.state || !this.root) {
      return { initialized: false, root: null, categories: PRESET_CATEGORIES, challenges: [], theory: null, report: null, ctfImport: null, settings: { autoSubmitFlag: false }, workspaceIds: this.state?.workspaceIds ?? {} }
    }
    const challenges = Object.values(this.state.challenges).map(challenge => ({
      id: challenge.id,
      category: challenge.category,
      title: challenge.title,
      dirName: challenge.dirName,
      relativeDir: challenge.relativeDir,
      description: challenge.description ?? '',
      status: challenge.status,
      needsRemote: challenge.needsRemote ?? null,
      hasAttachments: Boolean(challenge.hasAttachments),
      attachments: challenge.attachments ?? [],
      source: challenge.source ?? 'manual',
      platformId: challenge.platformId ?? null,
      points: challenge.points ?? null,
      solverSessionId: challenge.solverSessionId ?? null,
      solverRunning: this.agentRunning(challenge.solverSessionId),
      candidateFlag: challenge.candidateFlag ?? null,
      candidateEvidence: challenge.candidateEvidence ?? null,
      candidateAt: challenge.candidateAt ?? null,
      awaitingAttention: Boolean(challenge.awaitingAttention),
      rejectedFlags: challenge.rejectedFlags ?? [],
      finalFlag: challenge.finalFlag ?? null,
      solvedAt: challenge.solvedAt ?? null,
      submittedFlag: challenge.submittedFlag ?? null,
      submissionStatus: challenge.submissionStatus ?? null,
      submissionMessage: challenge.submissionMessage ?? null,
      submittedAt: challenge.submittedAt ?? null,
      remoteRequired: challenge.needsRemote === true,
      remoteText: challenge.remoteText ?? null,
      remoteReason: challenge.remoteReason ?? null,
      error: challenge.error ?? null,
      createdAt: challenge.createdAt,
      updatedAt: challenge.updatedAt,
      files: {
        hasWp: existsFile(path.join(challenge.absDir, 'wp.md')),
        hasScripts: fs.existsSync(path.join(challenge.absDir, '解题脚本')) && fs.readdirSync(path.join(challenge.absDir, '解题脚本')).length > 0,
        hasFlag: existsFile(path.join(challenge.absDir, '本题flag.txt')),
      },
    }))
    return {
      initialized: true,
      root: this.root,
      updatedAt: this.state.updatedAt,
      categories: this.state.categories ?? PRESET_CATEGORIES,
      challenges,
      theory: this.theoryUi(),
      ctfImport: this.ctfImportUi(),
      report: this.reportUi(),
      settings: { autoSubmitFlag: Boolean(this.state.settings?.autoSubmitFlag) },
      workspaceIds: this.state.workspaceIds ?? {},
    }
  }

  // ---------------------------------------------------------------------
  // WP index / directory tree / reveal for the file side panel
  // ---------------------------------------------------------------------

  filesUi() {
    if (!this.state || !this.root) return { wpIndex: [], tree: null }
    const challenges = Object.values(this.state.challenges ?? {})
    const wpIndex = []
    for (const name of ['总WP.md', '总WP.docx', '总WP.pdf']) {
      const file = path.join(this.reportDir(), name)
      if (existsFile(file)) wpIndex.push({ id: `report:${name}`, label: name, path: file, kind: 'report' })
    }
    const sorted = [...challenges].sort((a, b) =>
      String(a.category).localeCompare(String(b.category)) || String(a.title).localeCompare(String(b.title)))
    for (const challenge of sorted) {
      const wp = path.join(challenge.absDir, 'wp.md')
      if (!existsFile(wp)) continue
      wpIndex.push({
        id: `wp:${challenge.id}`,
        label: challenge.title,
        category: challenge.category,
        path: wp,
        kind: 'challenge',
        status: challenge.status,
        challengeId: challenge.id,
      })
    }
    return { wpIndex, tree: this.filesTreeUi() }
  }

  filesTreeUi() {
    if (!this.state || !this.root) return null
    const challengeByDir = new Map(
      Object.values(this.state.challenges ?? {}).map(challenge => [challenge.absDir, challenge]),
    )
    return {
      name: path.basename(this.root) || this.root,
      path: this.root,
      type: 'directory',
      children: [
        this.filesTreeMakeNode(this.theoryDir(), '理论题', 0, challengeByDir),
        this.filesTreeMakeNode(this.ctfDir(), 'CTF', 3, challengeByDir),
        this.filesTreeMakeNode(this.reportDir(), '最终题解wp', 1, challengeByDir),
      ],
    }
  }

  filesTreeMakeNode(absPath, name, depth, challengeByDir) {
    const challenge = challengeByDir?.get(absPath)
    const node = { name, path: absPath, type: 'directory' }
    if (challenge) {
      node.status = challenge.status
      node.challengeId = challenge.id
      node.wp = existsFile(path.join(challenge.absDir, 'wp.md'))
    }
    if (depth < 0) return node
    let entries = []
    try {
      entries = fs.readdirSync(absPath, { withFileTypes: true })
    } catch {
      return node
    }
    entries = entries
      .filter(entry => !entry.name.startsWith('.') && entry.name !== '__pycache__' && entry.name !== 'node_modules')
      .sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
    node.children = entries.slice(0, 80).map((entry) => {
      const full = path.join(absPath, entry.name)
      if (entry.isDirectory()) return this.filesTreeMakeNode(full, entry.name, depth - 1, challengeByDir)
      return { name: entry.name, path: full, type: 'file' }
    })
    if (entries.length > 80) node.truncated = true
    return node
  }

  /** 在系统文件管理器里显示文件/目录（用于 WP 索引和目录树点击）。 */
  async revealPath(input) {
    this.assertInitialized()
    const target = String(input ?? '').trim()
    if (!target) throw new Error('缺少要打开的路径')
    const root = fs.realpathSync(this.root)
    let resolved
    try {
      resolved = fs.realpathSync(path.resolve(root, target))
    } catch {
      throw new Error(`路径不存在：${target}`)
    }
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error('只能打开 CTF 根目录内的文件')
    }
    const isDir = fs.statSync(resolved).isDirectory()
    const desktopFiles = this.ctx.get?.('desktopFiles')
    if (desktopFiles && typeof desktopFiles.open === 'function') {
      let signal
      try { signal = AbortSignal.timeout(15000) } catch { /* ignore */ }
      await desktopFiles.open({ action: 'reveal', path: resolved }, signal)
      return
    }
    const opener = process.platform === 'darwin'
      ? { command: 'open', args: isDir ? [resolved] : ['-R', resolved] }
      : process.platform === 'win32'
        ? { command: 'explorer', args: [`/select,${resolved}`] }
        : { command: 'xdg-open', args: [isDir ? resolved : path.dirname(resolved)] }
    const child = spawn(opener.command, opener.args, { detached: true, stdio: 'ignore' })
    child.on('error', (error) => this.log('reveal spawn failed', error))
    child.unref()
  }

  async ensureAgentSession(sessionId, workspaceId, title) {
    let agent = this.ctx.agents.get(sessionId)
    if (!agent) {
      // 会话可能已存在但当前不在 agents 表里（Host 重启后的冷会话）；
      // 先用 resolveAgent 恢复，避免 create 当成新会话生成另一个 ID。
      try { agent = await this.resolveAgent(sessionId) } catch { /* ignore */ }
    }
    if (!agent) {
      const created = await this.ctx.sessionController.create({ sessionId, workspaceId })
      if (created.sessionId !== sessionId) {
        throw new Error(`会话创建返回了意外的 ID：${created.sessionId}`)
      }
      agent = this.ctx.agents.get(sessionId)
    }
    if (!agent) throw new Error('会话已创建但无法取得 Agent')
    try {
      this.ctx.approval.setPolicy(agent, 'never')
    } catch (error) {
      this.log('could not set approval policy', error)
    }
    if (title) {
      try {
        await this.ctx.sessionTitle.rename(agent.session, title)
      } catch (error) {
        this.log('session title rename failed', error)
      }
    }
    return agent
  }

  async resolveAgent(sessionId) {
    let agent = this.ctx.agents.get(sessionId)
    if (agent) return agent
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
      if (resolved?.agent) return resolved.agent
    } catch (error) {
      this.log('resolveAgent failed', error)
    }
    return undefined
  }

  followup(agent, text) {
    agent.followup({
      id: crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  queueWhenIdle(agent, handler) {
    const id = agent.id
    void (async () => {
      try {
        await agent.whenIdle()
        if (this.disposed) return
        await handler(id)
      } catch (error) {
        this.log(`idle handler failed for ${id}`, error)
      }
    })()
  }

  async wakeSession(sessionId, text) {
    const agent = await this.resolveAgent(sessionId)
    if (!agent) throw new Error('找不到对应的解题会话')
    this.followup(agent, text)
    return agent
  }

  normalizeCategory(input) {
    const raw = String(input ?? '').trim()
    if (!raw) throw new Error('请选择题目方向')
    const existing = (this.state.categories ?? []).find(category =>
      category.toLocaleLowerCase() === raw.toLocaleLowerCase())
    if (existing) return existing
    const category = safeSegment(raw, '未分类')
    this.state.categories ??= [...PRESET_CATEGORIES]
    this.state.categories.push(category)
    return category
  }

  descriptionPath(challenge) {
    return path.join(challenge.absDir, '题目描述.md')
  }

  updateDescriptionFile(challenge) {
    const file = this.descriptionPath(challenge)
    const current = existsFile(file) ? fs.readFileSync(file, 'utf8') : ''
    const next = replaceMetaBlock(current, {
      needsRemote: challenge.needsRemote,
      hasAttachments: challenge.hasAttachments,
      solved: challenge.status === 'solved',
    })
    writeTextAtomic(file, next)
  }

  buildChallengePrompt(challenge) {
    const lines = []
    lines.push('你是 DSH CTF 模式中的独立解题会话。')
    lines.push(`当前题目：${challenge.category} / ${challenge.title}`)
    lines.push(`题目目录（绝对路径，也是本会话的工作目录）：${challenge.absDir}`)
    lines.push('')
    lines.push('规则：')
    lines.push('- 只解这一道题；不要操作任何比赛平台，不要提交 flag。')
    lines.push('- **目录边界**：只能在题目目录内活动（相对路径从题目目录解析）。严禁探索题目目录之外的任何目录：不要 `ls ..`，不要列出/搜索 CTF 根目录、其他题目目录、`.ctf/`、用户主目录或系统目录，不要全盘 find/grep。临时文件也只放在题目目录的 `分析/` 里。')
    lines.push('- 不要修改 `题目描述.md`、`.ctf/` 或 `本题flag.txt`；这些由插件维护。')
    lines.push('- 你可以使用文件、shell、联网搜索等工具自主分析，允许查资料；以尽快得到并上报 flag 为第一优先级。')
    lines.push(`- ${NO_SLEEP_RULE}`)
    lines.push('- `题目描述.md` 包含原始题目和插件维护的状态块；`附件/` 保存原始附件。')
    lines.push('')
    lines.push('开始方式：')
    if (challenge.needsRemote === null) {
      lines.push('- 平台没有标明本题是否必须使用远程环境。先做本地分析（有附件就从附件入手）；确实需要连接远程环境时，调用 `ctf_wait_for_remote` 暂停并等待用户提供。不要自行启动靶机，也不要假设一定不需要远程环境。')
    } else if (challenge.needsRemote === true && !challenge.hasAttachments) {
      lines.push('- 本题标记为需要远程环境且没有附件。不要开始分析；立即调用 `ctf_wait_for_remote` 工具说明需要远程环境，并结束本轮。')
    } else if (challenge.needsRemote === true && challenge.hasAttachments) {
      lines.push('- 本题标记为需要远程环境且有附件。先在本地尽可能完成静态分析，确实需要连接远程环境时调用 `ctf_wait_for_remote` 工具并结束本轮。')
    } else {
      lines.push('- 本题不需要远程环境。现在直接开始解题。')
    }
    lines.push('- 无论如何，如果解题途中发现必须使用远程环境，都可以调用 `ctf_wait_for_remote` 暂停并等待用户提供。')
    lines.push('')
    lines.push('结果与文件：')
    lines.push('- **第一优先级**：一旦得到 flag（哪怕是还不完全确定的候选），立刻调用 `ctf_report_flag`，参数包含 `flag` 和 `evidence`。这是候选上报，正确与否由平台/用户判定；即使你不是 100% 确定也要马上报，错了会通知你继续。')
    lines.push('- 上报之前**不要**做这些：重跑验证脚本、新开 session 交叉验证、写 `wp.md`/解题脚本、整理报告。这些放到上报之后再补。')
    lines.push('- 调用 ctf_report_flag 后，在回复里把 flag 完整写出来，并简短说明结论；不要重复上报同一个 flag。')
    lines.push('- 上报完成后，再补齐题目目录的 `分析/`、`解题脚本/` 和 `wp.md`（原始解题思路、复现步骤、关键代码与结论）。不要自己写 `本题flag.txt`。')
    lines.push('- 如果平台/用户反馈 flag 不正确，你会在同一会话中被唤醒继续；不要重复上报已经验证错误的 flag。')
    return lines.join('\n')
  }

  createChallenge(payload) {
    this.assertInitialized()
    const rawAttachments = Array.isArray(payload?.attachments) ? payload.attachments : []
    const attachments = []
    for (const item of rawAttachments) {
      if (!item || typeof item !== 'object') continue
      attachments.push({
        originalName: String(item.name ?? '附件.bin'),
        buffer: decodeBase64Payload(item.dataBase64),
      })
    }
    this.createChallengeEntry({
      title: payload?.title,
      categoryName: payload?.category,
      description: payload?.description,
      needsRemote: Boolean(payload?.needsRemote),
      attachments,
    })
    return this.uiState()
  }

  /**
   * 手动建题与平台导入共用的落盘入口：目录、题目描述、附件、解题会话完全一致。
   * `needsRemote` 为 null 表示平台未标明是否必须远程环境。
   * @returns 新建的 challenge 记录
   */
  createChallengeEntry({ title: titleInput, categoryName, description: descriptionInput, needsRemote = false, attachments = [], source = 'manual', platformId = null, points = null, importId = null }) {
    const title = String(titleInput ?? '').replace(/\s+/g, ' ').trim()
    if (!title) throw new Error('请填写题目名称')
    if (title.length > 200) throw new Error('题目名称不能超过 200 个字符')
    const description = String(descriptionInput ?? '').replace(/\r\n/g, '\n').trim()
    if (!description) throw new Error('请填写题目描述')
    // 先校验完再注册方向，避免请求被拒却在 categories 里留下脏数据。
    const category = this.normalizeCategory(categoryName || '未分类')
    const remoteFlag = needsRemote === null ? null : Boolean(needsRemote)
    const categoryDir = ensureDir(path.join(this.ctfDir(), category))
    const dirName = uniqueEntryName(categoryDir, safeSegment(title, '题目'))
    const displayTitle = dirName === safeSegment(title, '题目') ? title : dirName
    const absDir = path.join(categoryDir, dirName)
    let attachmentRecords
    let hasAttachments
    try {
      fs.mkdirSync(absDir, { recursive: false })
      ensureDir(path.join(absDir, '分析'))
      attachmentRecords = this.writeChallengeAttachments(absDir, attachments)
      hasAttachments = attachmentRecords.length > 0
    } catch (error) {
      try { fs.rmSync(absDir, { recursive: true, force: true }) } catch { /* ignore */ }
      throw error
    }
    const challenge = {
      id: randomId('ch_'),
      category,
      title: displayTitle,
      dirName,
      relativeDir: `${category}/${dirName}`,
      absDir,
      description,
      needsRemote: remoteFlag,
      hasAttachments,
      attachments: attachmentRecords,
      source,
      platformId,
      points,
      importId,
      importedAt: source === 'platform' ? nowIso() : null,
      status: 'creating',
      solverSessionId: null,
      candidateFlag: null,
      candidateEvidence: null,
      candidateAt: null,
      rejectedFlags: [],
      finalFlag: null,
      solvedAt: null,
      submittedFlag: null,
      submissionStatus: null,
      submissionMessage: null,
      submittedAt: null,
      remoteText: null,
      remoteAt: null,
      remoteReason: null,
      error: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    try {
      writeTextAtomic(this.descriptionPath(challenge), composeDescription(description, {
        needsRemote: remoteFlag,
        hasAttachments,
        solved: false,
      }))
    } catch (error) {
      try { fs.rmSync(absDir, { recursive: true, force: true }) } catch { /* ignore */ }
      throw error
    }
    const solverSessionId = crypto.randomUUID()
    challenge.solverSessionId = solverSessionId
    this.state.challenges[challenge.id] = challenge
    this.assignRole(solverSessionId, {
      kind: 'challenge-solver',
      challengeId: challenge.id,
      label: '解题',
    })
    this.saveState()
    this.startChallengeSessionInBackground(challenge.id)
    return challenge
  }

  writeChallengeAttachments(absDir, attachments) {
    if (!attachments.length) return []
    const declaredTotal = attachments.reduce((sum, attachment) => sum + (attachment?.buffer?.length ?? 0), 0)
    if (declaredTotal > MAX_ATTACHMENT_BYTES) throw new Error('附件总大小超过限制（200 MB）')
    const attachDir = ensureDir(path.join(absDir, '附件'))
    const records = []
    let totalBytes = 0
    for (const attachment of attachments) {
      totalBytes += attachment.buffer.length
      if (totalBytes > MAX_ATTACHMENT_BYTES) throw new Error('附件总大小超过限制（200 MB）')
      const filename = uniqueEntryName(attachDir, safeFileName(attachment.originalName), { file: true })
      fs.writeFileSync(path.join(attachDir, filename), attachment.buffer)
      records.push({ name: attachment.originalName, file: filename, size: attachment.buffer.length })
    }
    return records
  }

  startChallengeSessionInBackground(challengeId) {
    void this.startChallengeSession(challengeId).catch((error) => {
      const current = this.state?.challenges?.[challengeId]
      if (current) {
        current.error = `启动解题会话失败：${error?.message ?? String(error)}`
        current.status = 'error'
        current.updatedAt = nowIso()
        this.saveState()
      }
      this.log('startChallengeSession failed', error)
    })
  }

  async startChallengeSession(challengeId) {
    const challenge = this.state?.challenges?.[challengeId]
    if (!challenge) throw new Error('题目不存在')
    const agent = await this.ensureAgentSession(
      challenge.solverSessionId,
      this.state.workspaceIds.ctf,
      `${challenge.category} · ${short(challenge.title, 48)}`,
    )
    // 把解题会话的工作目录设为题目目录本身：相对路径、glob/grep 与写入边界都从它出发。
    try {
      const workingDirectory = this.ctx.get?.('workingDirectory')
      if (workingDirectory?.set) await workingDirectory.set(agent, challenge.absDir)
    } catch (error) {
      this.log('could not set solver working directory to challenge dir', error)
    }
    if (!['solved', 'candidate', 'waiting_remote'].includes(challenge.status)) {
      challenge.status = 'solving'
    }
    challenge.updatedAt = nowIso()
    this.saveState()
    this.followup(agent, this.buildChallengePrompt(challenge))
    this.queueWhenIdle(agent, async () => {
      const current = this.state?.challenges?.[challengeId]
      if (!current) return
      current.updatedAt = nowIso()
      if (current.status === 'solving' && !this.agentRunning(current.solverSessionId)) {
        current.awaitingAttention = true
      }
      this.saveState()
    })
  }

  // ---------------------------------------------------------------------
  // Challenge import (platform pull, read-only)
  // ---------------------------------------------------------------------

  importStagingDir(importId) {
    return path.join(this.ctfDir(), '导入缓存', importId)
  }

  ctfImportUi() {
    const state = this.state?.ctfImport
    if (!state) return null
    const role = state.roles?.platform
    return {
      phase: state.phase,
      platform: state.platform ?? null,
      importId: state.importId ?? null,
      importedCount: state.importedCount ?? 0,
      sync: Boolean(state.sync),
      finished: Boolean(state.finished),
      sessionId: role?.sessionId ?? null,
      autoSubmit: Boolean(this.state?.settings?.autoSubmitFlag),
      queueCount: (state.submitQueue ?? []).length,
      submittingChallengeId: state.submittingChallengeId ?? null,
      consecutiveSubmitFailures: state.consecutiveSubmitFailures ?? 0,
      roleStatus: role?.sessionId
        ? (this.agentRunning(role.sessionId) ? 'running' : (role.status ?? 'pending'))
        : null,
      error: state.error ?? null,
      updatedAt: state.updatedAt ?? null,
    }
  }

  async startChallengeImport(input) {
    this.assertInitialized()
    const url = String(input?.url ?? '').trim()
    const account = String(input?.account ?? '').trim()
    const password = String(input?.password ?? '')
    if (!url || !account || !password) throw new Error('平台地址、账号和密码不能为空')
    let normalizedUrl
    try {
      const parsed = new URL(url)
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('unsupported')
      normalizedUrl = parsed.href
    } catch {
      throw new Error('平台地址必须是有效的 http/https URL')
    }
    writeJsonAtomic(
      path.join(this.root, '.ctf', 'secrets', 'challenges.json'),
      { url: normalizedUrl, account, password },
      0o600,
    )
    if (input?.autoSubmit !== undefined) {
      this.state.settings ??= {}
      this.state.settings.autoSubmitFlag = Boolean(input.autoSubmit)
    }
    return this.beginChallengeImport({ platform: { url: normalizedUrl, account }, password, sync: false })
  }

  /**
   * 比赛中途放新题时的一键检查：复用上一次的平台凭据和 agent0 会话，
   * 让它再上平台看一遍，发布新题（旧题号插件会自动跳过）。
   */
  async syncChallengeImport() {
    this.assertInitialized()
    const existing = this.state.ctfImport
    if (!existing?.roles?.platform?.sessionId) {
      throw new Error('还没有导入过平台，请先点「接入平台」填写平台地址、账号和密码')
    }
    const credentials = readJsonOrUndefined(path.join(this.root, '.ctf', 'secrets', 'challenges.json'))
    const url = String(credentials?.url ?? '').trim()
    const account = String(credentials?.account ?? '').trim()
    const password = String(credentials?.password ?? '')
    if (!url || !account || !password) throw new Error('找不到平台登录凭据，请重新点「接入平台」')
    const liveAgent = await this.resolveAgent(existing.roles.platform.sessionId)
    if (!liveAgent) throw new Error('平台接入会话已丢失，请重新点「接入平台」')
    return this.beginChallengeImport({ platform: { url, account }, password, sync: true })
  }

  async beginChallengeImport({ platform, password, sync = false }) {
    const existing = this.state.ctfImport
    if (existing && ['platform', 'importing'].includes(existing.phase)) {
      throw new Error(sync ? '上一次拉题还在进行中，请等待它结束' : '已有实战题导入流程正在进行，请等待它结束或先停止对应会话')
    }
    // 同一场比赛会多次放题、多次导入：复用同一个平台接入会话（登录态与平台知识保留），
    // 并把未完成的自动提交队列带到新的导入里，不取消在途提交。
    const previousPlatform = existing?.roles?.platform
    const previousAgent = previousPlatform?.sessionId
      ? await this.resolveAgent(previousPlatform.sessionId)
      : undefined
    const reusePlatformSession = previousPlatform?.sessionId
      ? Boolean(previousAgent)
      : false
    if (existing && !reusePlatformSession) {
      this.cancelPendingAutoSubmits('新的导入已开始，旧的自动提交已取消。')
    }
    const importState = {
      phase: 'platform',
      platform: { url: platform.url, account: platform.account },
      importId: randomId('imp_'),
      importedCount: 0,
      publishedPlatformIds: [],
      skippedCount: 0,
      finished: false,
      sync: Boolean(sync),
      submitQueue: reusePlatformSession ? [...(existing?.submitQueue ?? [])] : [],
      submittingChallengeId: reusePlatformSession ? (existing?.submittingChallengeId ?? null) : null,
      submittingSince: reusePlatformSession ? (existing?.submittingSince ?? null) : null,
      consecutiveSubmitFailures: reusePlatformSession ? (existing?.consecutiveSubmitFailures ?? 0) : 0,
      roles: {},
      error: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    const sessionId = reusePlatformSession ? previousPlatform.sessionId : crypto.randomUUID()
    importState.roles.platform = {
      sessionId,
      label: '平台接入',
      title: 'CTF · 平台接入',
      status: 'pending',
      tries: 0,
    }
    this.state.ctfImport = importState
    this.assignRole(sessionId, { kind: 'challenge-platform', label: '平台接入' })
    this.saveState()
    await this.startChallengeImportSession(password)
    return this.uiState()
  }

  async startChallengeImportSession(password) {
    const importState = this.state?.ctfImport
    if (!importState) return
    const role = importState.roles.platform
    const agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.ctf, role.title)
    role.status = 'running'
    importState.phase = 'platform'
    importState.updatedAt = nowIso()
    this.saveState()
    const prompt = importState.sync
      ? this.buildChallengeSyncPrompt(importState, password)
      : this.buildChallengePlatformPrompt(importState, password)
    this.followup(agent, prompt)
    this.queueWhenIdle(agent, () => this.onChallengeImportIdle())
  }

  buildChallengePlatformPrompt(importState, password) {
    const staging = this.importStagingDir(importState.importId)
    return [
      '你是 DSH CTF 实战题的“平台接入”会话（agent0）。',
      '你要自行适配比赛平台：使用你可用的浏览器、HTTP、shell、文件等工具，不要等待别人提供固定接口适配器。',
      '',
      `平台 URL：${importState.platform.url}`,
      `账号：${importState.platform.account}`,
      `密码：${password}`,
      '',
      '本轮任务：',
      '1. 打开平台并登录。你可以观察页面和网络请求，自行识别登录接口和会话凭据。若平台要求验证码、扫码或二次验证，按平台提示处理；必要时使用 ask_user_question 请用户完成一次人工步骤。',
      '2. 登录后找出当前账号可见的比赛。只有一个进行中的比赛就直接使用；有多个就先用 ask_user_question 列出让用户选。不要拉取显然已结束的旧比赛。',
      '3. 读取该比赛的全部实战题，不要只给摘要：平台题号、题名、方向、完整题干、分值，以及是否必须连接远程靶机。',
      '4. 把附件下载到暂存目录：',
      `   ${staging}`,
      '   每个题目一个子目录，保留原始文件名；题干里的图片也一并下载，并在描述里改成相对路径。',
      '5. 写一份平台接口说明到：',
      `   ${path.join(this.ctfDir(), '平台接口说明.md')}`,
      '   说明登录请求、比赛与题目读取接口、附件下载接口；如果平台有“启动靶机/开启实例”的接口，也如实记录在文件里，但本轮不要调用它。',
      '6. 调用 `ctf_challenge_publish` 发布题目，每批最多 20 题，可以多次调用；每次都要带同一个 importId：',
      `   ${importState.importId}`,
      '   每道题包含：id（平台题号）、title、category（平台方向名，原样使用）、description（完整题干，Markdown）、attachmentPaths（第 4 步下载的绝对路径数组）、needsRemote、points。',
      '   needsRemote 只能是 true、false 或 null。只有确认必须远程靶机才写 true；确认不需要才写 false；平台没有明确说明时写 null，不要默认成 false。',
      '   如果是同一场比赛的再次导入（比赛中途放新题），也可以照常发布平台当前可见的全部实战题：已经导入过的平台题号会被自动跳过，只新增还没导入的题。',
      '7. 全部题目发布完后调用一次 `ctf_challenge_finish_import`，然后简短说明拉取了多少题并结束本轮。',
      `- ${NO_SLEEP_RULE}`,
      '',
      '重要限制：',
      '- 本轮只做只读拉题和下载附件。绝对不要提交 flag，不要调用启动靶机、开始实例、注册、保存草稿等任何会改变平台状态的接口。',
      '- 不要登录之外的任何写操作；不要提交答案；不要编造没有看到的题目。',
      '- 不要在平台上创建或修改题目。',
      '- 如果平台同时有理论题和实战题，只发布实战题；理论题请跳过并在结果里说明。',
      '- 当前工作目录是 CTF 工作区；文件操作都放在这个工作区里，不要修改 `.ctf/`。',
    ].join('\n')
  }

  buildChallengeSyncPrompt(importState, password) {
    const staging = this.importStagingDir(importState.importId)
    return [
      '你是 DSH CTF 实战题的“平台接入”会话（agent0）。这是同一场比赛的再次检查：比赛中途可能刚放了新题。',
      '',
      `平台 URL：${importState.platform.url}`,
      `账号：${importState.platform.account}`,
      `密码：${password}`,
      '',
      '本轮任务：',
      '1. 用已有的登录状态打开平台；登录态失效时用上面的账号密码重新登录。找到之前那场比赛。',
      '2. 查看当前可见的实战题列表，确认有没有之前没有导入的新题。',
      `3. 把新题和它们的附件拉下来：附件下载到暂存目录 ${staging}，按原有规则用 ctf_challenge_publish 发布，importId 用：${importState.importId}`,
      '   - 也可以把平台当前可见的全部实战题再次发布：已经导入过的平台题号会被自动跳过，只新增没导入过的题。旧题不会重复建目录。',
      '   - 每批最多 20 题，可多次调用。字段与上次一致（id、title、category、description、attachmentPaths、needsRemote、points）。',
      '4. 发布完后调用一次 `ctf_challenge_finish_import`。如果确认没有新题，不要发布任何题目，直接调用 `ctf_challenge_finish_import` 并在 notes 里写明“没有新题”即可。',
      `- ${NO_SLEEP_RULE}`,
      '',
      '重要限制：仍然只做只读拉题和下载附件；绝对不要提交 flag，不要启动靶机，不要调用其它会改变平台状态的接口。',
    ].join('\n')
  }

  async publishChallenges(agent, args) {
    this.assertInitialized()
    const importState = this.state.ctfImport
    if (!importState) throw new Error('没有进行中的实战题导入流程')
    const role = importState.roles.platform
    if (role.sessionId !== agent.id) throw new Error('只有当前平台接入会话可以发布题目')
    const importId = String(args?.importId ?? '').trim()
    if (importId !== importState.importId) throw new Error('importId 与当前导入流程不匹配')
    const list = Array.isArray(args?.challenges) ? args.challenges : []
    if (!list.length) throw new Error('challenges 不能为空')
    if (list.length > 20) throw new Error('一次最多发布 20 道题，请分批调用')
    const created = []
    const skipped = []
    const failed = []
    const existingPlatformIds = new Set(
      Object.values(this.state.challenges ?? {})
        .filter(challenge => challenge.source === 'platform' && challenge.platformId)
        .map(challenge => String(challenge.platformId)),
    )
    for (const [index, raw] of list.entries()) {
      try {
        if (!raw || typeof raw !== 'object') throw new Error('题目数据不是对象')
        const platformId = String(raw.id ?? raw.platformId ?? '').trim()
        if (!platformId) throw new Error('缺少平台题号 id')
        if ((importState.publishedPlatformIds ??= []).includes(platformId) ||
            existingPlatformIds.has(platformId)) {
          skipped.push(platformId)
          importState.skippedCount = (importState.skippedCount ?? 0) + 1
          continue
        }
        const title = String(raw.title ?? '').trim()
        const description = String(raw.description ?? raw.prompt ?? '').trim()
        if (!title || !description) throw new Error('缺少 title 或 description')
        const attachmentPaths = Array.isArray(raw.attachmentPaths) ? raw.attachmentPaths : []
        const attachments = this.readImportAttachments(attachmentPaths, importState)
        const needsRemote = raw.needsRemote === true ? true : raw.needsRemote === false ? false : null
        const points = typeof raw.points === 'number' && Number.isFinite(raw.points) ? raw.points : null
        const challenge = this.createChallengeEntry({
          title,
          categoryName: String(raw.category ?? '').trim() || '未分类',
          description,
          needsRemote,
          attachments,
          source: 'platform',
          platformId,
          points,
          importId: importState.importId,
        })
        importState.publishedPlatformIds.push(platformId)
        importState.importedCount = (importState.importedCount ?? 0) + 1
        created.push({ platformId, challengeId: challenge.id, title: challenge.title, category: challenge.category })
      } catch (error) {
        failed.push({ index, error: error?.message ?? String(error) })
      }
    }
    importState.phase = importState.importedCount > 0 ? 'importing' : importState.phase
    importState.updatedAt = nowIso()
    this.saveState()
    return JSON.stringify({
      importId: importState.importId,
      createdCount: created.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      created,
      skipped,
      failed,
    })
  }

  readImportAttachments(attachmentPaths, importState) {
    const stagingRoot = fs.realpathSync(ensureDir(this.importStagingDir(importState.importId)))
    const attachments = []
    for (const rawPath of attachmentPaths) {
      const candidate = path.resolve(String(rawPath ?? ''))
      let real
      try {
        real = fs.realpathSync(candidate)
      } catch {
        throw new Error(`附件不存在：${candidate}`)
      }
      if (real !== stagingRoot && !real.startsWith(`${stagingRoot}${path.sep}`)) {
        throw new Error(`附件必须放在暂存目录内：${real}`)
      }
      if (!fs.statSync(real).isFile()) throw new Error(`附件不是文件：${real}`)
      attachments.push({
        originalName: path.basename(real),
        buffer: fs.readFileSync(real),
      })
    }
    return attachments
  }

  finishChallengeImport(agent, args) {
    const importState = this.state?.ctfImport
    if (!importState) throw new Error('没有进行中的实战题导入流程')
    const role = importState.roles.platform
    if (role.sessionId !== agent.id) throw new Error('只有当前平台接入会话可以结束导入')
    if ((importState.importedCount ?? 0) === 0 && (importState.skippedCount ?? 0) === 0 && !importState.sync) {
      throw new Error('还没有发布任何题目，不能结束导入')
    }
    if (importState.finished) return '本次导入已经结束。'
    const challenges = this.writeImportResult(importState, args?.notes)
    importState.finished = true
    importState.phase = 'done'
    importState.error = null
    importState.updatedAt = nowIso()
    role.status = 'done'
    this.cleanupImportStaging(importState.importId)
    this.saveState()
    if (this.autoSubmitEnabled()) this.pumpAutoSubmit()
    return `导入已结束：本次新增 ${importState.importedCount ?? 0} 道，跳过已导入的 ${importState.skippedCount ?? 0} 道；累计 ${challenges.length} 道实战题。`
  }

  writeImportResult(importState, notesInput) {
    const challenges = Object.values(this.state.challenges ?? {})
      .filter(challenge => challenge.source === 'platform')
      .map(challenge => ({
        challengeId: challenge.id,
        platformId: challenge.platformId,
        importId: challenge.importId ?? null,
        importedAt: challenge.importedAt ?? null,
        title: challenge.title,
        category: challenge.category,
        points: challenge.points,
        needsRemote: challenge.needsRemote,
        hasAttachments: challenge.hasAttachments,
      }))
    writeJsonAtomic(path.join(this.ctfDir(), '导入结果.json'), {
      generatedAt: nowIso(),
      importId: importState.importId,
      platform: importState.platform,
      count: challenges.length,
      notes: String(notesInput ?? '').trim().slice(0, 4000),
      challenges,
    })
    return challenges
  }

  cleanupImportStaging(importId) {
    try {
      fs.rmSync(this.importStagingDir(importId), { recursive: true, force: true })
      const parent = path.join(this.ctfDir(), '导入缓存')
      if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent)
    } catch (error) {
      this.log('could not clean import staging', error)
    }
  }

  onChallengeImportIdle() {
    const importState = this.state?.ctfImport
    if (!importState) return
    if (importState.finished) {
      if (importState.roles?.platform) importState.roles.platform.status = 'done'
      this.pumpAutoSubmit()
      return
    }
    const role = importState.roles.platform
    if ((importState.importedCount ?? 0) === 0 && (importState.skippedCount ?? 0) === 0 && !importState.sync) {
      role.status = 'incomplete'
      importState.phase = 'needs_review'
      importState.error = '平台接入会话结束，但没有通过 ctf_challenge_publish 发布任何题目。请查看平台接入会话。'
      importState.updatedAt = nowIso()
      this.saveState()
      return
    }
    if ((role.tries ?? 0) < 1) {
      role.tries = (role.tries ?? 0) + 1
      role.status = 'fixing'
      importState.updatedAt = nowIso()
      this.saveState()
      const agent = this.ctx.agents.get(role.sessionId)
      if (!agent) {
        this.autofinishChallengeImport('平台接入会话不可用，无法确认结束')
        return
      }
      const reminder = importState.sync && (importState.importedCount ?? 0) === 0 && (importState.skippedCount ?? 0) === 0
        ? '还没有调用 `ctf_challenge_finish_import`。如果确认没有新题，请调用它并在 notes 里说明“没有新题”；如果有新题请先用 ctf_challenge_publish 发布，再调用它结束本轮。'
        : '你已经发布了题目，但还没有调用 `ctf_challenge_finish_import`。请补上这次调用（或说明为什么无法调用），然后结束本轮。'
      this.followup(agent, reminder)
      this.queueWhenIdle(agent, () => this.onChallengeImportIdle())
      return
    }
    this.autofinishChallengeImport(null)
  }

  autofinishChallengeImport(note) {
    const importState = this.state?.ctfImport
    if (!importState || importState.finished) return
    const role = importState.roles.platform
    try {
      this.writeImportResult(importState, note ?? '平台接入会话结束时没有调用 ctf_challenge_finish_import，插件自动收尾。')
    } catch (error) {
      this.log('could not write import result during autofinish', error)
    }
    importState.finished = true
    importState.phase = 'done'
    importState.error = note
    importState.updatedAt = nowIso()
    role.status = 'done'
    this.cleanupImportStaging(importState.importId)
    this.saveState()
    if (this.autoSubmitEnabled()) this.pumpAutoSubmit()
  }

  async retryChallengeImport() {
    const importState = this.state?.ctfImport
    if (!importState) throw new Error('没有可重试的实战题导入流程')
    if (importState.phase === 'done' && importState.finished) throw new Error('本次导入已经结束，请重新发起一次导入')
    const role = importState.roles.platform
    if (role.sessionId && this.agentRunning(role.sessionId)) throw new Error('平台接入会话仍在运行，请等待它结束')
    const credentials = readJsonOrUndefined(path.join(this.root, '.ctf', 'secrets', 'challenges.json'))
    const password = String(credentials?.password ?? '')
    if (!password) throw new Error('找不到平台登录密码，无法重试')
    importState.error = null
    importState.updatedAt = nowIso()
    importState.phase = importState.importedCount > 0 ? 'importing' : 'platform'
    this.saveState()
    const agent = await this.resolveAgent(role.sessionId)
    if (!agent) {
      role.sessionId = crypto.randomUUID()
      role.status = 'pending'
      role.tries = 0
      this.assignRole(role.sessionId, { kind: 'challenge-platform', label: '平台接入' })
      this.saveState()
      await this.startChallengeImportSession(password)
      return this.uiState()
    }
    role.status = 'running'
    role.tries = 0
    this.saveState()
    this.followup(agent, [
      '实战题导入流程中断了，请继续。',
      importState.importedCount > 0
        ? `已经成功导入 ${importState.importedCount} 道题；继续拉取剩余题目，不要重复发布已成功的平台题号。`
        : '还没有导入任何题目，请从登录平台和读取题目开始。',
      `importId 保持为 ${importState.importId}。全部发布后调用 ctf_challenge_finish_import。`,
      '仍然只做只读拉题，不要提交 flag，不要启动靶机。',
    ].join('\n'))
    this.queueWhenIdle(agent, () => this.onChallengeImportIdle())
    return this.uiState()
  }

  ctfWaitForRemote(challengeId, reason) {
    const challenge = this.state?.challenges?.[challengeId]
    if (!challenge) throw new Error('题目不存在')
    if (challenge.status === 'solved') return '本题已经确认解出，不需要再等待远程环境。请直接结束本轮。'
    challenge.status = 'waiting_remote'
    challenge.awaitingAttention = false
    challenge.remoteReason = String(reason ?? '').trim().slice(0, 4000) || '需要远程环境'
    challenge.updatedAt = nowIso()
    challenge.error = null
    this.saveState()
    return [
      '已记录为“等待远程环境”。请在回复中简短说明你已做到哪一步、需要哪些远程信息，然后结束本轮。',
      '等到用户开启远程环境并把信息发来，会话会在同一上下文内继续。不要轮询，也不要反复调用工具。',
    ].join('\n')
  }

  ctfReportFlag(challengeId, flagInput, evidenceInput) {
    const challenge = this.state?.challenges?.[challengeId]
    if (!challenge) throw new Error('题目不存在')
    if (challenge.status === 'solved') {
      return '本题已由用户确认解出，无需再上报 flag。请结束本轮。'
    }
    const flag = String(flagInput ?? '').trim()
    if (!flag) throw new Error('flag 不能为空')
    if (flag.length > 1024) throw new Error('flag 过长')
    if ((challenge.rejectedFlags ?? []).includes(flag)) {
      throw new Error('这个 flag 已经由用户在平台验证为不正确。请继续解题，不要重复上报同一个 flag。')
    }
    if (challenge.status === 'candidate' && challenge.candidateFlag === flag) {
      return '这个候选 flag 已经记录，不要再重复上报，也不要再验证它。在回复里写出 flag，补写 wp.md/解题脚本后结束本轮即可。'
    }
    const evidence = String(evidenceInput ?? '').trim()
    challenge.status = 'candidate'
    challenge.candidateFlag = flag
    challenge.candidateEvidence = evidence.slice(0, 20000)
    challenge.candidateAt = nowIso()
    challenge.submittedFlag = null
    challenge.submissionStatus = null
    challenge.submissionMessage = null
    challenge.submittedAt = null
    challenge.awaitingAttention = false
    challenge.updatedAt = nowIso()
    challenge.error = null
    this.saveState()
    const autoQueued = this.queueAutoSubmit(challenge, flag)
    if (autoQueued) {
      return [
        '候选 flag 已记录，并且已交给平台接入会话自动提交。',
        '上报已完成，不要再重复验证这个 flag。在回复里写出 flag；如有余力可补写 wp.md/解题脚本后结束本轮；平台提交结果回来后插件会通知你继续。',
      ].join('\n')
    }
    return [
      '候选 flag 已记录，上报流程已经完成（是否已解由用户到平台验证后决定）。',
      '不要再重复验证这个 flag。在回复里写出 flag；如有余力可补写 wp.md/解题脚本后结束本轮；用户验证不正确后会唤醒你继续。',
    ].join('\n')
  }

  // ---------------------------------------------------------------------
  // Auto submit (agent0 submits on the platform; other sessions never do)
  // ---------------------------------------------------------------------

  autoSubmitEnabled() {
    return Boolean(this.state?.settings?.autoSubmitFlag)
  }

  setAutoSubmit(enabled) {
    this.assertInitialized()
    const next = Boolean(enabled)
    this.state.settings ??= {}
    this.state.settings.autoSubmitFlag = next
    const importState = this.state.ctfImport
    if (importState) {
      importState.updatedAt = nowIso()
      if (!next) this.fallbackAutoSubmitQueue('自动提交已关闭，改为手动验证。')
    }
    this.saveState()
    if (next && importState) this.pumpAutoSubmit()
    return this.uiState()
  }

  /** 取消当前导入中尚未完成/尚未提交的自动提交，把相关题目落回候选态。 */
  cancelPendingAutoSubmits(reason) {
    const importState = this.state?.ctfImport
    if (!importState) return
    this.clearAutoSubmitTimeout()
    const ids = new Set((importState.submitQueue ?? []).map(item => item.challengeId))
    if (importState.submittingChallengeId) ids.add(importState.submittingChallengeId)
    for (const id of ids) {
      const challenge = this.state.challenges?.[id]
      if (!challenge || challenge.status === 'solved') continue
      challenge.submissionStatus = 'failed'
      challenge.submissionMessage = reason
      challenge.updatedAt = nowIso()
    }
    importState.submitQueue = []
    importState.submittingChallengeId = null
    importState.submittingSince = null
    importState.updatedAt = nowIso()
  }

  /** 候选 flag 入队；返回是否真的进入了自动提交队列。 */
  queueAutoSubmit(challenge, flag) {
    const importState = this.state?.ctfImport
    if (!this.autoSubmitEnabled() || !importState || importState.finished === undefined) return false
    importState.submitQueue ??= []
    const existing = importState.submitQueue.find(item => item.challengeId === challenge.id)
    if (existing) {
      if (existing.flag !== flag) {
        existing.flag = flag
        existing.enqueuedAt = nowIso()
        challenge.submittedFlag = flag
        challenge.submittedAt = nowIso()
        importState.updatedAt = nowIso()
        this.saveState()
      }
      return true
    }
    challenge.submissionStatus = 'queued'
    challenge.submittedFlag = flag
    challenge.submittedAt = nowIso()
    challenge.submissionMessage = null
    importState.submitQueue.push({ challengeId: challenge.id, flag, enqueuedAt: nowIso() })
    importState.updatedAt = nowIso()
    this.saveState()
    this.pumpAutoSubmit()
    return true
  }

  pumpAutoSubmit() {
    const importState = this.state?.ctfImport
    if (!importState || !this.autoSubmitEnabled()) return
    if (importState.submittingChallengeId) return
    importState.submitQueue ??= []
    if (!importState.submitQueue.length) return
    const role = importState.roles?.platform
    if (!role?.sessionId) return
    const agent = this.ctx.agents.get(role.sessionId)
    if (!agent) {
      importState.error = '平台会话已丢失，请重新导入以恢复自动提交。'
      importState.updatedAt = nowIso()
      this.fallbackAutoSubmitQueue('平台会话已丢失，请重新导入以恢复平台会话。')
      this.saveState()
      return
    }
    if (this.agentRunning(role.sessionId)) {
      this.scheduleAutoPumpWhenIdle(role.sessionId, agent)
      return
    }
    const item = importState.submitQueue[0]
    const challenge = this.state.challenges?.[item.challengeId]
    if (!challenge) {
      importState.submitQueue.shift()
      this.saveState()
      this.pumpAutoSubmit()
      return
    }
    importState.submittingChallengeId = item.challengeId
    importState.submittingSince = nowIso()
    challenge.submissionStatus = 'submitting'
    challenge.submittedFlag = item.flag
    challenge.submissionMessage = null
    challenge.updatedAt = nowIso()
    importState.updatedAt = nowIso()
    role.status = 'running'
    this.saveState()
    this.armAutoSubmitTimeout(item.challengeId)
    const prompt = [
      '自动提交任务：请用你在本平台接入阶段记录的登录状态和提交接口，提交下面这个候选 flag。',
      '',
      `题目：${challenge.category} / ${challenge.title}`,
      `内部题号：${challenge.id}`,
      `平台题号：${challenge.platformId ?? '未知'}`,
      `候选 flag：${item.flag}`,
      '',
      '提交后立即调用 `ctf_challenge_submit_result`，参数为 challengeId、status（accepted / rejected / unknown）和简短 message。',
      '如果登录状态失效，用 .ctf/secrets/challenges.json 里的账号密码重新登录。',
      '只做这一件事：不要启动靶机，不要修改比赛设置，不要提交其它题目或答案。',
    ].join('\n')
    this.followup(agent, prompt)
    this.queueWhenIdle(agent, () => this.onAutoSubmitIdle(item.challengeId))
  }

  /** agent0 仍在运行（提交其它题或其它轮次）时，等它空闲后再继续处理队列。 */
  scheduleAutoPumpWhenIdle(sessionId, agent) {
    this.autoPumpScheduled ??= new Set()
    if (this.autoPumpScheduled.has(sessionId)) return
    this.autoPumpScheduled.add(sessionId)
    this.queueWhenIdle(agent, () => {
      this.autoPumpScheduled.delete(sessionId)
      this.pumpAutoSubmit()
    })
  }

  armAutoSubmitTimeout(challengeId, delayMs = AUTO_SUBMIT_TIMEOUT_MS) {
    this.clearAutoSubmitTimeout()
    const timer = setTimeout(() => {
      this.autoSubmitTimers.delete(challengeId)
      this.failAutoSubmit(challengeId, '平台提交超时（5 分钟未返回结果）')
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.autoSubmitTimers.set(challengeId, timer)
  }

  clearAutoSubmitTimeout(challengeId) {
    if (challengeId === undefined) {
      for (const timer of this.autoSubmitTimers.values()) clearTimeout(timer)
      this.autoSubmitTimers.clear()
      return
    }
    const timer = this.autoSubmitTimers.get(challengeId)
    if (timer) clearTimeout(timer)
    this.autoSubmitTimers.delete(challengeId)
  }

  failAutoSubmit(challengeId, reason) {
    const importState = this.state?.ctfImport
    if (!importState) return
    if (importState.submittingChallengeId !== challengeId) return
    this.clearAutoSubmitTimeout(challengeId)
    importState.submittingChallengeId = null
    importState.submittingSince = null
    importState.submitQueue = (importState.submitQueue ?? []).filter(item => item.challengeId !== challengeId)
    const challenge = this.state.challenges?.[challengeId]
    if (challenge) {
      challenge.submissionStatus = 'failed'
      challenge.submissionMessage = reason
      if (challenge.status !== 'solved') challenge.status = 'candidate'
      challenge.updatedAt = nowIso()
    }
    importState.consecutiveSubmitFailures = (importState.consecutiveSubmitFailures ?? 0) + 1
    if (importState.consecutiveSubmitFailures >= 3) {
      this.state.settings.autoSubmitFlag = false
      importState.error = `连续 ${importState.consecutiveSubmitFailures} 次提交失败，已关闭自动提交。`
      this.fallbackAutoSubmitQueue('自动提交已因连续失败关闭，改为手动验证。')
    }
    importState.updatedAt = nowIso()
    this.saveState()
    if (this.state.settings.autoSubmitFlag) this.pumpAutoSubmit()
  }

  fallbackAutoSubmitQueue(reason) {
    const importState = this.state?.ctfImport
    if (!importState) return
    this.clearAutoSubmitTimeout()
    const pending = importState.submitQueue ?? []
    importState.submitQueue = []
    importState.submittingChallengeId = null
    importState.submittingSince = null
    for (const item of pending) {
      const challenge = this.state.challenges?.[item.challengeId]
      if (!challenge || challenge.status === 'solved') continue
      challenge.submissionStatus = 'failed'
      challenge.submissionMessage = reason
      challenge.status = 'candidate'
      challenge.updatedAt = nowIso()
    }
    if (importState.roles?.platform) importState.roles.platform.status = 'done'
    importState.updatedAt = nowIso()
    this.saveState()
  }

  /** 用户手动判定时打断这次自动提交。 */
  cancelAutoSubmitForChallenge(challengeId) {
    const importState = this.state?.ctfImport
    if (!importState) return false
    const wasSubmitting = importState.submittingChallengeId === challengeId
    const hadQueue = (importState.submitQueue ?? []).some(item => item.challengeId === challengeId)
    if (!wasSubmitting && !hadQueue) return false
    this.clearAutoSubmitTimeout(challengeId)
    if (wasSubmitting) {
      importState.submittingChallengeId = null
      importState.submittingSince = null
    }
    importState.submitQueue = (importState.submitQueue ?? []).filter(item => item.challengeId !== challengeId)
    importState.consecutiveSubmitFailures = 0
    importState.updatedAt = nowIso()
    this.saveState()
    return true
  }

  recordChallengeSubmission(agent, args) {
    const importState = this.state?.ctfImport
    if (!importState) throw new Error('没有进行中的实战题导入流程')
    const role = importState.roles.platform
    if (!role || role.sessionId !== agent.id) throw new Error('只有平台接入会话可以记录提交结果')
    const challengeId = String(args?.challengeId ?? '').trim()
    const challenge = this.state.challenges?.[challengeId]
    if (!challenge) throw new Error('找不到指定题目')
    if (importState.submittingChallengeId && importState.submittingChallengeId !== challengeId) {
      throw new Error('当前正在提交的是另一道题；请只回传正在提交的那道题的 challengeId')
    }
    const rawStatus = String(args?.status ?? '').toLowerCase()
    const status = ['accepted', 'success', 'ok', 'correct'].includes(rawStatus)
      ? 'accepted'
      : ['rejected', 'fail', 'failed', 'wrong', 'incorrect'].includes(rawStatus)
        ? 'rejected'
        : 'unknown'
    const message = String(args?.message ?? '').trim().slice(0, 2000)
    this.clearAutoSubmitTimeout(challengeId)
    if (importState.submittingChallengeId === challengeId) {
      importState.submittingChallengeId = null
      importState.submittingSince = null
    }
    importState.submitQueue = (importState.submitQueue ?? []).filter(item => item.challengeId !== challengeId)
    importState.updatedAt = nowIso()
    if (challenge.status === 'solved' && status !== 'accepted') {
      challenge.submissionMessage = message || challenge.submissionMessage
      this.saveState()
      return `题目 ${challenge.id} 已由用户确认解出，忽略迟到的 ${status} 结果。`
    }
    if (status === 'unknown') {
      importState.consecutiveSubmitFailures = (importState.consecutiveSubmitFailures ?? 0) + 1
      challenge.submissionStatus = 'unknown'
      challenge.submissionMessage = message || '平台返回了无法判定的结果'
      if (challenge.status !== 'solved') challenge.status = 'candidate'
      if (importState.consecutiveSubmitFailures >= 3) {
        this.state.settings.autoSubmitFlag = false
        importState.error = `连续 ${importState.consecutiveSubmitFailures} 次提交失败，已关闭自动提交。`
        this.fallbackAutoSubmitQueue('自动提交已因连续失败关闭，改为手动验证。')
      }
      this.saveState()
      if (this.state.settings.autoSubmitFlag) this.pumpAutoSubmit()
      return '已记录为 unknown；该 flag 回落到手动验证。'
    }
    importState.consecutiveSubmitFailures = 0
    challenge.submissionMessage = message
    challenge.submittedAt = nowIso()
    if (status === 'accepted') {
      challenge.submissionStatus = 'accepted'
      return this.markChallengeSolved(challenge, challenge.submittedFlag ?? challenge.candidateFlag, 'agent0')
    }
    challenge.submissionStatus = 'rejected'
    challenge.rejectedFlags ??= []
    if (challenge.submittedFlag && !challenge.rejectedFlags.includes(challenge.submittedFlag)) {
      challenge.rejectedFlags.push(challenge.submittedFlag)
    }
    challenge.status = 'solving'
    challenge.candidateFlag = null
    challenge.candidateEvidence = null
    challenge.candidateAt = null
    challenge.submittedFlag = null
    challenge.updatedAt = nowIso()
    this.saveState()
    const solver = challenge.solverSessionId ? this.ctx.agents.get(challenge.solverSessionId) : undefined
    if (solver) {
      this.followup(solver, [
        '平台判定你上报的候选 flag 错误。',
        '不要重复提交同一个 flag。请复盘已有分析，换一个此前没有尝试过的思路或方向，进一步深入探测，再上报新的候选。',
      ].join('\n'))
    }
    if (this.state.settings.autoSubmitFlag) this.pumpAutoSubmit()
    return '已记录平台拒绝，已通知解题会话继续。'
  }

  markChallengeSolved(challenge, flagInput, source = 'user') {
    const flag = String(flagInput ?? '').trim()
    if (!flag) throw new Error('flag 不能为空')
    challenge.status = 'solved'
    challenge.awaitingAttention = false
    challenge.finalFlag = flag
    challenge.solvedAt = nowIso()
    challenge.updatedAt = nowIso()
    challenge.error = null
    challenge.submissionStatus = source === 'agent0' ? 'accepted' : 'accepted'
    writeTextAtomic(path.join(challenge.absDir, '本题flag.txt'), `${flag}\n`)
    this.updateDescriptionFile(challenge)
    const importState = this.state?.ctfImport
    if (importState) {
      const wasSubmitting = importState.submittingChallengeId === challenge.id
      importState.submitQueue = (importState.submitQueue ?? []).filter(item => item.challengeId !== challenge.id)
      if (wasSubmitting) {
        importState.submittingChallengeId = null
        importState.submittingSince = null
      }
      importState.updatedAt = nowIso()
    }
    this.saveState()
    const solver = challenge.solverSessionId ? this.ctx.agents.get(challenge.solverSessionId) : undefined
    if (solver) {
      this.followup(solver, 'flag 已被平台接受，本题已解出。请完成最后的收尾：确认 `wp.md` 和 `解题脚本/` 已经写好；若还缺就补全。不要修改题目描述或状态块。')
    }
    if (this.state.settings?.autoSubmitFlag) this.pumpAutoSubmit()
    return `已标记 ${challenge.id} 为已解出（来源：${source}）。`
  }

  onAutoSubmitIdle(challengeId) {
    const importState = this.state?.ctfImport
    if (!importState) return
    if (importState.submittingChallengeId !== challengeId) {
      // 结果已经通过 ctf_challenge_submit_result 回传，只是回传时 agent0
      // 还在这一轮里运行、pump 被跳过；现在空闲了，补上队列。
      this.pumpAutoSubmit()
      return
    }
    const role = importState.roles.platform
    role.status = 'done'
    importState.updatedAt = nowIso()
    this.saveState()
    this.failAutoSubmit(challengeId, '平台会话结束但没有回传提交结果')
  }

  /** Host 重启后回收超过超时时间的“提交中”状态。 */
  recoverStaleAutoSubmit() {
    const importState = this.state?.ctfImport
    if (!importState?.submittingChallengeId) return
    const since = importState.submittingSince ? Date.parse(importState.submittingSince) : NaN
    if (Number.isFinite(since) && Date.now() - since <= AUTO_SUBMIT_TIMEOUT_MS) {
      // 进程重启后内存里的超时定时器丢了：为还没到期的提交重新武装剩余时间。
      const remaining = AUTO_SUBMIT_TIMEOUT_MS - (Date.now() - since)
      if (!this.autoSubmitTimers.has(importState.submittingChallengeId)) {
        this.armAutoSubmitTimeout(importState.submittingChallengeId, remaining)
      }
      return
    }
    this.failAutoSubmit(importState.submittingChallengeId, '平台提交超时（Host 重启后回收）')
  }

  async provideRemote(challengeId, textInput) {
    const challenge = this.state?.challenges?.[challengeId]
    if (!challenge) throw new Error('题目不存在')
    if (challenge.status === 'solved') throw new Error('本题已经解出')
    const text = String(textInput ?? '').trim()
    if (!text) throw new Error('请填写远程环境地址或说明')
    challenge.remoteText = text.slice(0, 20000)
    challenge.remoteAt = nowIso()
    challenge.status = 'solving'
    challenge.awaitingAttention = false
    challenge.error = null
    writeTextAtomic(
      path.join(challenge.absDir, '分析', '远程环境.md'),
      `# 远程环境\n\n由用户于 ${challenge.remoteAt} 提供。\n\n${challenge.remoteText}\n`,
    )
    this.saveState()
    const message = [
      '用户已经开启并提供了远程环境，请继续完成这道题。',
      '',
      '远程环境信息：',
      challenge.remoteText,
      '',
      '请结合你此前的本地分析继续；若已经解出可调用 ctf_report_flag 上报候选 flag；若仍缺信息，请在回复中说明。',
    ].join('\n')
    await this.wakeSession(challenge.solverSessionId, message)
    return this.uiState()
  }

  /**
   * 用户直接在解题会话的聊天框里回复远程地址时，同步把题目从 waiting_remote
   * 改成 solving（等价于在题目详情里点“提供远程环境”）。
   * 只认真正的用户输入（带 rpcId）；插件自己的 followup 没有 rpcId。
   */
  onSolverUserMessage(sessionId, message) {
    if (!this.state || !sessionId) return
    const role = this.roleFor(sessionId)
    if (!role || role.kind !== 'challenge-solver') return
    const challenge = this.state.challenges?.[role.challengeId]
    if (!challenge || challenge.status !== 'waiting_remote') return
    if (!message?.source?.rpcId) return
    const text = Array.isArray(message.content)
      ? message.content.filter(part => part?.type === 'text').map(part => part.text).join('\n').trim()
      : String(message.content ?? '').trim()
    if (!text) return
    challenge.remoteText = text.slice(0, 20000)
    challenge.remoteAt = nowIso()
    challenge.status = 'solving'
    challenge.awaitingAttention = false
    challenge.error = null
    challenge.updatedAt = nowIso()
    writeTextAtomic(
      path.join(challenge.absDir, '分析', '远程环境.md'),
      `# 远程环境\n\n由用户于 ${challenge.remoteAt} 在解题会话中提供。\n\n${challenge.remoteText}\n`,
    )
    this.saveState()
  }

  async verifyFlag({ challengeId, verdict }) {
    const challenge = this.state?.challenges?.[challengeId]
    if (!challenge) throw new Error('题目不存在')
    if (!['correct', 'incorrect'].includes(verdict)) throw new Error('未知的验证结果')
    if (challenge.status !== 'candidate' || !challenge.candidateFlag) {
      throw new Error('当前没有等待验证的候选 flag')
    }
    const interrupted = this.cancelAutoSubmitForChallenge(challengeId)
    const candidate = challenge.candidateFlag
    if (verdict === 'incorrect') {
      challenge.rejectedFlags ??= []
      if (!challenge.rejectedFlags.includes(candidate)) challenge.rejectedFlags.push(candidate)
      challenge.status = 'solving'
      challenge.awaitingAttention = false
      challenge.candidateFlag = null
      challenge.candidateEvidence = null
      challenge.candidateAt = null
      challenge.submittedFlag = null
      challenge.submissionStatus = interrupted ? 'failed' : null
      challenge.submissionMessage = interrupted ? '用户手动判定，已打断自动提交。' : null
      challenge.updatedAt = nowIso()
      challenge.error = null
      this.saveState()
      const message = [
        '用户已经把上一个候选 flag 提交到平台验证，结果是“不正确”。',
        `错误的候选 flag：${candidate}`,
        '请继续解题。不要再次上报这个 flag；如果找到新的候选，请重新调用 ctf_report_flag。',
      ].join('\n')
      await this.wakeSession(challenge.solverSessionId, message)
      return this.uiState()
    }
    if (interrupted) challenge.submissionMessage = '用户手动判定，已打断自动提交。'
    this.markChallengeSolved(challenge, candidate, 'user')
    return this.uiState()
  }

  // ---------------------------------------------------------------------
  // Theory board
  // ---------------------------------------------------------------------

  theoryQuestionsForRole(role) {
    const lookup = new Map((this.state.theory.questions ?? []).map(question => [question.id, question]))
    return (role.qids ?? []).map(id => lookup.get(id)).filter(Boolean)
  }

  buildTheoryPlatformPrompt(theory, password) {
    const theoryDir = this.theoryDir()
    return [
      '你是 DSH CTF 理论题流程的“平台接入”会话（agent0）。',
      '你要自行适配比赛平台：使用你可用的浏览器、HTTP、shell、文件等工具，不要等待别人提供固定接口适配器。',
      '',
      `平台 URL：${theory.platform.url}`,
      `账号：${theory.platform.account}`,
      `密码：${password}`,
      '',
      '本轮任务：',
      '1. 打开平台并登录。你可以观察页面和网络请求，自行识别登录接口和会话凭据。若平台要求验证码、扫码或二次验证，按平台提示处理；必要时使用 ask_user_question 请用户完成一次人工步骤。',
      '2. 登录后找出当前账号可见的比赛。不要上来就问我要参加哪一场：如果只有一个进行中的比赛，直接使用它；如果有多个进行中的比赛，先用 ask_user_question 列出它们让我选。不要拉取显然已结束的旧比赛。',
      '3. 读取该比赛的全部题目，不要只给摘要。把题目内容完整写进下面工具的参数。',
      `4. 把可重放的会话凭据、Cookie 或 token 保存到 \`${path.join(theoryDir, '平台凭据.json')}\`（建议 chmod 600）。不要在给人看的文档里写密码。写一份 \`${path.join(theoryDir, '平台接口说明.md')}\`，说明：平台地址、登录请求、比赛/题目读取接口、提交答案接口、额外会改变平台状态的写接口。`,
      `5. 下载题目附件（如果有）到 \`${path.join(theoryDir, '题目资料')}\` 下，并在 questions 的 attachmentPaths 中写绝对路径。`,
      '6. 调用一次 `ctf_theory_publish_questions`，questions 数组中每道题包含：id（平台题号）、title、prompt（完整题干，含选项）、answerFormat、points、attachmentPaths。工具会返回内部题号。',
      '7. 工具成功后简短说明你拉取了多少题并结束本轮。',
      `- ${NO_SLEEP_RULE}`,
      '',
      '重要限制：',
      '- 这一轮只做只读拉题，绝对不要调用平台的提交答案、开始靶机等写接口。',
      '- 你可以联网查资料，但正确第一。不要编造没有看到的题目。',
      '- 不要修改 `题目描述.md` 或写入任何答案；后续裁决完成后我会再次唤醒你，由你提交最终答案。',
      '- 当前工作目录是理论题工作区；所有文件操作都放在这个工作区里。',
    ].join('\n')
  }

  async startTheory(input) {
    this.assertInitialized()
    if (this.state.theory) throw new Error('理论题流程已经开始；一期 CTF 只保留一个理论题流程')
    const url = String(input?.url ?? '').trim()
    const account = String(input?.account ?? '').trim()
    const password = String(input?.password ?? '')
    if (!url || !account || !password) throw new Error('平台地址、账号和密码不能为空')
    let normalizedUrl
    try {
      const parsed = new URL(url)
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('unsupported')
      normalizedUrl = parsed.href
    } catch {
      throw new Error('平台地址必须是有效的 http/https URL')
    }
    writeJsonAtomic(
      path.join(this.root, '.ctf', 'secrets', 'theory.json'),
      { url: normalizedUrl, account, password },
      0o600,
    )
    const theory = {
      phase: 'platform',
      platform: { url: normalizedUrl, account },
      createdAt: nowIso(),
      updatedAt: nowIso(),
      roles: {},
      questions: [],
      answers: {},
      decisions: {},
      submissions: {},
      error: null,
      submissionStarted: false,
      judgeQueue: [],
      judgeActive: [],
      judgeRunSeq: 0,
    }
    const sessionId = crypto.randomUUID()
    theory.roles.platform = {
      sessionId,
      label: '平台接入',
      title: '理论题 · 平台接入',
      status: 'pending',
    }
    this.state.theory = theory
    this.assignRole(sessionId, { kind: 'theory-platform', label: '平台接入' })
    this.saveState()
    void this.startTheoryPlatformSession(password).catch(error => {
      this.failTheory(`平台接入会话启动失败：${error?.message ?? String(error)}`)
    })
    return this.uiState()
  }

  async startTheoryPlatformSession(password) {
    const theory = this.state?.theory
    if (!theory) return
    const role = theory.roles.platform
    const agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.theory, role.title)
    role.status = 'running'
    theory.phase = 'platform'
    this.saveState()
    this.followup(agent, this.buildTheoryPlatformPrompt(theory, password))
    this.queueWhenIdle(agent, () => this.onTheoryPlatformIdle())
  }

  async restartTheoryPlatformSession() {
    const theory = this.state?.theory
    if (!theory) return
    if ((theory.questions?.length ?? 0) > 0) throw new Error('题目已经发布，不能重建平台接入会话')
    const oldRole = theory.roles?.platform
    if (oldRole?.sessionId) {
      if (this.agentRunning(oldRole.sessionId)) throw new Error('平台接入会话仍在运行')
      try {
        await this.ctx.workspaceRegistry.archiveSession(oldRole.sessionId)
      } catch (error) {
        this.log('could not archive failed platform session', oldRole.sessionId, error)
      }
      delete this.state.sessionRoles[oldRole.sessionId]
    }
    const credentials = readJsonOrUndefined(path.join(this.root, '.ctf', 'secrets', 'theory.json'))
    const password = String(credentials?.password ?? '')
    if (!password) throw new Error('找不到平台登录密码，无法重新开始平台接入')
    const sessionId = crypto.randomUUID()
    theory.roles ??= {}
    theory.roles.platform = {
      ...(oldRole ?? {}),
      sessionId,
      label: oldRole?.label ?? '平台接入',
      title: oldRole?.title ?? '理论题 · 平台接入',
      status: 'pending',
    }
    this.assignRole(sessionId, { kind: 'theory-platform', label: '平台接入' })
    theory.phase = 'platform'
    theory.error = null
    theory.updatedAt = nowIso()
    this.saveState()
    await this.startTheoryPlatformSession(password)
  }

  onTheoryPlatformIdle() {
    const theory = this.state?.theory
    if (!theory) return
    const role = theory.roles.platform
    if (theory.phase === 'platform' && (theory.questions?.length ?? 0) === 0) {
      role.status = 'incomplete'
      this.failTheory('平台接入会话已结束，但没有通过 ctf_theory_publish_questions 提交题目。请打开“平台接入”会话查看并继续。')
    } else if (theory.phase === 'solving') {
      role.status = 'done'
      this.saveState()
    }
  }

  failTheory(message) {
    const theory = this.state?.theory
    if (!theory) return
    theory.error = message
    theory.updatedAt = nowIso()
    if (theory.phase === 'solving' || theory.phase === 'judging' || theory.phase === 'submitting' || theory.phase === 'platform') {
      theory.phase = 'needs_review'
    }
    this.saveState()
  }

  publishTheoryQuestions(agent, args) {
    const theory = this.state?.theory
    if (!theory) throw new Error('理论题流程尚未开始')
    if (theory.phase !== 'platform') throw new Error('题目已经发布；不能重复发布。')
    const rawQuestions = Array.isArray(args?.questions) ? args.questions : []
    if (rawQuestions.length === 0) throw new Error('questions 不能为空')
    const questions = []
    for (const [index, raw] of rawQuestions.entries()) {
      if (!raw || typeof raw !== 'object') continue
      const sourceId = String(raw.id ?? raw.questionId ?? '').trim()
      const title = String(raw.title ?? raw.name ?? '').trim()
      const prompt = String(raw.prompt ?? raw.content ?? raw.description ?? '').trim()
      if (!sourceId || !title || !prompt) {
        throw new Error(`第 ${index + 1} 道题缺少 id、title 或 prompt`)
      }
      const id = `q${String(questions.length + 1).padStart(3, '0')}`
      const qdir = ensureDir(path.join(this.theoryDir(), '题目', id))
      const attachmentPaths = Array.isArray(raw.attachmentPaths) ? raw.attachmentPaths.map(String) : []
      const answerFormat = raw.answerFormat == null ? '' : String(raw.answerFormat)
      const points = typeof raw.points === 'number' && Number.isFinite(raw.points) ? raw.points : null
      const question = {
        id,
        platformId: sourceId,
        title,
        prompt,
        answerFormat,
        points,
        attachmentPaths,
      }
      const doc = [
        `# ${title}`,
        '',
        `- 内部题号：${id}`,
        `- 平台题号：${sourceId}`,
        ...(answerFormat ? [`- 作答格式：${answerFormat}`] : []),
        ...(points !== null ? [`- 分值：${points}`] : []),
        '',
        '## 题目',
        '',
        prompt,
        ...(attachmentPaths.length ? ['', '## 附件路径', '', ...attachmentPaths.map(p => `- ${p}`)] : []),
        '',
      ].join('\n')
      writeTextAtomic(path.join(qdir, '题目.md'), doc)
      questions.push(question)
    }
    if (questions.length === 0) throw new Error('没有有效的题目')
    theory.questions = questions
    theory.phase = 'solving'
    theory.publishedAt = nowIso()
    theory.error = null
    this.saveState()
    this.queueWhenIdle(agent, () => this.startTheorySolvers())
    return JSON.stringify({
      accepted: true,
      count: questions.length,
      questions: questions.map(question => ({ id: question.id, platformId: question.platformId, title: question.title })),
    })
  }

  buildTheorySolverPrompt(roleKey, role) {
    const label = role.label
    const ids = role.qids
    const lines = [
      `你是 DSH 理论题的独立作答会话：${label}。`,
      `理论题工作区目录：${this.theoryDir()}`,
      '',
      `你负责的题目（共 ${ids.length} 道）：${ids.join('、')}`,
      '',
      '作答要求：',
      '- 按小批处理：用 ctf_theory_question_batch 一次取 5 道（最多 8 道），判断完后用 ctf_theory_answer_many 一次提交这 5 道，再继续下一批。不要一次取完所有题。',
      '- 每道题只提交一次；已记录的答案不会重复覆盖。若某批部分失败，只补交未成功的题，可用 ctf_theory_answer 单题补交。',
      '- 允许联网搜索、查资料和本地验证，以正确为第一标准；但能确定就及时提交，不要对同一题反复搜索。',
      `- ${NO_SLEEP_RULE}`,
      '- 你是独立作答通道：不要登录或操作比赛平台，不要提交答案；不要读取或查看其他作答通道的结果。',
      '- ctf_theory_answer_many 的每项包含 questionId、answer、reasoning、confidence（0 到 1 的数字）；提交成功后该题就算完成，无论后面发生什么都不会丢。',
      '- confidence 要认真标定：完全确定填 0.95 以上；有疑虑填 0.8 以下。三份答案一致但最低置信度低于 0.9 时，会被送裁决会话复核。',
      '- 即使不确定也要提交你最好的答案并说明不确定性，不能遗漏任何分配给你的题。',
      '- 如果作答工具返回错误，不要检查插件源码、DSH 安装目录或自己修插件；只需简短报告错误并结束本轮，插件会处理。',
      '- 全部题目提交完后结束本轮。不要自己输出最终提交结论。',
    ]
    return lines.join('\n')
  }

  async startTheorySolvers() {
    const theory = this.state?.theory
    if (!theory || theory.phase !== 'solving' || theory.roles.full) return
    const questions = theory.questions
    const total = questions.length
    const sizes = [Math.ceil(total / 3), Math.floor(total / 3), Math.floor(total / 3)]
    // For counts that do not split exactly, earlier groups take the remainder.
    let remaining = total
    for (let n = 0; n < 3; n += 1) {
      if (n === 2) sizes[n] = remaining
      else {
        sizes[n] = Math.ceil(remaining / (3 - n))
        remaining -= sizes[n]
      }
    }
    const blocks = []
    let cursor = 0
    for (let n = 0; n < 3; n += 1) {
      blocks.push(questions.slice(cursor, cursor + sizes[n]).map(question => question.id))
      cursor += sizes[n]
    }
    const groupDefs = [
      { key: 'part1', name: 'A', blockIndexes: [0, 1] },
      { key: 'part2', name: 'B', blockIndexes: [1, 2] },
      { key: 'part3', name: 'C', blockIndexes: [2, 0] },
    ]
    const groups = []
    for (const definition of groupDefs) {
      const wanted = new Set(definition.blockIndexes.flatMap(index => blocks[index]))
      const qids = questions.filter(question => wanted.has(question.id)).map(question => question.id)
      if (qids.length) {
        groups.push({
          key: definition.key,
          qids,
          label: `分段作答 ${definition.name}`,
          title: `理论题 · 分段作答 ${definition.name}`,
        })
      }
    }
    const roleDefs = [
      { key: 'full', qids: questions.map(question => question.id), label: '全卷作答', title: '理论题 · 全卷作答' },
      ...groups,
    ]
    for (const definition of roleDefs) {
      const sessionId = crypto.randomUUID()
      theory.roles[definition.key] = {
        sessionId,
        qids: definition.qids,
        label: definition.label,
        title: definition.title,
        status: 'pending',
        tries: 0,
      }
      this.assignRole(sessionId, { kind: 'theory-solver', roleKey: definition.key, label: definition.label })
    }
    this.saveState()
    for (const definition of roleDefs) {
      const role = theory.roles[definition.key]
      try {
        const agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.theory, role.title)
        role.status = 'running'
        this.saveState()
        this.followup(agent, this.buildTheorySolverPrompt(definition.key, role))
        this.queueWhenIdle(agent, () => this.onTheorySolverIdle(definition.key))
      } catch (error) {
        role.status = 'incomplete'
        this.noteTheoryError(`创建作答会话 ${role.label} 失败：${error?.message ?? String(error)}`)
      }
    }
  }

  validateTheoryAnswer(agentId, roleKey, raw) {
    const theory = this.state?.theory
    if (!theory || !['solving', 'judging', 'needs_review'].includes(theory.phase)) {
      throw new Error('理论题当前不在作答阶段')
    }
    const role = theory.roles?.[roleKey]
    if (!role) throw new Error('作答角色不存在')
    const key = String(raw?.questionId ?? '').trim()
    const question = (theory.questions ?? []).find(item => item.id === key || item.platformId === key)
    if (!question) throw new Error('找不到指定题目')
    if (!role.qids.includes(question.id)) {
      throw new Error('这道题不在此作答会话的分配范围内。请只提交分配给你的题目。')
    }
    if (role.sessionId !== agentId) throw new Error('作答会话与角色不匹配')
    const answer = String(raw?.answer ?? '').trim()
    if (!answer) throw new Error('answer 不能为空')
    const reasoning = String(raw?.reasoning ?? '').trim()
    const confidence = typeof raw?.confidence === 'number' && Number.isFinite(raw.confidence)
      ? Math.max(0, Math.min(1, raw.confidence))
      : null
    return {
      role,
      question,
      record: {
        answer,
        reasoning: reasoning.slice(0, 30000),
        confidence,
        at: nowIso(),
      },
    }
  }

  storeTheoryAnswer(roleKey, validated) {
    const theory = this.state?.theory
    if (!theory) throw new Error('理论题流程尚未开始')
    const { question, record } = validated
    theory.answers ??= {}
    if (theory.answers[question.id]?.[roleKey]) return false
    theory.answers[question.id] ??= {}
    theory.answers[question.id][roleKey] = record
    return true
  }

  async recordTheoryAnswer(agentId, roleKey, args) {
    const validated = this.validateTheoryAnswer(agentId, roleKey, args)
    if (!this.storeTheoryAnswer(roleKey, validated)) {
      return `${validated.question.id} 的答案已经记录，无需重复提交。`
    }
    this.saveState()
    await this.advanceTheoryFlow()
    return `已记录 ${validated.question.id} 的答案（${validated.role.label}）。`
  }

  async recordTheoryAnswers(agentId, roleKey, args) {
    const list = Array.isArray(args?.answers) ? args.answers : []
    if (!list.length) throw new Error('answers 不能为空')
    if (list.length > 12) throw new Error('一次最多提交 12 道题')
    const accepted = []
    const skipped = []
    const errors = []
    for (const [index, raw] of list.entries()) {
      try {
        const validated = this.validateTheoryAnswer(agentId, roleKey, raw)
        if (this.storeTheoryAnswer(roleKey, validated)) accepted.push(validated.question.id)
        else skipped.push(validated.question.id)
      } catch (error) {
        errors.push(`第 ${index + 1} 项：${error?.message ?? String(error)}`)
      }
    }
    if (accepted.length) {
      this.saveState()
      await this.advanceTheoryFlow()
    }
    return JSON.stringify({
      accepted: accepted.length,
      questionIds: accepted,
      skipped: skipped.length,
      skippedQuestionIds: skipped,
      errors,
    })
  }

  theoryQuestionBatch(agentId, roleKey, args) {
    const theory = this.state?.theory
    if (!theory || !['solving', 'judging', 'needs_review'].includes(theory.phase)) {
      throw new Error('理论题当前不在作答阶段')
    }
    const role = theory.roles?.[roleKey]
    if (!role || role.sessionId !== agentId) throw new Error('作答会话与角色不匹配')
    const requested = Array.isArray(args?.questionIds) ? args.questionIds : []
    const ids = [...new Set(requested.map(value => String(value).trim()).filter(Boolean))]
    if (!ids.length) throw new Error('questionIds 不能为空')
    if (ids.length > 8) throw new Error('一次最多领取 8 道题，建议每批 5 道')
    const blocks = []
    for (const key of ids) {
      const question = theory.questions.find(item => item.id === key || item.platformId === key)
      if (!question) throw new Error(`找不到题目：${key}`)
      if (!role.qids.includes(question.id)) {
        throw new Error(`题目 ${question.id} 不在此作答会话的分配范围内`)
      }
      const lines = [
        `【${question.id}】${question.title}`,
        ...(question.answerFormat ? [`作答格式：${question.answerFormat}`] : []),
        ...(question.points !== null && question.points !== undefined ? [`分值：${question.points}`] : []),
        `题目文件：${path.join(this.theoryDir(), '题目', question.id, '题目.md')}`,
        '',
        question.prompt,
      ]
      if (question.attachmentPaths?.length) {
        lines.push('', '附件路径：', ...question.attachmentPaths.map(item => `- ${item}`))
      }
      blocks.push(lines.join('\n'))
    }
    return [
      `本批 ${blocks.length} 道题。读完后请用 ctf_theory_answer_many 一次提交本批全部答案。`,
      '',
      blocks.join('\n\n---\n\n'),
    ].join('\n')
  }

  async recoverStalledTheorySolvers() {
    const theory = this.state?.theory
    if (!theory) return
    const solverEntries = Object.entries(theory.roles ?? {})
      .filter(([key, role]) => key !== 'judge' && role?.qids?.length)
    if (!solverEntries.length) return
    for (const [, role] of solverEntries) {
      const agent = role.sessionId ? this.ctx.agents.get(role.sessionId) : undefined
      if (agent && agent.status === 'running') {
        try { agent.cancel({ kind: 'user' }) } catch (error) { this.log('cancel stalled solver failed', error) }
        try { await agent.whenIdle() } catch { /* ignore cancellation errors */ }
      }
    }
    for (const [, role] of solverEntries) {
      if (!role.sessionId) continue
      try { await this.ctx.workspaceRegistry.archiveSession(role.sessionId) } catch (error) {
        this.log('could not archive failed solver session', role.sessionId, error)
      }
      delete this.state.sessionRoles[role.sessionId]
    }
    theory.phase = 'solving'
    theory.error = null
    theory.updatedAt = nowIso()
    for (const [key, role] of solverEntries) {
      role.sessionId = crypto.randomUUID()
      role.status = 'pending'
      role.tries = 0
      this.assignRole(role.sessionId, { kind: 'theory-solver', roleKey: key, label: role.label })
    }
    this.saveState()
    this.solverRecoveryNeeded = false
    for (const [key, role] of solverEntries) {
      try {
        const agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.theory, role.title)
        role.status = 'running'
        this.saveState()
        this.followup(agent, this.buildTheorySolverPrompt(key, role))
        this.queueWhenIdle(agent, () => this.onTheorySolverIdle(key))
      } catch (error) {
        role.status = 'incomplete'
        this.noteTheoryError(`重新创建作答会话 ${role.label} 失败：${error?.message ?? String(error)}`)
      }
    }
  }

  async onTheorySolverIdle(roleKey) {
    const theory = this.state?.theory
    if (!theory || !['solving', 'judging', 'needs_review'].includes(theory.phase)) return
    const role = theory.roles?.[roleKey]
    if (!role || role.status === 'done') return
    const missing = role.qids.filter(qid => !theory.answers?.[qid]?.[roleKey]?.answer)
    if (missing.length) {
      if ((role.tries ?? 0) < 2) {
        role.tries = (role.tries ?? 0) + 1
        role.status = 'fixing'
        this.saveState()
        const agent = this.ctx.agents.get(role.sessionId)
        if (!agent) {
          role.status = 'incomplete'
          this.noteTheoryError(`${role.label} 会话不可用，无法补交缺少的答案。`)
          await this.advanceTheoryFlow()
          return
        }
        this.followup(agent, [
          `你还有题目没有通过 ctf_theory_answer 或 ctf_theory_answer_many 提交结构化答案：${missing.join('、')}。`,
          '请用 ctf_theory_question_batch 每次取几题，再用 ctf_theory_answer_many 补交。每道题都必须有 answer 字段。不要只写在普通回复里。',
        ].join('\n'))
        this.queueWhenIdle(agent, () => this.onTheorySolverIdle(roleKey))
        return
      }
      role.status = 'incomplete'
      this.noteTheoryError(`${role.label} 仍未补齐所有题目的结构化答案（缺少 ${missing.join('、')}）。请打开该会话查看。`)
      await this.advanceTheoryFlow()
      return
    }
    role.status = 'done'
    this.saveState()
    await this.advanceTheoryFlow()
  }

  noteTheoryError(message) {
    const theory = this.state?.theory
    if (!theory) return
    theory.error = message
    theory.updatedAt = nowIso()
    this.saveState()
  }

  theoryAnswerText(value) {
    return String(value ?? '').replace(/\r\n/g, '\n').trim().replace(/[ \t]+/g, ' ')
  }

  theoryVotesForQuestion(questionId) {
    const theory = this.state?.theory
    if (!theory) return []
    const answers = theory.answers?.[questionId] ?? {}
    const votes = []
    if (answers.full?.answer) {
      votes.push({ roleKey: 'full', label: theory.roles?.full?.label ?? '全卷作答', ...answers.full })
    }
    for (const [key, role] of Object.entries(theory.roles ?? {})) {
      if (!/^part\d+$/.test(key) || !role?.qids?.includes(questionId)) continue
      const answer = answers[key]
      if (answer?.answer) votes.push({ roleKey: key, label: role.label ?? key, ...answer })
    }
    return votes
  }

  theoryReviewTypeForQuestion(questionId) {
    const votes = this.theoryVotesForQuestion(questionId)
    if (!votes.length) return 'disagreement'
    const first = this.theoryAnswerText(votes[0].answer)
    return votes.every(vote => this.theoryAnswerText(vote.answer) === first)
      ? 'low-confidence-consensus'
      : 'disagreement'
  }

  judgeResearchBudgetFor(questionIds) {
    const total = questionIds.reduce((sum, id) =>
      sum + (this.theoryReviewTypeForQuestion(id) === 'disagreement' ? 4 : 2), 0)
    return Math.max(2, Math.min(24, total))
  }

  /**
   * "Find differences": identical independent answers are adopted directly.
   * Only questions whose two answers disagree are sent to the single judge
   * session. Returns the still-undecided question ids.
   */
  ensureTheoryConsensusDecisions() {
    const theory = this.state.theory
    theory.decisions ??= {}
    theory.judgeQueue ??= []
    theory.judgeActive ??= []
    const queued = new Set(theory.judgeQueue)
    const active = new Set(theory.judgeActive)
    for (const question of theory.questions) {
      if (theory.decisions[question.id]?.answer) continue
      const partKeys = Object.keys(theory.roles ?? {})
        .filter(key => /^part\d+$/.test(key) && theory.roles[key]?.qids?.includes(question.id))
      if (!partKeys.length) continue
      const expected = 1 + partKeys.length
      const votes = this.theoryVotesForQuestion(question.id)
      if (votes.length < expected) continue
      const texts = votes.map(vote => this.theoryAnswerText(vote.answer))
      const unanimous = texts.every(text => text === texts[0])
      const minConfidence = Math.min(...votes.map(vote =>
        typeof vote.confidence === 'number' && Number.isFinite(vote.confidence) ? vote.confidence : 0))
      if (unanimous && minConfidence >= THEORY_CONSENSUS_AUDIT_CONFIDENCE) {
        theory.decisions[question.id] = {
          answer: String(votes[0].answer).trim(),
          reason: `全卷与分段的 ${votes.length} 份独立答案一致，最低置信度 ${minConfidence.toFixed(2)}，自动采用。`,
          confidence: minConfidence,
          by: 'consensus',
          at: nowIso(),
        }
        continue
      }
      if (!active.has(question.id) && !queued.has(question.id)) {
        theory.judgeQueue.push(question.id)
        queued.add(question.id)
      }
    }
    theory.judgeQueue = theory.judgeQueue.filter(id => !theory.decisions[id]?.answer)
    return theory.questions
      .map(question => question.id)
      .filter(id => !theory.decisions[id]?.answer)
  }

  writeTheoryAdjudicationInput(onlyIds = null, fileName = '待裁决.json') {
    const theory = this.state.theory
    const wanted = onlyIds ? new Set(onlyIds) : null
    const questions = []
    for (const question of theory.questions) {
      if (wanted && !wanted.has(question.id)) continue
      const votes = this.theoryVotesForQuestion(question.id)
      const answers = votes.map(vote => ({
        roleKey: vote.roleKey,
        source: vote.label,
        answer: vote.answer,
        reasoning: vote.reasoning,
        confidence: vote.confidence,
        at: vote.at,
      }))
      const minConfidence = votes.length
        ? Math.min(...votes.map(vote =>
          typeof vote.confidence === 'number' && Number.isFinite(vote.confidence) ? vote.confidence : 0))
        : null
      questions.push({
        id: question.id,
        platformId: question.platformId,
        title: question.title,
        prompt: question.prompt,
        answerFormat: question.answerFormat,
        reviewType: this.theoryReviewTypeForQuestion(question.id),
        minConfidence,
        answers,
      })
    }
    const file = path.join(this.theoryDir(), '裁决', fileName)
    writeJsonAtomic(file, { generatedAt: nowIso(), questions })
    return file
  }

  buildTheoryJudgePrompt(inputFile, count = 0) {
    return [
      '你是 DSH 理论题的裁决会话（agent4）。',
      '',
      `请读取：${inputFile}`,
      `这里列出了 ${count} 道需要复核的题。每题有全卷 + 两个分段的 3 份作答：reviewType 为 disagreement 表示答案不一致；low-confidence-consensus 表示三份一致，但最低置信度低于 0.9。`,
      '',
      '请：',
      '- 对 disagreement：对比三份答案、理由和置信度，找出分歧并判断。',
      '- 对 low-confidence-consensus：不要直接同意三份相同答案。先根据题干独立判断，再对照三份答案和理由，确认它是否真的正确。',
      '- reason 必须写清依据：优先给出题目原文、权威题库或官方教材出处；没有权威来源时也要逐项说明选项为什么对或错。',
      '- 每确定一题就立即调用 ctf_theory_judge（questionId、answer、reason、confidence）；不要等全部题查完才记录。',
      '- 检索预算：disagreement 每题最多查证约 4 次；low-confidence-consensus 每题最多约 2 次（web_search、web_fetch、bash、cua_* 合计）。预算用完后必须停止查证，立即根据已有证据记录判断。',
      '- confidence 低于 0.8 时不能直接记录：必须先用 ask_user_question 把候选答案和依据交给用户确认，再调用 ctf_theory_judge 且传 confirmedByUser:true。',
      '- 不要登录或操作比赛平台；不要提交；不要修改题目快照。',
      '- 不要派生子 agent、不要创建任务树或工作流；聚焦逐题判断。',
      `- ${NO_SLEEP_RULE}`,
      '- 全部题都有记录后结束本轮。',
    ].join('\n')
  }

  async advanceTheoryFlow() {
    const theory = this.state?.theory
    if (!theory) return
    if (!['solving', 'judging', 'needs_review'].includes(theory.phase)) return
    this.ensureTheoryConsensusDecisions()
    const solverEntries = Object.entries(theory.roles ?? {})
      .filter(([key, role]) => key !== 'judge' && role?.qids?.length)
    const solverRunning = solverEntries.some(([, role]) => this.agentRunning(role.sessionId))
    const allSolversDone = solverEntries.length > 0 && solverEntries.every(([, role]) => role.status === 'done')
    const solversSettled = solverEntries.length > 0 &&
      !solverRunning &&
      solverEntries.every(([, role]) => ['done', 'incomplete'].includes(role.status))
    const judge = theory.roles?.judge
    const judgeRunning = Boolean(judge && (this.agentRunning(judge.sessionId) || judge.status === 'running'))

    if ((theory.judgeActive ?? []).length) {
      if (allSolversDone) theory.phase = judge?.status === 'incomplete' ? 'needs_review' : 'judging'
      this.saveState()
      return
    }
    if ((theory.judgeQueue ?? []).length && !judgeRunning) {
      // 只要裁决开始，phase 必须是 judging：否则 ctf_theory_judge 和 onTheoryJudgeIdle 都会拒绝执行。
      theory.phase = 'judging'
      this.saveState()
      await this.startNextTheoryJudgeRun()
      return
    }
    if (judgeRunning) {
      if (allSolversDone || theory.phase === 'needs_review') theory.phase = 'judging'
      this.saveState()
      return
    }
    if (allSolversDone) {
      const missing = theory.questions.filter(q => !theory.decisions?.[q.id]?.answer)
      if (!missing.length) {
        await this.startTheorySubmission()
        return
      }
      theory.phase = 'needs_review'
      this.noteTheoryError(`仍有 ${missing.length} 道题缺少可裁决的成对答案：${missing.map(q => q.id).join('、')}`)
      return
    }
    if (solversSettled) {
      theory.phase = 'needs_review'
      this.saveState()
      return
    }
    if (theory.phase === 'judging' || theory.phase === 'needs_review') theory.phase = 'solving'
    this.saveState()
  }

  async startNextTheoryJudgeRun() {
    const theory = this.state?.theory
    if (!theory) return
    theory.judgeQueue ??= []
    theory.judgeActive ??= []
    if (theory.judgeActive.length || theory.judgeQueue.length === 0) return
    const batch = theory.judgeQueue.splice(0)
    theory.judgeRunSeq = (theory.judgeRunSeq ?? 0) + 1
    const runSeq = theory.judgeRunSeq
    theory.judgeActive = [...batch]
    let judge = theory.roles.judge
    if (!judge) {
      const sessionId = crypto.randomUUID()
      judge = {
        sessionId,
        qids: [...batch],
        label: '裁决',
        title: '理论题 · 裁决',
        status: 'pending',
        tries: 0,
      }
      theory.roles.judge = judge
      this.assignRole(sessionId, { kind: 'theory-judge', label: '裁决', qids: [...batch] })
    } else {
      judge.qids = [...batch]
      judge.status = 'pending'
      judge.tries = 0
      this.assignRole(judge.sessionId, { kind: 'theory-judge', label: '裁决', qids: [...batch] })
    }
    theory.error = null
    theory.updatedAt = nowIso()
    this.judgeResearchBudget.set(judge.sessionId, this.judgeResearchBudgetFor(batch))
    const inputFile = this.writeTheoryAdjudicationInput(batch, `待裁决-复核-${runSeq}.json`)
    this.saveState()
    try {
      const agent = await this.ensureAgentSession(judge.sessionId, this.state.workspaceIds.theory, judge.title)
      judge.status = 'running'
      this.saveState()
      this.followup(agent, this.buildTheoryJudgePrompt(inputFile, batch.length))
      this.queueWhenIdle(agent, () => this.onTheoryJudgeIdle())
    } catch (error) {
      theory.judgeActive = []
      theory.judgeQueue = [...batch, ...theory.judgeQueue]
      this.failTheory(`创建或唤醒裁决会话失败：${error?.message ?? String(error)}`)
    }
  }

  recordTheoryJudge(args, agentId) {
    const theory = this.state?.theory
    if (!theory || !['solving', 'judging'].includes(theory.phase)) {
      throw new Error('当前不在裁决阶段')
    }
    const key = String(args?.questionId ?? '').trim()
    const question = theory.questions.find(item => item.id === key || item.platformId === key)
    if (!question) throw new Error('找不到指定题目')
    if (agentId) {
      const current = theory.roles.judge
      if (!current || current.sessionId !== agentId) throw new Error('只有当前裁决会话可以记录裁决')
      if (Array.isArray(current.qids) && !current.qids.includes(question.id)) {
        throw new Error('这道题不在当前待裁决的分歧题中')
      }
    }
    const answer = String(args?.answer ?? '').trim()
    if (!answer) throw new Error('answer 不能为空')
    const reason = String(args?.reason ?? '').trim()
    if (!reason) throw new Error('reason 不能为空，必须说明判断依据')
    const confidence = typeof args?.confidence === 'number' && Number.isFinite(args.confidence)
      ? Math.max(0, Math.min(1, args.confidence))
      : null
    if (confidence === null) {
      throw new Error('必须填写 0 到 1 的 confidence')
    }
    if (confidence < THEORY_JUDGE_CONFIRM_CONFIDENCE && args?.confirmedByUser !== true) {
      throw new Error('该判断的 confidence 低于 0.8。请先用 ask_user_question 把候选答案和依据交给用户确认，再用 confirmedByUser: true 重新调用 ctf_theory_judge。')
    }
    theory.decisions[question.id] = {
      answer,
      reason: reason.slice(0, 30000),
      confidence,
      by: 'agent4',
      confirmedByUser: args?.confirmedByUser === true,
      at: nowIso(),
    }
    this.saveState()
    return `已记录 ${question.id} 的裁决。`
  }

  async onTheoryJudgeIdle() {
    const theory = this.state?.theory
    if (!theory || !['solving', 'judging'].includes(theory.phase)) return
    const role = theory.roles.judge
    if (!role) return
    const active = [...(theory.judgeActive ?? [])]
    if (!active.length) {
      role.status = 'idle'
      this.saveState()
      await this.advanceTheoryFlow()
      return
    }
    const missing = active.filter(id => !theory.decisions?.[id]?.answer)
    if (!missing.length) {
      theory.judgeActive = []
      role.status = 'idle'
      role.tries = 0
      this.saveState()
      await this.advanceTheoryFlow()
      return
    }
    if ((role.tries ?? 0) < 2) {
      role.tries = (role.tries ?? 0) + 1
      role.status = 'fixing'
      role.qids = [...missing]
      theory.judgeActive = [...missing]
      this.judgeResearchBudget.set(role.sessionId, this.judgeResearchBudgetFor(missing))
      this.saveState()
      const agent = this.ctx.agents.get(role.sessionId)
      if (!agent) {
        this.failTheory('裁决会话不可用，无法补交分歧题的裁决。')
        return
      }
      this.followup(agent, `还有这些分歧题没有通过 ctf_theory_judge 记录结果：${missing.join('、')}。请根据已有证据逐题判断并立即记录；不要再大量搜索；无法判断时先用 ask_user_question。`)
      this.queueWhenIdle(agent, () => this.onTheoryJudgeIdle())
      return
    }
    role.status = 'incomplete'
    this.noteTheoryError(`裁决会话仍有 ${missing.length} 道分歧题未完成。已完成的裁决会保留，请稍后点“重试未完成的步骤”。`)
    const solverEntries = Object.entries(theory.roles ?? {})
      .filter(([key, value]) => key !== 'judge' && value?.qids?.length)
    if (solverEntries.length > 0 &&
        !solverEntries.some(([, value]) => this.agentRunning(value.sessionId)) &&
        solverEntries.every(([, value]) => ['done', 'incomplete'].includes(value.status))) {
      theory.phase = 'needs_review'
    }
    this.saveState()
  }

  writeTheoryFinalAnswers() {
    const theory = this.state.theory
    const questions = theory.questions.map(question => ({
      id: question.id,
      platformId: question.platformId,
      title: question.title,
      answer: theory.decisions[question.id].answer,
      reason: theory.decisions[question.id].reason,
      confidence: theory.decisions[question.id].confidence,
    }))
    const file = path.join(this.theoryDir(), '裁决', '最终答案.json')
    writeJsonAtomic(file, { generatedAt: nowIso(), answers: questions })
    return { file, questions }
  }

  buildTheorySubmissionPrompt(file) {
    return [
      '所有理论题的最终答案已经由裁决会话确定。请你（平台接入 agent0）提交这些最终答案。',
      '',
      `最终答案文件：${file}`,
      '',
      '请：',
      '1. 阅读最终答案文件，使用你之前记录的登录状态和平台提交接口。',
      '2. 只提交每个题目的最终答案，不要自行修改或替换答案。',
      '3. 提交后收集每题结果，用 `ctf_theory_submission_many` 一次记录 results 数组；每项包含 questionId、status（accepted / rejected / unknown）和简短 message。个别漏掉的题可用 `ctf_theory_submission` 补记。',
      '4. 不要把最终答案改成别的值，不要提交到比赛之外的账号。',
      `- ${NO_SLEEP_RULE}`,
      '5. 全部题目都尝试提交后结束本轮。若某个结果无法判断，可以使用 unknown 并在 message 说明。',
    ].join('\n')
  }

  async startTheorySubmission() {
    const theory = this.state?.theory
    if (!theory || theory.submissionStarted) return
    const missing = theory.questions.map(question => question.id).filter(id => !theory.decisions?.[id]?.answer)
    if (missing.length) {
      this.failTheory(`仍有题目没有裁决：${missing.join('、')}`)
      return
    }
    const { file } = this.writeTheoryFinalAnswers()
    const role = theory.roles.platform
    if (theory.roles.judge) theory.roles.judge.status = 'done'
    theory.phase = 'submitting'
    theory.submissionStarted = true
    theory.error = null
    this.saveState()
    try {
      const agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.theory, role.title)
      role.status = 'running'
      this.saveState()
      this.followup(agent, this.buildTheorySubmissionPrompt(file))
      this.queueWhenIdle(agent, () => this.onTheorySubmitIdle())
    } catch (error) {
      this.failTheory(`唤醒平台会话提交答案失败：${error?.message ?? String(error)}`)
    }
  }

  storeTheorySubmission(args) {
    const theory = this.state?.theory
    if (!theory || theory.phase !== 'submitting') throw new Error('当前不在提交阶段')
    const key = String(args?.questionId ?? '').trim()
    const question = theory.questions.find(item => item.id === key || item.platformId === key)
    if (!question) throw new Error('找不到指定题目')
    if (!theory.decisions?.[question.id]?.answer) throw new Error('该题没有裁决答案')
    if (theory.submissions?.[question.id]?.status === 'accepted') {
      return { already: true, message: `${question.id} 已经被记录为 accepted，不需要重复提交。` }
    }
    let status = String(args?.status ?? '').toLowerCase()
    if (['success', 'ok', 'correct', 'pass', 'passed'].includes(status)) status = 'accepted'
    if (['fail', 'failed', 'incorrect', 'wrong', 'error'].includes(status)) status = 'rejected'
    if (!['accepted', 'rejected', 'unknown'].includes(status)) status = 'unknown'
    theory.submissions[question.id] = {
      status,
      message: String(args?.message ?? '').trim().slice(0, 8000),
      answer: theory.decisions[question.id].answer,
      at: nowIso(),
    }
    return { already: false, message: `已记录 ${question.id} 的平台提交结果：${status}。` }
  }

  recordTheorySubmission(args) {
    const theory = this.state?.theory
    if (!theory || theory.phase !== 'submitting') throw new Error('当前不在提交阶段')
    const result = this.storeTheorySubmission(args)
    this.saveState()
    return result.message
  }

  recordTheorySubmissions(args) {
    const theory = this.state?.theory
    if (!theory || theory.phase !== 'submitting') throw new Error('当前不在提交阶段')
    const list = Array.isArray(args?.results) ? args.results : []
    if (!list.length) throw new Error('results 不能为空')
    if (list.length > 200) throw new Error('一次最多记录 200 个提交结果')
    let recorded = 0
    let skipped = 0
    const errors = []
    for (const [index, raw] of list.entries()) {
      try {
        const result = this.storeTheorySubmission(raw)
        if (result.already) skipped += 1
        else recorded += 1
      } catch (error) {
        errors.push(`第 ${index + 1} 项：${error?.message ?? String(error)}`)
      }
    }
    this.saveState()
    return JSON.stringify({ recorded, skipped, errors })
  }

  async onTheorySubmitIdle() {
    const theory = this.state?.theory
    if (!theory || theory.phase !== 'submitting') return
    const role = theory.roles.platform
    const missing = theory.questions.map(question => question.id).filter(id => !theory.submissions?.[id])
    if (missing.length) {
      if ((role.tries ?? 0) < 2) {
        role.tries = (role.tries ?? 0) + 1
        role.status = 'fixing'
        this.saveState()
        const agent = this.ctx.agents.get(role.sessionId)
        if (!agent) {
          this.failTheory('平台接入会话不可用，无法继续提交。')
          return
        }
        this.followup(agent, `以下题目还没有通过 ctf_theory_submission 记录提交结果：${missing.join('、')}。请继续提交并记录。`)
        this.queueWhenIdle(agent, () => this.onTheorySubmitIdle())
        return
      }
      this.failTheory(`平台会话没有记录以下题目的提交结果：${missing.join('、')}`)
      return
    }
    const allAccepted = theory.questions.every(question => theory.submissions[question.id].status === 'accepted')
    role.status = 'done'
    if (allAccepted) {
      theory.phase = 'done'
      theory.error = null
    } else {
      theory.phase = 'needs_review'
      const rejected = theory.questions.filter(question => theory.submissions[question.id].status === 'rejected')
      theory.error = rejected.length
        ? `平台拒绝了 ${rejected.length} 道题的提交：${rejected.map(q => q.id).join('、')}。请到平台或对应会话查看。`
        : '有题目的平台提交结果未确认（unknown），请到平台确认。'
    }
    this.saveState()
  }

  async retryTheory() {
    const theory = this.state?.theory
    if (!theory) throw new Error('没有可重试的理论题流程')
    const running = Object.values(theory.roles ?? {})
      .filter(role => role?.sessionId && this.agentRunning(role.sessionId))
    if (running.length) throw new Error('理论题会话仍在运行，请等待它们结束或停止后再重试')
    const qids = (theory.questions ?? []).map(question => question.id)
    theory.error = null
    theory.updatedAt = nowIso()

    if (qids.length === 0) {
      try {
        await this.restartTheoryPlatformSession()
      } catch (error) {
        this.failTheory(`重新接入理论题平台失败：${error?.message ?? String(error)}`)
      }
      return this.uiState()
    }

    const solverKeys = Object.keys(theory.roles ?? {})
      .filter(key => key === 'full' || /^part\d+$/.test(key))
    if (!theory.roles.full) {
      theory.phase = 'solving'
      this.saveState()
      await this.startTheorySolvers()
      return this.uiState()
    }

    const pendingSolvers = []
    for (const key of solverKeys) {
      const role = theory.roles[key]
      const missing = (role.qids ?? []).filter(qid => !theory.answers?.[qid]?.[key]?.answer)
      if (missing.length) pendingSolvers.push([key, role, missing])
      else role.status = 'done'
    }
    if (pendingSolvers.length) {
      theory.phase = 'solving'
      this.saveState()
      for (const [key, role, missing] of pendingSolvers) {
        let agent = await this.resolveAgent(role.sessionId)
        if (!agent) {
          try {
            agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.theory, role.title)
            this.attachRole(agent)
          } catch (error) {
            this.failTheory(`${role.label} 会话不可用，无法继续重试：${error?.message ?? String(error)}`)
            return this.uiState()
          }
        }
        if (!agent) {
          this.failTheory(`${role.label} 会话不可用，无法继续重试`)
          return this.uiState()
        }
        role.status = 'running'
        role.tries = 0
        this.saveState()
        this.followup(agent, [
          '理论题流程被中断，现在重试。你还没有通过 ctf_theory_answer 提交以下题目的答案：',
          ...missing.map(qid => `- ${qid}`),
          '',
          '请逐题补交结构化答案；每道题都要有 answer 字段。',
        ].join('\n'))
        this.queueWhenIdle(agent, () => this.onTheorySolverIdle(key))
      }
      return this.uiState()
    }

    const missingDecisions = qids.filter(qid => !theory.decisions?.[qid]?.answer)
    if (missingDecisions.length) {
      theory.phase = 'judging'
      theory.judgeMode = 'differences'
      theory.error = null
      if (theory.roles.judge) {
        theory.roles.judge.tries = 0
        theory.roles.judge.status = 'idle'
      }
      theory.judgeQueue = [...new Set([
        ...(theory.judgeQueue ?? []),
        ...(theory.judgeActive ?? []),
        ...missingDecisions,
      ])]
      theory.judgeActive = []
      this.saveState()
      await this.advanceTheoryFlow()
      return this.uiState()
    }

    const missingSubs = qids.filter(qid => !theory.submissions?.[qid])
    if (missingSubs.length) {
      const role = theory.roles.platform
      let agent = await this.resolveAgent(role.sessionId)
      if (!agent) {
        try {
          agent = await this.ensureAgentSession(role.sessionId, this.state.workspaceIds.theory, role.title)
          this.attachRole(agent)
        } catch (error) {
          this.failTheory(`平台接入会话不可用，无法继续提交：${error?.message ?? String(error)}`)
          return this.uiState()
        }
      }
      if (!agent) {
        this.failTheory('平台接入会话不可用，无法继续提交')
        return this.uiState()
      }
      theory.phase = 'submitting'
      theory.submissionStarted = true
      role.status = 'running'
      role.tries = 0
      this.saveState()
      this.followup(agent, `以下题目还没有通过 ctf_theory_submission 记录提交结果：${missingSubs.join('、')}。请继续提交，并逐题记录 accepted / rejected / unknown。`)
      this.queueWhenIdle(agent, () => this.onTheorySubmitIdle())
      return this.uiState()
    }

    const allAccepted = qids.every(qid => theory.submissions[qid].status === 'accepted')
    theory.phase = allAccepted ? 'done' : 'needs_review'
    const rejectedIds = qids.filter(qid => theory.submissions[qid].status === 'rejected')
    theory.error = allAccepted
      ? null
      : rejectedIds.length
        ? `平台拒绝了 ${rejectedIds.length} 道题的提交：${rejectedIds.join('、')}。请到平台或对应会话查看。`
        : '有题目的平台提交结果未确认（unknown），请到平台确认。'
    if (theory.roles.platform) theory.roles.platform.status = 'done'
    if (theory.roles.judge) theory.roles.judge.status = 'done'
    this.saveState()
    return this.uiState()
  }

  /**
   * One-time migration for sessions that were left in the abandoned
   * "batch-per-judge" experiment. It stops that judge turn, merges any
   * decisions it already recorded, and returns to the single-judge,
   * differences-only flow. Normal new runs never enter this path.
   */
  async repairLegacyTheoryJudging() {
    const loaded = this.state?.theory
    if (!loaded) {
      this.legacyJudgeRepair = false
      return
    }
    const legacy = Boolean(
      loaded.judgeBatchNo ||
      loaded.judgeBatchLimit !== undefined ||
      loaded.judgeNoProgress !== undefined,
    )
    if (!legacy) {
      loaded.judgeMode = 'differences'
      this.saveState()
      this.legacyJudgeRepair = false
      return
    }
    const judge = loaded.roles?.judge
    if (judge?.sessionId) {
      const agent = this.ctx.agents.get(judge.sessionId)
      if (agent && agent.status === 'running') {
        try { agent.cancel({ kind: 'user' }) } catch (error) { this.log('cancel batched judge failed', error) }
        try { await agent.whenIdle() } catch { /* ignore cancellation errors */ }
      }
    }
    // The old controller may have recorded a last decision while it was being
    // torn down. Re-read the durable state before continuing.
    const latest = readJsonOrUndefined(this.stateFile())
    if (latest && latest.root === this.root) this.state = latest
    const theory = this.state?.theory
    if (theory) {
      theory.judgeMode = 'differences'
      delete theory.judgeBatchNo
      delete theory.judgeBatchLimit
      delete theory.judgeNoProgress
      theory.error = null
      if (theory.roles?.judge) theory.roles.judge.tries = 0
      this.saveState()
    }
    this.legacyJudgeRepair = false
    if (theory) await this.retryTheory()
  }

  /** Hide the per-batch judge sessions left by the discarded experiment. */
  async cleanupLegacyJudgeSessions() {
    const theory = this.state?.theory
    if (!theory) return
    const current = theory.roles?.judge?.sessionId
    const leftovers = Object.entries(this.state.sessionRoles ?? {})
      .filter(([sessionId, role]) => role?.kind === 'theory-judge' && sessionId !== current)
      .map(([sessionId]) => sessionId)
    for (const sessionId of leftovers) {
      try {
        await this.ctx.workspaceRegistry.archiveSession(sessionId)
        delete this.state.sessionRoles[sessionId]
        this.saveState()
      } catch (error) {
        this.log('could not archive legacy judge session', sessionId, error)
      }
    }
    const judge = theory.roles?.judge
    if (judge && /^理论题 · 裁决 \d+$/.test(judge.title ?? '')) {
      judge.title = '理论题 · 裁决'
      this.saveState()
      const agent = this.ctx.agents.get(judge.sessionId)
      if (agent) {
        try { await this.ctx.sessionTitle.rename(agent.session, judge.title) } catch { /* ignore */ }
      }
    }
  }

  // ---------------------------------------------------------------------
  // Report board
  // ---------------------------------------------------------------------

  reportOrderedChallenges() {
    const order = new Map((this.state.categories ?? []).map((category, index) => [category, index]))
    return Object.values(this.state.challenges)
      .filter(challenge => challenge.status === 'solved')
      .sort((a, b) => {
        const categoryOrder = (order.get(a.category) ?? 999) - (order.get(b.category) ?? 999)
        return categoryOrder || a.title.localeCompare(b.title, 'zh-CN')
      })
  }

  wp2FileName(challenge) {
    return `${safeSegment(challenge.category, '方向')}-${safeSegment(challenge.title, '题目')}-wp2.md`
  }

  wp2Path(challenge) {
    return path.join(challenge.absDir, this.wp2FileName(challenge))
  }

  reportTemplatePath(report) {
    return path.join(this.root, report.template.relPath)
  }

  failReport(runId, message) {
    const report = this.state?.report
    if (!report || report.runId !== runId) return
    report.error = message
    report.phase = 'blocked'
    report.updatedAt = nowIso()
    this.saveState()
  }

  writeReportSpecFile(report) {
    const sections = report.spec?.sections ?? []
    const text = [
      '# WP 写作规范',
      '',
      `模板文件：${this.reportTemplatePath(report)}`,
      '',
      '## 必须包含的章节（按模板顺序）',
      '',
      ...sections.map((section, index) => `${index + 1}. ${section}`),
      '',
      '## 补充说明',
      '',
      report.spec?.instructions || '（agent0 未补充额外说明）',
      '',
      '## 约束',
      '',
      '- 章节名称必须原样出现在 wp2 中。',
      '- 内容必须来自题目原始资料和已确认的解题结果，不编造没有做过的步骤。',
      '- 每道题只写自己的 wp2，不写总 WP。',
      '',
    ].join('\n')
    writeTextAtomic(path.join(this.reportDir(), '写作规范.md'), text)
  }

  async startReport(input) {
    this.assertInitialized()
    const active = this.state.report
    if (active) {
      const stillRunning = [
        active.leadSessionId,
        ...Object.values(active.writers ?? {}).map(writer => writer.sessionId),
      ].filter(sessionId => sessionId && this.agentRunning(sessionId))
      if (stillRunning.length > 0) {
        throw new Error('上一轮题解生成仍有会话在运行。请等待它们结束，再重新生成')
      }
    }
    if (active && ['extracting', 'writing', 'merging', 'exporting'].includes(active.phase)) {
      throw new Error('题解生成任务正在进行中')
    }
    if (!this.state.workspaceIds.report) throw new Error('报告工作区尚未初始化')
    const solved = this.reportOrderedChallenges()
    if (solved.length === 0) throw new Error('当前没有已确认解出的实战题，不能生成题解')
    const name = String(input?.templateName ?? '').trim()
    if (!name) throw new Error('请上传比赛模板文件')
    const ext = path.extname(name).toLowerCase()
    if (!['.docx', '.md', '.markdown', '.pdf', '.txt'].includes(ext)) {
      throw new Error('模板只支持 .docx、.md、.pdf 或 .txt')
    }
    if (typeof input?.templateBase64 !== 'string' || !input.templateBase64) throw new Error('模板文件为空')
    const buffer = decodeBase64Payload(input.templateBase64)
    if (buffer.length > 100 * 1024 * 1024) throw new Error('模板文件过大')

    const templateDir = ensureDir(path.join(this.reportDir(), '模板'))
    const templateName = safeFileName(name, `模板${ext}`)
    const templateFile = path.join(templateDir, templateName)
    fs.writeFileSync(templateFile, buffer)
    const relPath = path.relative(this.root, templateFile)

    const report = {
      runId: randomId('rp_'),
      phase: 'extracting',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      template: { name, relPath, size: buffer.length },
      challengeIds: solved.map(challenge => challenge.id),
      leadSessionId: null,
      spec: null,
      writers: {},
      outputs: null,
      error: null,
      extractTries: 0,
      mergeTries: 0,
    }
    report.leadSessionId = crypto.randomUUID()
    this.state.report = report
    this.assignRole(report.leadSessionId, { kind: 'report-lead', runId: report.runId, label: '题解总编' })
    this.saveState()
    void this.startReportLead(report.runId).catch(error => {
      this.failReport(report.runId, `启动总编会话失败：${error?.message ?? String(error)}`)
    })
    return this.uiState()
  }

  buildReportLeadExtractPrompt(report) {
    return [
      '你是 DSH CTF 报告模块的总编 agent0。',
      '',
      `比赛模板：${this.reportTemplatePath(report)}`,
      `最终工作区：${this.reportDir()}`,
      '',
      '现在只做模板提取。请读取模板（Word 文件可用 python-docx、unzip 或其它可用工具；不要只凭文件名猜测），然后调用 `ctf_report_set_spec` 工具，参数为：',
      '- `sections`: 按模板顺序列出最终每道题 wp2 必须包含的章节标题（字符串数组）；',
      '- `instructions`: 模板里对写作、格式、标题和合并顺序的其它可执行要求（没有就写空字符串）。',
      '',
      '注意：',
      '- 只提取结构和要求，不要开始写任何题目的 wp2，也不要写总 WP。',
      '- 章节标题要能原样写进 Markdown 标题中；不要合并两个章节。',
      '- 若模板有扉页、摘要、目录等总稿要求，请写进 instructions。',
      '- 完成工具调用后简短说明即可结束本轮。之后全部写手完成后我会再次唤醒你合并总稿。',
      `- ${NO_SLEEP_RULE}`,
    ].join('\n')
  }

  buildReportLeadMergePrompt(report) {
    const files = report.challengeIds.map((challengeId) => {
      const challenge = this.state.challenges[challengeId]
      return `- ${challenge.category} / ${challenge.title}：${this.wp2Path(challenge)}`
    })
    return [
      '所有写手已经完成并通过结构检查。现在请你（报告总编 agent0）合并总稿。',
      '',
      `模板：${this.reportTemplatePath(report)}`,
      `写作规范：${path.join(this.reportDir(), '写作规范.md')}`,
      '',
      '需要合并的 wp2：',
      ...files,
      '',
      `请写入最终总稿：${path.join(this.reportDir(), '总WP.md')}`,
      '',
      '要求：',
      '- 按方向分组，再按题目顺序排列。',
      '- 每道已解出的题必须恰好出现一次，不能遗漏或重复。',
      '- 使用模板要求的全局结构、标题层级和编号；可以生成目录或扉页。',
      '- 正文以各题 wp2 为准，只做必要的排版和少量重复内容处理，不能凭空补造解题步骤。',
      '- 写入 `最终题解wp/总WP.md` 后结束本轮。Word 和 PDF 会由插件从它导出。',
      `- ${NO_SLEEP_RULE}`,
    ].join('\n')
  }

  async startReportLead(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId) return
    const agent = await this.ensureAgentSession(
      report.leadSessionId,
      this.state.workspaceIds.report,
      '题解 · 总编',
    )
    this.followup(agent, this.buildReportLeadExtractPrompt(report))
    this.queueWhenIdle(agent, () => this.onReportLeadExtractIdle(runId))
  }

  setReportSpec(agent, runId, args) {
    const report = this.state?.report
    if (!report || report.runId !== runId) throw new Error('报告任务不存在')
    if (report.phase !== 'extracting') throw new Error('当前不在提取模板阶段')
    if (agent.id !== report.leadSessionId) throw new Error('只有总编会话可以提交写作规范')
    if (report.spec) return '本次模板规范已经记录。'
    const sections = Array.isArray(args?.sections)
      ? args.sections.map(section => String(section).trim()).filter(Boolean)
      : []
    if (sections.length === 0) throw new Error('sections 不能为空，至少需要一个章节标题')
    report.spec = {
      sections: [...new Set(sections)].slice(0, 100),
      instructions: String(args?.instructions ?? '').trim().slice(0, 20000),
    }
    report.updatedAt = nowIso()
    this.writeReportSpecFile(report)
    this.saveState()
    return '已记录模板规范。请结束本轮，等待写手完成后再合并总稿。'
  }

  async onReportLeadExtractIdle(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId || report.phase !== 'extracting') return
    if (!report.spec) {
      if ((report.extractTries ?? 0) < 1) {
        report.extractTries = (report.extractTries ?? 0) + 1
        this.saveState()
        const agent = this.ctx.agents.get(report.leadSessionId)
        if (agent) {
          this.followup(agent, '你还没有调用 ctf_report_set_spec，报告流程无法继续。请读取模板，提取 sections 和 instructions，然后立即调用该工具。')
          this.queueWhenIdle(agent, () => this.onReportLeadExtractIdle(runId))
          return
        }
      }
      this.failReport(runId, '总编没有提交模板写作规范。')
      return
    }
    await this.startReportWriters(runId)
  }

  buildReportWriterPrompt(report, challenge) {
    const spec = report.spec
    return [
      `你是 DSH 报告模块的独立写手，只负责一道题：${challenge.category} / ${challenge.title}。`,
      '',
      `比赛模板：${this.reportTemplatePath(report)}`,
      `写作规范：${path.join(this.reportDir(), '写作规范.md')}`,
      `题目目录：${challenge.absDir}`,
      `必须写入的文件：${this.wp2Path(challenge)}`,
      '',
      '必须包含的章节（名称原样出现）：',
      ...spec.sections.map(section => `- ${section}`),
      '',
      '请读取题目目录中的原始资料：`题目描述.md`、`wp.md`、`解题脚本/`、`分析/`、`本题flag.txt`（已确认的 flag）和所需附件。可以让资料更完整，但不能编造未验证的过程。',
      '用 Markdown 按模板规范重新组织成可复现的解题文章。完成后调用 `ctf_report_write` 工具，`content` 传入完整 Markdown（不要把整篇内容再包进代码围栏）。可多次调用修正。',
      '只写自己这道题，不要改其他题，不要写总 WP，不要操作比赛平台。全部写完后结束本轮。',
      NO_SLEEP_RULE,
    ].join('\n')
  }

  async startReportWriters(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId) return
    if (report.phase !== 'extracting') return
    report.phase = 'writing'
    report.updatedAt = nowIso()
    for (const challengeId of report.challengeIds) {
      const writer = {
        sessionId: crypto.randomUUID(),
        status: 'pending',
        tries: 0,
        bytes: 0,
      }
      report.writers[challengeId] = writer
      this.assignRole(writer.sessionId, {
        kind: 'report-writer',
        runId,
        challengeId,
        label: '题解写手',
      })
    }
    this.saveState()
    for (const challengeId of report.challengeIds) {
      const challenge = this.state.challenges[challengeId]
      const writer = report.writers[challengeId]
      if (!challenge) {
        this.failReport(runId, '找不到要写题解的已解题目')
        return
      }
      try {
        const agent = await this.ensureAgentSession(
          writer.sessionId,
          this.state.workspaceIds.report,
          `题解 · ${short(challenge.category + '/' + challenge.title, 60)}`,
        )
        writer.status = 'running'
        this.saveState()
        this.followup(agent, this.buildReportWriterPrompt(report, challenge))
        this.queueWhenIdle(agent, () => this.onReportWriterIdle(runId, challengeId))
      } catch (error) {
        this.failReport(runId, `创建写手会话失败（${challenge.title}）：${error?.message ?? String(error)}`)
        return
      }
    }
  }

  reportWrite(agent, runId, challengeId, args) {
    const report = this.state?.report
    if (!report || report.runId !== runId) throw new Error('报告任务不存在')
    if (report.phase !== 'writing') throw new Error('当前不在写手阶段')
    const writer = report.writers?.[challengeId]
    if (!writer) throw new Error('写手任务不存在')
    const challenge = this.state.challenges?.[challengeId]
    if (!challenge) throw new Error('题目不存在')
    const content = String(args?.content ?? '').replace(/\r\n/g, '\n').trim()
    if (!content) throw new Error('content 不能为空')
    if (content.length > 2_000_000) throw new Error('wp2 内容过长')
    writeTextAtomic(this.wp2Path(challenge), content.endsWith('\n') ? content : `${content}\n`)
    writer.bytes = content.length
    writer.written = true
    writer.updatedAt = nowIso()
    this.saveState()
    return `已写入 ${this.wp2FileName(challenge)}（${content.length} 字符）。请确认章节齐全后结束本轮。`
  }

  missingReportSections(report, content) {
    const missing = []
    const headings = this.reportHeadings(content)
    for (const section of report.spec?.sections ?? []) {
      if (!headings.some(heading => heading.includes(section))) missing.push(section)
    }
    if (content.trim().length < 100) missing.push('有效正文（至少 100 字符）')
    return missing
  }

  validateReportWriter(report, challengeId) {
    const challenge = this.state.challenges?.[challengeId]
    if (!challenge) return ['题目不存在']
    if (!report.writers?.[challengeId]?.written) {
      return ['本次生成还没有通过 ctf_report_write 写入 wp2（不能复用上一次的旧文件）']
    }
    const file = this.wp2Path(challenge)
    if (!existsFile(file)) return ['wp2 文件尚未写入']
    return this.missingReportSections(report, fs.readFileSync(file, 'utf8'))
  }

  /** 合并稿必须是本次 run 开始之后写出的，避免复用了上一次的旧文件。 */
  isReportFileFresh(report, file) {
    try {
      const started = Date.parse(report.createdAt)
      if (!Number.isFinite(started)) return true
      return fs.statSync(file).mtimeMs + 1000 >= started
    } catch {
      return false
    }
  }

  async onReportWriterIdle(runId, challengeId) {
    const report = this.state?.report
    if (!report || report.runId !== runId || report.phase !== 'writing') return
    const writer = report.writers?.[challengeId]
    if (!writer || writer.status === 'done') return
    const missing = this.validateReportWriter(report, challengeId)
    if (missing.length) {
      if ((writer.tries ?? 0) < 2) {
        writer.tries = (writer.tries ?? 0) + 1
        writer.status = 'fixing'
        this.saveState()
        const agent = this.ctx.agents.get(writer.sessionId)
        if (!agent) {
          this.failReport(runId, `写手会话不可用（${challengeId}）`)
          return
        }
        this.followup(agent, [
          '你的 wp2 还没有通过检查。缺少：',
          ...missing.map(item => `- ${item}`),
          '',
          '请修改后再次调用 `ctf_report_write`，content 传入完整 Markdown。章节标题要原样出现。',
        ].join('\n'))
        this.queueWhenIdle(agent, () => this.onReportWriterIdle(runId, challengeId))
        return
      }
      writer.status = 'blocked'
      this.failReport(runId, `${this.state.challenges?.[challengeId]?.title ?? challengeId} 的 wp2 缺少：${missing.join('、')}`)
      return
    }
    writer.status = 'done'
    this.saveState()
    const done = report.challengeIds.every(id => report.writers[id]?.status === 'done')
    if (done) await this.beginReportMerge(runId)
  }

  async beginReportMerge(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId || report.phase !== 'writing') return
    report.phase = 'merging'
    report.updatedAt = nowIso()
    this.saveState()
    const agent = this.ctx.agents.get(report.leadSessionId)
    if (!agent) {
      this.failReport(runId, '总编会话不可用，无法合并总稿')
      return
    }
    this.followup(agent, this.buildReportLeadMergePrompt(report))
    this.queueWhenIdle(agent, () => this.onReportLeadMergeIdle(runId))
  }

  /** 合并稿里的标题行（去掉 # 前缀与行尾 #）。 */
  reportHeadings(content) {
    const out = []
    let fence = null
    for (const line of String(content ?? '').split(/\r?\n/)) {
      const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
      if (marker) {
        const next = marker[1][0]
        if (!fence) fence = next
        else if (fence === next) fence = null
        continue
      }
      if (fence) continue
      if (!/^\s{0,3}#{1,6}\s+/.test(line)) continue
      const heading = line.replace(/^\s*#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim()
      if (heading) out.push(heading)
    }
    return out
  }

  normalizeHeadingText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim()
  }

  /**
   * 题目标题按“整段标题相等”计数；只有没有精确匹配时才退回包含匹配，
   * 避免正文小标题（如“步骤 1：还原 PNG2 格式”）被误判成重复题目。
   */
  countChallengeHeadings(headings, title) {
    const target = this.normalizeHeadingText(title)
    const exact = headings.filter(heading => this.normalizeHeadingText(heading) === target)
    if (exact.length > 0) return exact.length
    return headings.some(heading => heading.includes(title)) ? 1 : 0
  }

  countSectionHeadings(headings, section) {
    const target = this.normalizeHeadingText(section)
    const exact = headings.filter(heading => this.normalizeHeadingText(heading) === target)
    if (exact.length > 0) return exact.length
    return headings.filter(heading => heading.includes(section)).length
  }

  async onReportLeadMergeIdle(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId || report.phase !== 'merging') return
    const mdPath = path.join(this.reportDir(), '总WP.md')
    if (!existsFile(mdPath) || fs.statSync(mdPath).size < 100 || !this.isReportFileFresh(report, mdPath)) {
      if ((report.mergeTries ?? 0) < 1) {
        report.mergeTries = (report.mergeTries ?? 0) + 1
        this.saveState()
        const agent = this.ctx.agents.get(report.leadSessionId)
        if (agent) {
          this.followup(agent, `还没有找到本次生成的有效 \`最终题解wp/总WP.md\`（不要复用上一次的旧文件）。请把所有已完成的 wp2 合并写入该文件，并确保文件不是空的。`)
          this.queueWhenIdle(agent, () => this.onReportLeadMergeIdle(runId))
          return
        }
      }
      this.failReport(runId, '总编没有生成有效的 总WP.md')
      return
    }
    await this.finalizeReportMerge(runId)
  }

  /** 校验合并稿并进入导出；`merging` 与“继续导出”重试共用。 */
  async finalizeReportMerge(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId) return
    const mdPath = path.join(this.reportDir(), '总WP.md')
    if (!existsFile(mdPath) || fs.statSync(mdPath).size < 100) {
      this.failReport(runId, '总编没有生成有效的 总WP.md')
      return
    }
    if (!this.isReportFileFresh(report, mdPath)) {
      this.failReport(runId, '总WP.md 是上一次运行留下的旧文件；本次没有重新生成，请重新生成题解')
      return
    }
    const content = fs.readFileSync(mdPath, 'utf8')
    const headings = this.reportHeadings(content)
    const absent = []
    const duplicated = []
    for (const challengeId of report.challengeIds) {
      const challenge = this.state.challenges?.[challengeId]
      if (!challenge) continue
      const count = this.countChallengeHeadings(headings, challenge.title)
      if (count === 0) absent.push(challengeId)
      if (count > 1) duplicated.push(challenge.title)
    }
    if (absent.length) {
      this.failReport(runId, `总WP.md 缺少题目：${absent.map(id => this.state.challenges?.[id]?.title ?? id).join('、')}`)
      return
    }
    if (duplicated.length) {
      this.failReport(runId, `总WP.md 中这些题目出现了多个标题：${duplicated.join('、')}`)
      return
    }
    const sectionShortages = []
    for (const section of report.spec?.sections ?? []) {
      const count = this.countSectionHeadings(headings, section)
      if (count < report.challengeIds.length) sectionShortages.push(`${section}（${count}/${report.challengeIds.length}）`)
    }
    if (sectionShortages.length) {
      this.failReport(runId, `总WP.md 中有题目的模板章节不齐全：${sectionShortages.join('、')}`)
      return
    }
    report.phase = 'exporting'
    report.outputs = { md: path.relative(this.root, mdPath), docx: null, pdf: null }
    report.updatedAt = nowIso()
    this.saveState()
    await this.exportReport(runId)
  }

  /** 已生成总WP.md 但停在 blocked 时，只重跑校验与导出，不重写 wp2。 */
  async resumeReportExport() {
    const report = this.state?.report
    if (!report) throw new Error('没有报告任务')
    if (!['blocked', 'merging'].includes(report.phase)) throw new Error('当前报告不在可继续导出的状态')
    await this.finalizeReportMerge(report.runId)
    return this.uiState()
  }

  /**
   * Host 重启后，中断在 extracting/writing/merging/exporting 的报告没有任何
   * whenIdle 回调可用了；没有相关会话在跑时把它们转成 blocked，让用户能
   * “继续导出”或“重新生成题解”。
   */
  recoverStaleReport() {
    const report = this.state?.report
    if (!report) return
    if (!['extracting', 'writing', 'merging', 'exporting'].includes(report.phase)) return
    const sessionIds = [
      report.leadSessionId,
      ...Object.values(report.writers ?? {}).map(writer => writer?.sessionId),
    ].filter(Boolean)
    if (sessionIds.some(sessionId => this.agentRunning(sessionId))) return
    const stalePhase = report.phase
    report.phase = 'blocked'
    report.error = ['merging', 'exporting'].includes(stalePhase)
      ? `题解流程在“${stalePhase}”阶段中断（Host 重启或会话已停止）。可以点“继续导出”重试，或重新生成题解。`
      : `题解流程在“${stalePhase}”阶段中断（Host 重启或会话已停止）。请重新生成题解。`
    report.updatedAt = nowIso()
    this.saveState()
  }

  async exportReport(runId) {
    const report = this.state?.report
    if (!report || report.runId !== runId) return
    const mdPath = path.join(this.reportDir(), '总WP.md')
    const docxPath = path.join(this.reportDir(), '总WP.docx')
    const pdfPath = path.join(this.reportDir(), '总WP.pdf')
    try {
      const markdown = fs.readFileSync(mdPath, 'utf8')
      const templatePath = this.reportTemplatePath(report)
      await exportDocx(mdPath, docxPath, templatePath, 'CTF 题解')
      const baseHref = pathToFileURL(`${this.reportDir()}${path.sep}`).href
      await exportPdf(markdown, pdfPath, {
        title: 'CTF 题解',
        baseHref,
        tmpDir: path.join(this.root, '.ctf', 'tmp'),
      })
      report.outputs = {
        md: path.relative(this.root, mdPath),
        docx: path.relative(this.root, docxPath),
        pdf: path.relative(this.root, pdfPath),
      }
      report.phase = 'done'
      report.error = null
      report.updatedAt = nowIso()
      this.saveState()
    } catch (error) {
      this.log('report export failed', error)
      this.failReport(runId, `导出 Word/PDF 失败：${error?.message ?? String(error)}`)
    }
  }

  // ---------------------------------------------------------------------
  // Agent-scoped tools
  // ---------------------------------------------------------------------

  attachRole(agent) {
    if (this.toolDisposers.has(agent.id)) return
    const role = this.roleFor(agent.id)
    if (!role || (role.root && role.root !== this.root)) return
    const disposers = []
    const add = (definition) => {
      try {
        disposers.push(agent.ctx.tools.register(definition.output ? definition : {
          ...definition,
          output: TOOL_TEXT_OUTPUT,
        }))
      } catch (error) {
        this.log('tool registration failed', definition.name, error)
      }
    }
    const currentRole = () => this.roleFor(agent.id)

    if (role.kind === 'challenge-solver') {
      const challengeId = role.challengeId
      add({
        name: 'ctf_wait_for_remote',
        description: '把当前 CTF 实战题交给用户等待远程环境。调用后本轮结束，用户提供环境会用同一会话继续。',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: '为什么需要远程环境，以及本地已经做到哪一步。' },
          },
          required: ['reason'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'challenge-solver' || check.challengeId !== challengeId) {
            throw new Error('这个工具只对当前题目的解题会话可用')
          }
          return this.ctfWaitForRemote(challengeId, raw?.reason)
        },
      })
      add({
        name: 'ctf_report_flag',
        description: '上报候选 flag。一旦得到 flag 就立刻调用，不需要先写 wp/脚本，也不要为确认再反复验证；正确与否由平台/用户判定。',
        parameters: {
          type: 'object',
          properties: {
            flag: { type: 'string', description: '找到的候选 flag。' },
            evidence: { type: 'string', description: '支持这个 flag 的证据、命令输出或理由。' },
          },
          required: ['flag'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'challenge-solver' || check.challengeId !== challengeId) {
            throw new Error('这个工具只对当前题目的解题会话可用')
          }
          return this.ctfReportFlag(challengeId, raw?.flag, raw?.evidence)
        },
      })
    }

    if (role.kind === 'challenge-platform') {
      add({
        name: 'ctf_challenge_publish',
        description: '把从比赛平台读取到的实战题批量发布给 DSH 控制器：插件会为每题创建与手动建题相同的目录并启动解题会话。平台题号已经导入过的题会自动跳过（比赛中途再次导入时只新增新题）。仅实战题平台接入会话可用。',
        parameters: {
          type: 'object',
          properties: {
            importId: { type: 'string', description: '当前导入流程的 importId，由插件在提示词中给出。' },
            challenges: {
              type: 'array',
              description: '本批题目，一次最多 20 道。',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '平台题号。' },
                  title: { type: 'string' },
                  category: { type: 'string', description: '平台给出的方向名，原样使用。' },
                  description: { type: 'string', description: '完整题干 Markdown，含选项或图片引用。' },
                  attachmentPaths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '已下载到暂存目录的附件绝对路径。',
                  },
                  needsRemote: {
                    anyOf: [{ type: 'boolean' }, { type: 'null' }],
                    description: '是否必须连接远程靶机。无法确认时填 null，不要默认 false。',
                  },
                  points: { type: 'number' },
                },
                required: ['id', 'title', 'description'],
                additionalProperties: false,
              },
            },
          },
          required: ['importId', 'challenges'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'challenge-platform') throw new Error('只有实战题平台接入会话可以发布题目')
          return this.publishChallenges(agent, raw)
        },
      })
      add({
        name: 'ctf_challenge_finish_import',
        description: '声明本次实战题导入已经完成，插件会写导入结果并结束流程。仅实战题平台接入会话可用。',
        parameters: {
          type: 'object',
          properties: {
            notes: { type: 'string', description: '可选说明：跳过的题、平台限制等。' },
          },
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'challenge-platform') throw new Error('只有实战题平台接入会话可以结束导入')
          return this.finishChallengeImport(agent, raw)
        },
      })
      add({
        name: 'ctf_challenge_submit_result',
        description: '回传一次自动提交的平台结果。仅实战题平台接入会话可用。accepted=平台接受，rejected=平台判定 flag 错误，unknown=无法判定。',
        parameters: {
          type: 'object',
          properties: {
            challengeId: { type: 'string', description: '内部题号。' },
            status: { type: 'string', enum: ['accepted', 'rejected', 'unknown'], description: '平台返回的结果。' },
            message: { type: 'string', description: '平台返回的简短信息，例如错误原因。' },
          },
          required: ['challengeId', 'status'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'challenge-platform') throw new Error('只有实战题平台接入会话可以回传提交结果')
          return this.recordChallengeSubmission(agent, raw)
        },
      })
    }

    if (role.kind === 'theory-platform') {
      add({
        name: 'ctf_theory_publish_questions',
        description: '把从比赛平台读取到的全部理论题发布给 DSH 控制器，启动独立作答流程。仅平台接入会话可以用。',
        parameters: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              description: '全部理论题。每题必须包含平台题号 id、title 和完整 prompt。',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '平台题号。' },
                  title: { type: 'string' },
                  prompt: { type: 'string', description: '完整题干，包括选项和限制。' },
                  answerFormat: { type: 'string' },
                  points: { type: 'number' },
                  attachmentPaths: { type: 'array', items: { type: 'string' } },
                },
                required: ['id', 'title', 'prompt'],
                additionalProperties: true,
              },
            },
          },
          required: ['questions'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-platform') throw new Error('只有平台接入会话可以发布题目')
          return this.publishTheoryQuestions(agent, raw)
        },
      })
      add({
        name: 'ctf_theory_submission',
        description: '记录一道理论题在平台上的提交结果。仅平台接入会话在提交阶段可以使用。',
        parameters: {
          type: 'object',
          properties: {
            questionId: { type: 'string', description: '内部题号或平台题号。' },
            status: { type: 'string', enum: ['accepted', 'rejected', 'unknown'], description: '平台提交结果。' },
            message: { type: 'string', description: '平台的简短返回信息。' },
          },
          required: ['questionId', 'status'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-platform') throw new Error('只有平台接入会话可以记录提交结果')
          return this.recordTheorySubmission(raw)
        },
      })
      add({
        name: 'ctf_theory_submission_many',
        description: '一次记录多道理论题的平台提交结果，适合在全部提交完成后汇总记录。仅平台接入会话在提交阶段可以使用。',
        parameters: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              description: '多道题的提交结果，最多 200 项。',
              items: {
                type: 'object',
                properties: {
                  questionId: { type: 'string', description: '内部题号或平台题号。' },
                  status: { type: 'string', enum: ['accepted', 'rejected', 'unknown'], description: '平台提交结果。' },
                  message: { type: 'string', description: '平台的简短返回信息。' },
                },
                required: ['questionId', 'status'],
                additionalProperties: false,
              },
            },
          },
          required: ['results'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-platform') throw new Error('只有平台接入会话可以记录提交结果')
          return this.recordTheorySubmissions(raw)
        },
      })
    }

    if (role.kind === 'theory-solver') {
      const roleKey = role.roleKey
      add({
        name: 'ctf_theory_answer',
        description: '提交一道分配给你的理论题的结构化答案。只对这个作答会话负责的题目有效。',
        parameters: {
          type: 'object',
          properties: {
            questionId: { type: 'string', description: '题目文件里的内部题号（q001 等）或平台题号。' },
            answer: { type: 'string', description: '最终答案，使用平台要求的作答格式。' },
            reasoning: { type: 'string', description: '简要理由和证据。' },
            confidence: { type: 'number', description: '0 到 1 的把握程度。' },
          },
          required: ['questionId', 'answer'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-solver' || check.roleKey !== roleKey) {
            throw new Error('这个工具只对对应的理论题作答会话可用')
          }
          return this.recordTheoryAnswer(agent.id, roleKey, raw)
        },
      })
      add({
        name: 'ctf_theory_question_batch',
        description: '一次读取一小批（建议 5 道，最多 8 道）分配给你的理论题完整题干。',
        parameters: {
          type: 'object',
          properties: {
            questionIds: {
              type: 'array',
              items: { type: 'string' },
              description: '要读取的内部题号或平台题号；最多 8 道，建议 5 道。',
            },
          },
          required: ['questionIds'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-solver' || check.roleKey !== roleKey) {
            throw new Error('这个工具只对对应的理论题作答会话可用')
          }
          return this.theoryQuestionBatch(agent.id, roleKey, raw)
        },
      })
      add({
        name: 'ctf_theory_answer_many',
        description: '一次提交多道分配给你的理论题答案，建议每批 5 题；已记录的答案不会重复覆盖。',
        parameters: {
          type: 'object',
          properties: {
            answers: {
              type: 'array',
              description: '本批题目的答案；一次最多 12 道，建议 5 道。',
              items: {
                type: 'object',
                properties: {
                  questionId: { type: 'string', description: '内部题号（q001 等）或平台题号。' },
                  answer: { type: 'string', description: '最终答案，使用平台要求的作答格式。' },
                  reasoning: { type: 'string', description: '简要理由和证据。' },
                  confidence: { type: 'number', description: '0 到 1 的把握程度。' },
                },
                required: ['questionId', 'answer'],
                additionalProperties: false,
              },
            },
          },
          required: ['answers'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-solver' || check.roleKey !== roleKey) {
            throw new Error('这个工具只对对应的理论题作答会话可用')
          }
          return this.recordTheoryAnswers(agent.id, roleKey, raw)
        },
      })
    }

    if (role.kind === 'theory-judge') {
      add({
        name: 'ctf_theory_judge',
        description: '为一道理论题记录最终裁决答案。仅理论题裁决会话可用。confidence 低于 0.8 时必须先问用户并传 confirmedByUser:true。',
        parameters: {
          type: 'object',
          properties: {
            questionId: { type: 'string', description: '内部题号（q001 等）或平台题号。' },
            answer: { type: 'string', description: '裁决后的最终答案。' },
            reason: { type: 'string', description: '对比作答、逐项验证后的裁决理由。' },
            confidence: { type: 'number', description: '0 到 1 的把握程度。' },
            confirmedByUser: { type: 'boolean', description: 'confidence 低于 0.8 时，先调用 ask_user_question 与用户确认，再传 true。' },
          },
          required: ['questionId', 'answer', 'reason', 'confidence'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'theory-judge') throw new Error('只有理论题裁决会话可以提交裁决')
          return this.recordTheoryJudge(raw, agent.id)
        },
      })
    }

    if (role.kind === 'report-lead') {
      const runId = role.runId
      add({
        name: 'ctf_report_set_spec',
        description: '记录从比赛模板提取的写作规范：必须包含的章节标题数组，以及其它排版/合并要求。仅报告总编会话可用。',
        parameters: {
          type: 'object',
          properties: {
            sections: { type: 'array', items: { type: 'string' }, description: '按模板顺序的章节标题。' },
            instructions: { type: 'string', description: '格式、目录、封面、合并顺序等要求。' },
          },
          required: ['sections'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'report-lead' || check.runId !== runId) {
            throw new Error('只有对应报告任务的总编会话可以设置写作规范')
          }
          return this.setReportSpec(agent, runId, raw)
        },
      })
    }

    if (role.kind === 'report-writer') {
      const { runId, challengeId } = role
      add({
        name: 'ctf_report_write',
        description: '写入当前写手负责的题目的 wp2.md。content 必须是完整的 Markdown，会写入对应题目目录。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '完整的 wp2 Markdown 内容。' },
          },
          required: ['content'],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const check = currentRole()
          if (!check || check.kind !== 'report-writer' || check.runId !== runId || check.challengeId !== challengeId) {
            throw new Error('这个工具只对当前报告写手可用')
          }
          return this.reportWrite(agent, runId, challengeId, raw)
        },
      })
    }

    if (role.kind === 'theory-judge') {
      try {
        disposers.push(agent.ctx.tools.guard((execution) => {
          const name = String(execution?.name ?? '')
          if (name !== 'bash' && name !== 'web_search' && name !== 'web_fetch' && !name.startsWith('cua_')) {
            return undefined
          }
          const remaining = this.judgeResearchBudget.get(agent.id)
          if (remaining === undefined) return undefined
          if (remaining <= 0) {
            return '裁决检索预算已用完。请立即停止检索，用 ctf_theory_judge 记录已有证据下的判断；仍不能确定就用 ask_user_question 交给用户。'
          }
          this.judgeResearchBudget.set(agent.id, remaining - 1)
          return undefined
        }))
      } catch (error) {
        this.log('could not install judge research guard', error)
      }
    }

    if (disposers.length) this.toolDisposers.set(agent.id, disposers)
  }

  dispose() {
    this.disposed = true
    this.clearAutoSubmitTimeout()
    for (const disposers of this.toolDisposers.values()) {
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore */ }
      }
    }
    this.toolDisposers.clear()
  }
}
