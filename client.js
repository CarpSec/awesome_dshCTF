window.__ModuleLoader__.load({
  id: '@local/dsh-ctf',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const MODE_KEY = 'dsh-ctf-mode'
    const LAST_ROOT_KEY = 'dsh-ctf-last-root'
    const PREV_SESSION_KEY = 'dsh-ctf-prev-session'
    const API_BASE = '/ctf-plugin/api'
    const CUSTOM_CATEGORY = '__ctf_custom__'
    const UNLISTED_CATEGORY = '__ctf_unlisted__'

    let runtimeCtx = null
    let sidebarDisposer = null
    let refreshPromise = null
    let toastSeq = 0
    let rootRetryTimer = null

    const listeners = new Set()
    let store = {
      active: (() => { try { return sessionStorage.getItem(MODE_KEY) === '1' } catch { return false } })(),
      snapshot: null,
      loading: true,
      error: null,
      dialog: null,
      toasts: [],
      sound: (() => { try { return localStorage.getItem('dsh-ctf-sound') !== '0' } catch { return true } })(),
      filePanel: (() => { try { return sessionStorage.getItem('dsh-ctf-filepanel') === '1' } catch { return false } })(),
      splash: null,
    }

    function setStore(patch) {
      store = { ...store, ...patch }
      for (const listener of listeners) listener()
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    function useStoreState() {
      return React.useSyncExternalStore(subscribe, () => store, () => store)
    }

    async function api(endpoint, options = {}) {
      const fetchOptions = {
        method: options.method ?? 'GET',
        credentials: 'same-origin',
        headers: {},
      }
      if (options.body !== undefined) {
        fetchOptions.headers['content-type'] = 'application/json'
        fetchOptions.body = JSON.stringify(options.body)
      }
      const response = await fetch(`${API_BASE}${endpoint}`, fetchOptions)
      let json
      try {
        json = await response.json()
      } catch {
        throw new Error(`服务器返回了非 JSON 响应（HTTP ${response.status}）`)
      }
      if (!response.ok || json?.ok === false) {
        throw new Error(json?.error || `请求失败（HTTP ${response.status}）`)
      }
      return json
    }

    function addToast(text, kind = 'info', challengeId = null) {
      const id = `toast-${Date.now()}-${toastSeq++}`
      setStore({ toasts: [...store.toasts, { id, text, kind, challengeId }] })
      window.setTimeout(() => {
        setStore({ toasts: store.toasts.filter(toast => toast.id !== id) })
      }, 12000)
    }

    function dismissToast(id) {
      setStore({ toasts: store.toasts.filter(toast => toast.id !== id) })
    }

    function detectTransitions(prev, next) {
      if (!prev?.initialized || !next?.initialized) return
      const previous = new Map((prev.challenges ?? []).map(challenge => [challenge.id, challenge]))
      for (const challenge of next.challenges ?? []) {
        const before = previous.get(challenge.id)
        if (challenge.status === 'candidate' && challenge.candidateFlag &&
            (!before || before.status !== 'candidate' || before.candidateFlag !== challenge.candidateFlag)) {
          addToast(`${challenge.category} / ${challenge.title} 报告了候选 flag，等待你验证`, 'candidate', challenge.id)
        }
        if (challenge.status === 'solved' && before?.status !== 'solved') {
          addToast(`${challenge.category} / ${challenge.title} 已确认解出`, 'solved', challenge.id)
          playSolvedChime()
        }
      }
      if (next.theory && next.theory.phase === 'done' && prev.theory?.phase !== 'done') {
        addToast('理论题流程已完成，所有已记录答案均被平台接受', 'success')
      }
      if (next.theory && next.theory.phase === 'needs_review' && prev.theory?.phase !== 'needs_review') {
        addToast('理论题流程需要你处理，请在“理论题”中查看提示', 'warn')
      }
      if (next.report && next.report.phase === 'done' && prev.report?.phase !== 'done') {
        addToast('总题解已生成：总WP.md / 总WP.docx / 总WP.pdf', 'success')
      }
      if (next.report && next.report.phase === 'blocked' && prev.report?.phase !== 'blocked') {
        addToast('题解生成受阻，请在“最终题解wp”中查看原因', 'warn')
      }
    }

    function acceptSnapshot(data) {
      const previous = store.snapshot
      if (store.active) detectTransitions(previous, data)
      setStore({ snapshot: data, loading: false, error: null })
    }

    async function refreshState() {
      if (refreshPromise) return refreshPromise
      refreshPromise = (async () => {
        try {
          const data = await api('/state')
          acceptSnapshot(data)
          return data
        } catch (error) {
          setStore({ loading: false, error: error?.message ?? String(error) })
          return null
        } finally {
          refreshPromise = null
        }
      })()
      return refreshPromise
    }

    function openDialog(dialog) {
      setStore({ dialog })
    }

    function closeDialog() {
      setStore({ dialog: null })
    }

    function toggleFilePanel(open) {
      const next = open === undefined ? !store.filePanel : Boolean(open)
      try { sessionStorage.setItem('dsh-ctf-filepanel', next ? '1' : '0') } catch { /* ignore */ }
      setStore({ filePanel: next })
    }

    function installCtfSidebar() {
      if (sidebarDisposer || !store.active || !runtimeCtx) return
      try {
        sidebarDisposer = runtimeCtx.slots.register({
          name: 'sidebar',
          priority: -1000,
        }, CtfSidebar)
      } catch (error) {
        console.error('[dsh-ctf] could not install CTF sidebar', error)
        sidebarDisposer = null
      }
    }

    function uninstallCtfSidebar() {
      if (sidebarDisposer) {
        try { sidebarDisposer() } catch { /* ignore */ }
        sidebarDisposer = null
      }
    }

    function mainViewSessionId() {
      try {
        const byId = runtimeCtx?.sessions?.list?.getSnapshot?.()?.byId ?? {}
        const row = Object.values(byId).find(item => (item?.retainedBy?.mainView ?? 0) > 0)
        return row?.id ?? null
      } catch { return null }
    }

    function restorePreviousSession() {
      try {
        const previous = sessionStorage.getItem(PREV_SESSION_KEY)
        sessionStorage.removeItem(PREV_SESSION_KEY)
        if (previous && runtimeCtx?.uiWorkspace?.openSession) runtimeCtx.uiWorkspace.openSession(previous)
      } catch { /* ignore */ }
    }

    function openFreshCtfSession(workspaceIds) {
      try {
        const ids = workspaceIds ?? store.snapshot?.workspaceIds ?? {}
        const target = ids.ctf || ids.theory || ids.report
        if (!target) return false
        runtimeCtx?.uiWorkspace?.startSession?.(target)
        return true
      } catch (error) {
        console.error('[dsh-ctf] could not open a new session', error)
        return false
      }
    }

    function enterMode() {
      try { sessionStorage.setItem(MODE_KEY, '1') } catch { /* ignore */ }
      const previousSession = mainViewSessionId()
      if (previousSession) { try { sessionStorage.setItem(PREV_SESSION_KEY, previousSession) } catch { /* ignore */ } }
      let reduceMotion = false
      try { reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { /* ignore */ }
      setStore({ active: true, splash: reduceMotion ? null : Date.now() })
      installCtfSidebar()
      void refreshState().then((data) => {
        if (!data) {
          openDialog({ type: 'init' })
          return
        }
        if (!data.initialized) {
          openDialog({ type: 'init' })
          return
        }
        openFreshCtfSession(data.workspaceIds)
      })
    }

    function exitMode() {
      try { sessionStorage.removeItem(MODE_KEY) } catch { /* ignore */ }
      uninstallCtfSidebar()
      setStore({ active: false, dialog: null, splash: null })
      restorePreviousSession()
    }

    async function retryTheory() {
      try {
        const data = await api('/theory/retry', { method: 'POST', body: {} })
        acceptSnapshot(data)
        addToast('已重新唤醒未完成的理论题步骤', 'info')
      } catch (error) {
        addToast(error?.message ?? String(error), 'warn')
      }
    }

    async function retryChallengeImport() {
      try {
        const data = await api('/challenge/import/retry', { method: 'POST', body: {} })
        acceptSnapshot(data)
        addToast('已重新唤醒实战题拉题步骤', 'info')
      } catch (error) {
        addToast(error?.message ?? String(error), 'warn')
      }
    }

    async function syncChallengeImport() {
      try {
        const data = await api('/challenge/import/sync', { method: 'POST', body: {} })
        acceptSnapshot(data)
        addToast('已让 agent0 上平台检查新题，有新题会自动拉取并派发', 'info')
      } catch (error) {
        addToast(error?.message ?? String(error), 'warn')
      }
    }

    async function setAutoSubmit(enabled) {
      try {
        const data = await api('/challenge/import/auto-submit', { method: 'POST', body: { enabled: Boolean(enabled) } })
        acceptSnapshot(data)
        addToast(enabled ? '自动提交已开启' : '自动提交已关闭', 'info')
      } catch (error) {
        addToast(error?.message ?? String(error), 'warn')
      }
    }

    async function resumeReport() {
      try {
        const data = await api('/report/resume', { method: 'POST', body: {} })
        acceptSnapshot(data)
        addToast('已重新校验总WP.md 并继续导出', 'info')
      } catch (error) {
        addToast(error?.message ?? String(error), 'warn')
      }
    }

    async function revealPath(target) {
      try {
        await api('/file/reveal', { method: 'POST', body: { path: target } })
        addToast('已在文件管理器中打开所在目录', 'info')
      } catch (error) {
        addToast(error?.message ?? String(error), 'warn')
      }
    }

    function challengeImportLabel(phase, sync) {
      return ({
        platform: sync ? '正在检查新题' : '正在接入平台',
        importing: sync ? '正在发布新题' : '正在发布题目',
        done: '已完成',
        needs_review: '需要你处理',
      }[phase] ?? phase ?? '')
    }

    function openChallengeDialog(challengeId) {
      openDialog({ type: 'challenge', challengeId })
    }

    async function openSession(sessionId) {
      if (!sessionId || !runtimeCtx?.uiWorkspace) return
      try {
        runtimeCtx.uiWorkspace.openSession(sessionId)
      } catch (error) {
        console.error('[dsh-ctf] openSession failed', error)
      }
    }

    function fileToBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
        reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
        reader.readAsDataURL(file)
      })
    }

    function formatBytes(bytes) {
      const n = Number(bytes) || 0
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
      return `${(n / 1024 / 1024).toFixed(1)} MB`
    }

    function phaseLabelTheory(phase) {
      return {
        platform: 'agent0 正在接入平台',
        solving: '四路独立作答中',
        judging: 'agent4 正在裁决',
        submitting: 'agent0 正在提交',
        done: '已完成',
        needs_review: '需要处理',
      }[phase] ?? phase ?? ''
    }

    function phaseLabelReport(phase) {
      return {
        extracting: 'agent0 正在提取模板',
        writing: '写手正在写 wp2',
        merging: 'agent0 正在合并总稿',
        exporting: '正在导出 Word / PDF',
        done: '总题解已生成',
        blocked: '生成受阻',
      }[phase] ?? phase ?? ''
    }

    function roleLabel(status) {
      return {
        running: '运行中',
        pending: '等待中',
        done: '完成',
        fixing: '修改中',
        incomplete: '未完成',
        blocked: '受阻',
        idle: '空闲',
      }[status] ?? status ?? ''
    }

    const SOUND_KEY = 'dsh-ctf-sound'
    let solvedAudioContext = null

    function soundEnabled() {
      try { return localStorage.getItem(SOUND_KEY) !== '0' } catch { return true }
    }

    function persistSound(enabled) {
      try { localStorage.setItem(SOUND_KEY, enabled ? '1' : '0') } catch { /* ignore */ }
    }

    function unlockSolvedAudio() {
      try {
        if (!solvedAudioContext) {
          const Ctor = window.AudioContext || window.webkitAudioContext
          if (!Ctor) return
          solvedAudioContext = new Ctor()
        }
        if (solvedAudioContext.state === 'suspended') void solvedAudioContext.resume()
      } catch { /* ignore */ }
    }

    /** 已解出提示音：两段短音，不依赖音频文件。 */
    function playSolvedChime() {
      if (!soundEnabled()) return
      try {
        unlockSolvedAudio()
        const ctx = solvedAudioContext
        if (!ctx) return
        const start = ctx.currentTime
        const tone = (freq, offset, duration) => {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          osc.connect(gain)
          gain.connect(ctx.destination)
          gain.gain.setValueAtTime(0, start + offset)
          gain.gain.linearRampToValueAtTime(0.16, start + offset + 0.04)
          gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + duration)
          osc.start(start + offset)
          osc.stop(start + offset + duration + 0.02)
        }
        tone(880, 0, 0.18)
        tone(1320, 0.12, 0.22)
      } catch { /* ignore */ }
    }

    function roleTone(status) {
      return ({
        running: 'run',
        done: 'done',
        fixing: 'warn',
        incomplete: 'error',
        blocked: 'error',
        error: 'error',
        pending: 'idle',
        idle: 'idle',
      }[status] ?? 'idle')
    }

    function challengeStage(challenge) {
      if (challenge.status === 'solved') return '已解出'
      if (challenge.submissionStatus === 'submitting') return '自动提交中'
      if (challenge.submissionStatus === 'queued') return '排队等待提交'
      if (challenge.needsRemote === null && challenge.status === 'waiting_remote') return '等待远程环境 · 平台未标明'
      if (challenge.status === 'candidate') return '候选 flag · 待验证'
      if (challenge.status === 'waiting_remote') return '等待远程环境'
      if (challenge.status === 'solving') {
        if (challenge.solverRunning) return '解题中'
        if (challenge.awaitingAttention) return '需要你查看会话'
        return '已暂停 · 待继续'
      }
      if (challenge.status === 'creating') return '准备中'
      if (challenge.status === 'error') return '出错'
      return challenge.status
    }

    function challengeTone(challenge) {
      if (challenge.status === 'solved') return 'solved'
      if (challenge.submissionStatus === 'submitting') return 'submitting'
      if (challenge.status === 'candidate') return 'candidate'
      if (challenge.status === 'waiting_remote') return 'waiting'
      if (challenge.status === 'error') return 'error'
      if (challenge.status === 'solving' && challenge.solverRunning) return 'solving'
      if (challenge.status === 'solving' && challenge.awaitingAttention) return 'attention'
      return 'normal'
    }

    function groupStorageKey(root, id) { return `dsh-ctf-group:${root ?? ''}:${id}` }

    function readGroupOpen(root, id) {
      try {
        const value = sessionStorage.getItem(groupStorageKey(root, id))
        return value !== '0'
      } catch { return true }
    }

    function CollapsibleGroup({ id, title, count, tone, root, children }) {
      const [open, setOpen] = useState(() => readGroupOpen(root, id))
      useEffect(() => { setOpen(readGroupOpen(root, id)) }, [root, id])
      const toggle = () => {
        const next = !open
        setOpen(next)
        try { sessionStorage.setItem(groupStorageKey(root, id), next ? '1' : '0') } catch { /* ignore */ }
      }
      return h('div', { className: 'dsh-ctf-group' },
        h('button', {
          type: 'button',
          className: 'dsh-ctf-group-head',
          'aria-expanded': open,
          onClick: toggle,
        },
          h('span', { className: `dsh-ctf-caret${open ? ' is-open' : ''}`, 'aria-hidden': true }, h(CaretIcon)),
          h('span', { className: 'dsh-ctf-group-title' }, title),
          count === null || count === undefined ? null : h('span', { className: 'dsh-ctf-group-count' }, String(count)),
          tone ? h('span', { className: `dsh-ctf-dot is-${tone}` }) : null,
        ),
        open ? h('div', { className: 'dsh-ctf-group-body' }, children) : null,
      )
    }

    function Style() {
      return h('style', { dangerouslySetInnerHTML: { __html: CSS } })
    }

    /** DSH 风格简笔画图标：喇叭 + 声波；静音时画一道斜线。 */
    function SoundIcon({ muted }) {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M2.5 6h2l3-2.4v8.8l-3-2.4h-2z' }),
        muted
          ? h('path', { d: 'M10.2 6.2l3 3.6M13.2 6.2l-3 3.6' })
          : h('path', { d: 'M10.2 5.6c.9.7 1.4 1.5 1.4 2.4s-.5 1.7-1.4 2.4' }),
      )
    }

    function FooterAction(props) {
      return h(React.Fragment, null,
        h(Style),
        h('button', {
          type: 'button',
          className: 'dsh-ctf-footer-action',
          title: '进入 CTF 模式',
          onClick: enterMode,
        },
          h('span', { className: 'dsh-ctf-footer-glyph', 'aria-hidden': true }, '⚑'),
          props?.wide ? h('span', null, 'CTF 模式') : null,
        ),
      )
    }

    function RoleButton({ role, onOpen }) {
      if (!role?.sessionId) return null
      return h('button', {
        type: 'button',
        className: 'dsh-ctf-role',
        onClick: () => onOpen(role.sessionId),
        title: '打开这个会话',
      },
        h('span', { className: `dsh-ctf-dot is-${roleTone(role.status)}` }),
        h('span', { className: 'dsh-ctf-role-label' }, role.label),
        h('span', { className: 'dsh-ctf-role-status' }, roleLabel(role.status)),
      )
    }

    function CtfSidebar(props) {
      const state = useStoreState()
      const snap = state.snapshot
      const solvedCount = (snap?.challenges ?? []).filter(challenge => challenge.status === 'solved').length
      const theory = snap?.theory
      const theoryIncomplete = Boolean(theory) && (
        theory.questionCount === 0 ||
        theory.decisions < theory.questionCount ||
        Object.keys(theory.submissions || {}).length < theory.questionCount
      )
      const theoryBusy = (theory?.roles ?? []).some(role => role.status === 'running')
      const showTheoryRetry = Boolean(theory) && !theoryBusy && theory.phase !== 'done' && theoryIncomplete &&
        (Boolean(theory.error) || ['platform', 'solving', 'judging', 'submitting', 'needs_review'].includes(theory.phase))
      const reportResumable = Boolean(snap?.report) && (
        snap.report.phase === 'blocked' ||
        (snap.report.phase === 'merging' && snap.report.leadStatus !== 'running')
      )
      if (!state.active) return null
      if (props?.collapsed) {
        return h('aside', { className: 'dsh-ctf-sidebar is-collapsed', 'data-window-drag': true },
          h(Style),
          h('button', {
            type: 'button',
            className: 'dsh-ctf-collapsed-btn',
            title: '展开 CTF 导航',
            onClick: () => { try { runtimeCtx.layout?.toggleSidebar?.() } catch { /* ignore */ } },
          }, '⚑'),
        )
      }
      return h('aside', { className: 'dsh-ctf-sidebar' },
        h(Style),
        h('div', { className: 'dsh-ctf-sidebar-head', 'data-window-drag': true },
          h('div', null,
            h('div', { className: 'dsh-ctf-kicker' }, 'DSH · CTF MODE'),
            h('div', { className: 'dsh-ctf-title' }, 'oh-my-dsh-ctf'),
          ),
          h('span', { className: 'dsh-ctf-esc-hint' }, 'Esc 退出'),
        ),
        !snap?.initialized
          ? h('div', { className: 'dsh-ctf-sidebar-empty' },
              state.loading ? h('p', null, '正在读取状态…') : h(React.Fragment, null,
                h('p', { className: 'dsh-ctf-muted' }, '还没有初始化 CTF 工作区。'),
                state.error ? h('p', { className: 'dsh-ctf-error' }, state.error) : null,
                h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-primary', onClick: () => openDialog({ type: 'init' }) }, '选择根目录并初始化'),
              ))
          : h('div', { className: 'dsh-ctf-sidebar-scroll' },
              h('div', { className: 'dsh-ctf-rootpath', title: snap.root }, snap.root),
              state.error ? h('div', { className: 'dsh-ctf-inline-error' }, state.error) : null,

              h('section', { className: 'dsh-ctf-section' },
                h('div', { className: 'dsh-ctf-section-head' },
                  h('span', { className: 'dsh-ctf-section-title' }, '理论题'),
                  snap.theory?.questionCount ? h('span', { className: 'dsh-ctf-count' }, `${snap.theory.questionCount} 题`) : null,
                ),
                !snap.theory
                  ? h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-primary dsh-ctf-full', onClick: () => openDialog({ type: 'theory' }) }, '接入平台并开始')
                  : h('div', { className: 'dsh-ctf-theory' },
                      h('div', { className: 'dsh-ctf-phase' }, phaseLabelTheory(snap.theory.phase)),
                      snap.theory.phase === 'judging' || (snap.theory.judgeActive || 0) > 0
                        ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, `${snap.theory.decisions} / ${snap.theory.questionCount} 已裁决`)
                        : null,
                      snap.theory.phase === 'solving' && ((snap.theory.judgeActive || 0) > 0 || (snap.theory.judgeQueued || 0) > 0)
                        ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, `分歧题并行裁决：${snap.theory.judgeActive || 0} 道处理中${snap.theory.judgeQueued ? `，${snap.theory.judgeQueued} 道排队` : ''}`)
                        : null,
                      snap.theory.platform ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, snap.theory.platform.account) : null,
                      snap.theory.error ? h('div', { className: 'dsh-ctf-inline-error' }, snap.theory.error) : null,
                      showTheoryRetry
                        ? h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-full', onClick: () => { void retryTheory() } }, '重试未完成的步骤')
                        : null,
                      ...snap.theory.roles
                        .filter(role => role.key !== 'full' && !/^part\d+$/.test(role.key))
                        .map(role => h(RoleButton, { key: role.key, role, onOpen: openSession })),
                      (() => {
                        const answerRoles = snap.theory.roles.filter(role => role.key === 'full' || /^part\d+$/.test(role.key))
                        if (!answerRoles.length) return null
                        const tone = answerRoles.some(role => role.status === 'running') ? 'run'
                          : answerRoles.some(role => role.status === 'incomplete') ? 'error' : 'done'
                        return h(CollapsibleGroup, {
                          key: 'theory-answers',
                          id: 'theory-answers',
                          root: snap.root,
                          title: '作答会话',
                          count: answerRoles.length,
                          tone,
                        }, ...answerRoles.map(role => h(RoleButton, { key: role.key, role, onOpen: openSession })))
                      })(),
                    ),
              ),

              h('section', { className: 'dsh-ctf-section' },
                h('div', { className: 'dsh-ctf-section-head' },
                  h('span', { className: 'dsh-ctf-section-title' }, 'CTF 实战题'),
                  h('button', { type: 'button', className: 'dsh-ctf-plus', onClick: () => openDialog({ type: 'challenge-import' }) }, '接入平台'),
                  h('button', { type: 'button', className: 'dsh-ctf-plus', onClick: () => openDialog({ type: 'new-challenge' }) }, '＋ 新题目'),
                ),
                snap.ctfImport
                  ? h('div', { className: 'dsh-ctf-import' },
                      h('div', { className: 'dsh-ctf-muted dsh-ctf-small' },
                        `平台拉题：${challengeImportLabel(snap.ctfImport.phase, snap.ctfImport.sync)}`
                        + (snap.ctfImport.importedCount ? `（已建 ${snap.ctfImport.importedCount} 题）` : ''),
                      ),
                      snap.ctfImport.sessionId
                        ? h(RoleButton, {
                            role: { sessionId: snap.ctfImport.sessionId, label: '平台接入', status: snap.ctfImport.roleStatus || 'idle' },
                            onOpen: openSession,
                          })
                        : null,
                      h('button', {
                        type: 'button',
                        className: 'dsh-ctf-btn dsh-ctf-btn-primary dsh-ctf-full',
                        disabled: ['platform', 'importing'].includes(snap.ctfImport.phase),
                        title: '让 agent0 再上平台查看一次，只拉取新题',
                        onClick: () => { void syncChallengeImport() },
                      }, ['platform', 'importing'].includes(snap.ctfImport.phase) ? 'agent0 正在检查…' : '检查新题'),
                      h('label', { className: 'dsh-ctf-switch' },
                        h('input', {
                          type: 'checkbox',
                          checked: Boolean(snap.ctfImport.autoSubmit),
                          onChange: event => { void setAutoSubmit(event.target.checked) },
                        }),
                        h('span', null, '自动提交（agent0 代为提交）'),
                      ),
                      snap.ctfImport.autoSubmit && snap.ctfImport.queueCount
                        ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, `待提交 ${snap.ctfImport.queueCount} 个 flag`)
                        : null,
                      snap.ctfImport.submittingChallengeId
                        ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, 'agent0 正在提交，超时 5 分钟自动回落')
                        : null,
                      snap.ctfImport.error ? h('div', { className: 'dsh-ctf-inline-error' }, snap.ctfImport.error) : null,
                      !snap.ctfImport.finished && (snap.ctfImport.roleStatus !== 'running')
                        ? h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-full', onClick: () => { void retryChallengeImport() } }, '重试拉题')
                        : null,
                    )
                  : null,
                (snap.challenges ?? []).length === 0
                  ? h('div', { className: 'dsh-ctf-muted dsh-ctf-empty' }, '还没有实战题。点“＋ 新题目”添加一道。')
                  : (snap.categories ?? []).filter(category => snap.challenges.some(c => c.category === category))
                      .concat(snap.challenges.some(c => !(snap.categories ?? []).includes(c.category)) ? [UNLISTED_CATEGORY] : [])
                      .map(category => {
                        const isUnlisted = category === UNLISTED_CATEGORY
                        const items = snap.challenges.filter(c => isUnlisted
                          ? !(snap.categories ?? []).includes(c.category)
                          : c.category === category)
                        if (!items.length) return null
                        const anyRunning = items.some(item => item.solverRunning)
                        const anyCandidates = items.some(item => item.status === 'candidate')
                        return h(CollapsibleGroup, {
                          key: category,
                          id: `category:${category}`,
                          root: snap.root,
                          title: isUnlisted ? '其他方向' : category,
                          count: items.length,
                          tone: anyRunning ? 'run' : anyCandidates ? 'warn' : null,
                        },
                          ...items.map(challenge => {
                            const tone = challengeTone(challenge)
                            return h('div', { key: challenge.id, className: `dsh-ctf-challenge is-${tone}` },
                              h('button', {
                                type: 'button',
                                className: 'dsh-ctf-challenge-main',
                                disabled: !challenge.solverSessionId,
                                title: '打开解题会话',
                                onClick: () => openSession(challenge.solverSessionId),
                              },
                                h('span', { className: 'dsh-ctf-challenge-title' }, challenge.title),
                                h('span', { className: 'dsh-ctf-challenge-meta' },
                                  h('span', { className: 'dsh-ctf-stage' }, challengeStage(challenge)),
                                  challenge.source === 'platform' ? h('span', { className: 'dsh-ctf-tag' }, '平台') : null,
                                  challenge.needsRemote === null ? h('span', { className: 'dsh-ctf-tag' }, '远程未知') : null,
                                  challenge.needsRemote ? h('span', { className: 'dsh-ctf-tag' }, '远程') : null,
                                  challenge.status === 'solved' ? h('span', { className: 'dsh-ctf-flagmark' }, '⚑') : null,
                                ),
                              ),
                              h('button', {
                                type: 'button',
                                className: 'dsh-ctf-detail-btn',
                                title: '题目详情与 flag 验证',
                                onClick: () => openChallengeDialog(challenge.id),
                              }, '⋯'),
                            )
                          }),
                        )
                      }),
              ),

              h('section', { className: 'dsh-ctf-section' },
                h('div', { className: 'dsh-ctf-section-head' },
                  h('span', { className: 'dsh-ctf-section-title' }, '最终题解wp'),
                  h('span', { className: 'dsh-ctf-count' }, `${snap.challenges.filter(c => c.status === 'solved').length} 题已解`),
                ),
                !snap.report
                  ? h(React.Fragment, null,
                      h('p', { className: 'dsh-ctf-muted dsh-ctf-small' }, '上传比赛模板，为每道已解题分配一个写手，最后由 agent0 合并总稿。'),
                      h('button', {
                        type: 'button',
                        className: 'dsh-ctf-btn dsh-ctf-btn-primary dsh-ctf-full',
                        disabled: solvedCount === 0,
                        title: solvedCount === 0 ? '请先确认至少一道已解出的实战题' : '',
                        onClick: () => openDialog({ type: 'report' }),
                      }, '生成题解'),
                    )
                  : h('div', { className: 'dsh-ctf-report' },
                      h('div', { className: 'dsh-ctf-phase' }, phaseLabelReport(snap.report.phase)),
                      snap.report.template?.name ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, `模板：${snap.report.template.name}`) : null,
                      snap.report.error ? h('div', { className: 'dsh-ctf-inline-error' }, snap.report.error) : null,
                      snap.report.leadSessionId ? h(RoleButton, { role: { sessionId: snap.report.leadSessionId, label: '报告总编', status: snap.report.leadStatus || 'idle' }, onOpen: openSession }) : null,
                      (() => {
                        const writers = snap.report.writers ?? []
                        if (!writers.length) return null
                        const tone = writers.some(writer => writer.status === 'running') ? 'run'
                          : writers.every(writer => writer.status === 'done') ? 'done' : 'idle'
                        return h(CollapsibleGroup, {
                          key: 'report-writers',
                          id: 'report-writers',
                          root: snap.root,
                          title: '写手',
                          count: writers.length,
                          tone,
                        }, ...writers.map(writer => h(RoleButton, {
                          key: writer.challengeId,
                          role: { sessionId: writer.sessionId, label: `写手 · ${writer.title}`, status: writer.status },
                          onOpen: openSession,
                        })))
                      })(),
                      snap.report.outputs ? h('div', { className: 'dsh-ctf-outputs' },
                        h('div', { className: 'dsh-ctf-output-title' }, '总稿文件'),
                        ...Object.entries(snap.report.outputs).filter(([, value]) => value).map(([kind, value]) =>
                          h('button', {
                            key: kind,
                            type: 'button',
                            className: 'dsh-ctf-output-line is-clickable',
                            title: `打开所在目录：${value}`,
                            onClick: () => { void revealPath(value) },
                          }, `总WP.${kind}`)),
                      ) : null,
                      (['done', 'blocked'].includes(snap.report.phase) || reportResumable)
                        ? h(React.Fragment, null,
                            reportResumable
                              ? h('button', {
                                  type: 'button',
                                  className: 'dsh-ctf-btn dsh-ctf-btn-primary dsh-ctf-full',
                                  onClick: () => { void resumeReport() },
                                }, '继续导出')
                              : null,
                            ['done', 'blocked'].includes(snap.report.phase)
                              ? h('button', {
                                  type: 'button',
                                  className: 'dsh-ctf-btn dsh-ctf-full',
                                  disabled: solvedCount === 0,
                                  onClick: () => openDialog({ type: 'report' }),
                                }, '重新生成题解')
                              : null,
                          )
                        : null,
                    ),
              ),
            ),
        h('div', { className: 'dsh-ctf-sidebar-foot' },
          h('button', {
            type: 'button',
            className: 'dsh-ctf-sound-btn',
            title: state.sound ? '关闭提示音' : '开启提示音',
            'aria-pressed': Boolean(state.sound),
            onClick: () => {
              const next = !state.sound
              persistSound(next)
              setStore({ sound: next })
            },
          }, h(SoundIcon, { muted: !state.sound })),
          h('button', { type: 'button', className: 'dsh-ctf-exit-btn', onClick: () => openDialog({ type: 'reset' }) }, '更换 CTF 根目录'),
          h('button', { type: 'button', className: 'dsh-ctf-exit-btn', onClick: exitMode }, '← 退出 CTF 模式'),
        ),
      )
    }

    function DialogFrame({ title, onClose, children, wide }) {
      return h('div', {
        className: 'dsh-ctf-modal-backdrop',
        onMouseDown: event => { if (event.target === event.currentTarget) onClose() },
      },
        h('div', {
          className: `dsh-ctf-modal${wide ? ' is-wide' : ''}`,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
        },
          h('div', { className: 'dsh-ctf-modal-head' },
            h('strong', null, title),
            h('button', { type: 'button', className: 'dsh-ctf-modal-close', 'aria-label': '关闭', onClick: onClose }, '×'),
          ),
          h('div', { className: 'dsh-ctf-modal-body' }, children),
        ),
      )
    }

    function ErrorLine({ message }) {
      return message ? h('div', { className: 'dsh-ctf-form-error' }, message) : null
    }

    function InitDialog({ onClose }) {
      const state = useStoreState()
      const [root, setRoot] = useState(state.snapshot?.root || '')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function pick() {
        try {
          const picked = await runtimeCtx.uiWorkspace.pickDirectory()
          if (picked) setRoot(picked)
        } catch (err) {
          setError(err?.message ?? String(err))
        }
      }
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const data = await api('/init', { method: 'POST', body: { root } })
          acceptSnapshot(data)
          try { localStorage.setItem(LAST_ROOT_KEY, data.root || root) } catch { /* ignore */ }
          onClose()
          openFreshCtfSession(data.workspaceIds)
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      return h(DialogFrame, { title: '初始化 CTF 工作区', onClose },
        h('form', { className: 'dsh-ctf-form', onSubmit: submit },
          h('p', { className: 'dsh-ctf-muted' }, '选一个目录作为 CTF 根目录，下面会创建并注册三个 DSH 工作区：理论题、CTF、最终题解wp。已有文件不会被覆盖。'),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, 'CTF 根目录'),
            h('div', { className: 'dsh-ctf-path-row' },
              h('input', { type: 'text', value: root, placeholder: '/path/to/ctf', onChange: e => setRoot(e.target.value), autoFocus: true }),
              h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: pick }, '选择目录…'),
            ),
          ),
          h('p', { className: 'dsh-ctf-hint' }, '初始化后，CTF 模式会收起原生侧栏并显示三板块导航；按 Esc 退出。'),
          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy || !root.trim() }, busy ? '初始化中…' : '初始化并进入 CTF 模式'),
          ),
        ),
      )
    }

    function NewChallengeDialog({ onClose }) {
      const state = useStoreState()
      const categories = state.snapshot?.categories?.length ? state.snapshot.categories : ['Web', 'Pwn', 'Re', 'Crypto', 'Misc']
      const [category, setCategory] = useState(categories[0])
      const [customCategory, setCustomCategory] = useState('')
      const [title, setTitle] = useState('')
      const [description, setDescription] = useState('')
      const [needsRemote, setNeedsRemote] = useState(false)
      const [files, setFiles] = useState([])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const fileRef = useRef(null)
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
        if (totalBytes > 200 * 1024 * 1024) {
          setError('附件总大小不能超过 200 MB')
          return
        }
        setBusy(true)
        setError(null)
        try {
          const selectedCategory = category === CUSTOM_CATEGORY ? customCategory.trim() : category
          const attachments = []
          for (const file of files) {
            attachments.push({ name: file.name, dataBase64: await fileToBase64(file) })
          }
          const data = await api('/challenge/create', {
            method: 'POST',
            body: { category: selectedCategory, title, description, needsRemote, attachments },
          })
          acceptSnapshot(data)
          addToast('题目已创建，独立解题会话已派发', 'info')
          onClose()
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      return h(DialogFrame, { title: '新增 CTF 实战题', onClose, wide: true },
        h('form', { className: 'dsh-ctf-form', onSubmit: submit },
          h('p', { className: 'dsh-ctf-muted' }, '代码会在 CTF/<方向>/<题目名>/ 下建立题目目录，并派一个独立解题会话。'),
          h('div', { className: 'dsh-ctf-two-col' },
            h('label', { className: 'dsh-ctf-field' },
              h('span', null, '方向'),
              h('select', { value: category, onChange: e => setCategory(e.target.value) },
                ...categories.map(item => h('option', { key: item, value: item }, item)),
                h('option', { value: CUSTOM_CATEGORY }, '更多（自定义方向）'),
              ),
            ),
            category === CUSTOM_CATEGORY
              ? h('label', { className: 'dsh-ctf-field' },
                  h('span', null, '自定义方向'),
                  h('input', { type: 'text', value: customCategory, onChange: e => setCustomCategory(e.target.value), placeholder: '例如 Blockchain', autoFocus: true }),
                )
              : h('div'),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '题目名称'),
            h('input', { type: 'text', value: title, onChange: e => setTitle(e.target.value), placeholder: '题目名称', required: true }),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '题目描述'),
            h('textarea', { rows: 8, value: description, onChange: e => setDescription(e.target.value), placeholder: '原始题面、附件说明、远程环境说明…', required: true }),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '附件（可多选，大小合计不超过 200 MB）'),
            h('input', {
              ref: fileRef,
              type: 'file',
              multiple: true,
              onChange: e => setFiles(Array.from(e.target.files || [])),
            }),
          ),
          files.length
            ? h('div', { className: 'dsh-ctf-attachment-preview' },
                ...files.map(file => h('span', { key: `${file.name}-${file.size}`, className: 'dsh-ctf-file-chip' }, `${file.name} · ${formatBytes(file.size)}`)),
              )
            : null,
          h('label', { className: 'dsh-ctf-check' },
            h('input', { type: 'checkbox', checked: needsRemote, onChange: e => setNeedsRemote(e.target.checked) }),
            h('span', null, '需要远程环境'),
          ),
          h('p', { className: 'dsh-ctf-hint' }, '需要远程且有附件：先本地分析；没有附件：直接停下来等。不需要远程：立即开始解题。'),
          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy }, busy ? '创建中…' : '创建题目并派发'),
          ),
        ),
      )
    }

    function ChallengeImportDialog({ onClose }) {
      const state = useStoreState()
      const [url, setUrl] = useState('')
      const [account, setAccount] = useState('')
      const [password, setPassword] = useState('')
      const [autoSubmit, setAutoSubmitChecked] = useState(() => Boolean(state.snapshot?.settings?.autoSubmitFlag))
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const data = await api('/challenge/import/start', { method: 'POST', body: { url, account, password, autoSubmit } })
          acceptSnapshot(data)
          addToast('实战题平台接入会话已启动；agent0 会自行登录、拉题并建目录', 'info')
          onClose()
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      return h(DialogFrame, { title: '接入平台并自动拉题', onClose },
        h('form', { className: 'dsh-ctf-form', onSubmit: submit },
          h('p', { className: 'dsh-ctf-muted' }, 'agent0 会用以下信息登录平台并自行适配。它负责只读拉题和下载附件；每道题会创建与手动建题相同的目录并立刻启动解题会话。它不会擅自启动靶机。'),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '平台地址'),
            h('input', { type: 'url', value: url, onChange: e => setUrl(e.target.value), placeholder: 'https://ctf.example.com', required: true, autoFocus: true }),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '账号'),
            h('input', { type: 'text', value: account, onChange: e => setAccount(e.target.value), required: true }),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '密码'),
            h('input', { type: 'password', value: password, onChange: e => setPassword(e.target.value), required: true }),
          ),
          h('label', { className: 'dsh-ctf-switch' },
            h('input', { type: 'checkbox', checked: autoSubmit, onChange: e => setAutoSubmitChecked(e.target.checked) }),
            h('span', null, '自动提交：由 agent0 代为在平台提交 flag 并回传结果'),
          ),
          h('p', { className: 'dsh-ctf-hint' }, '自动提交默认关闭；部分比赛禁止脚本提交，可能判违规。导入完成后也可以在侧栏随时开关。'),
          h('p', { className: 'dsh-ctf-hint' }, '密码会交给 agent0，因此会进入该会话历史；同时写入根目录 .ctf/secrets 中仅当前用户可读的文件。'),
          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy }, busy ? '启动中…' : '启动拉题'),
          ),
        ),
      )
    }

    function TheoryDialog({ onClose }) {
      const [url, setUrl] = useState('')
      const [account, setAccount] = useState('')
      const [password, setPassword] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const data = await api('/theory/start', { method: 'POST', body: { url, account, password } })
          acceptSnapshot(data)
          addToast('理论题平台接入会话已启动；agent0 会自行登录并拉题', 'info')
          onClose()
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      return h(DialogFrame, { title: '接入理论题平台', onClose },
        h('form', { className: 'dsh-ctf-form', onSubmit: submit },
          h('p', { className: 'dsh-ctf-muted' }, 'agent0 会用以下信息登录平台并自行适配。它负责拉题；之后由三个分段作答会话、一个全卷作答会话和一个裁决会话协作，最后由 agent0 提交答案。'),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '平台地址'),
            h('input', { type: 'url', value: url, onChange: e => setUrl(e.target.value), placeholder: 'https://ctf.example.com', required: true, autoFocus: true }),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '账号'),
            h('input', { type: 'text', value: account, onChange: e => setAccount(e.target.value), required: true }),
          ),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '密码'),
            h('input', { type: 'password', value: password, onChange: e => setPassword(e.target.value), required: true }),
          ),
          h('p', { className: 'dsh-ctf-hint' }, '密码会作为会话初始信息交给 agent0，因此也会进入该会话的历史记录；同时写入根目录 .ctf/secrets 中仅当前用户可读的文件。不要在这里使用不信任的平台。'),
          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy }, busy ? '启动中…' : '启动理论题流程'),
          ),
        ),
      )
    }

    function ReportDialog({ onClose }) {
      const state = useStoreState()
      const solved = (state.snapshot?.challenges ?? []).filter(c => c.status === 'solved')
      const [file, setFile] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        if (!file) {
          setError('请选择比赛模板文件')
          return
        }
        if (state.snapshot?.report?.outputs &&
            !window.confirm('将重新生成并覆盖现有的总WP.md、总WP.docx、总WP.pdf，继续吗？')) {
          return
        }
        setBusy(true)
        setError(null)
        try {
          const data = await api('/report/start', {
            method: 'POST',
            body: { templateName: file.name, templateBase64: await fileToBase64(file) },
          })
          acceptSnapshot(data)
          addToast('已开始生成题解；agent0 正在提取模板', 'info')
          onClose()
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      return h(DialogFrame, { title: '生成总题解', onClose },
        h('form', { className: 'dsh-ctf-form', onSubmit: submit },
          h('p', { className: 'dsh-ctf-muted' }, `将把当前 ${solved.length} 道已确认解出的实战题交给写手；每题一个写手。理论题不会写入题解。`),
          h('label', { className: 'dsh-ctf-field' },
            h('span', null, '比赛模板'),
            h('input', {
              type: 'file',
              accept: '.docx,.md,.markdown,.pdf,.txt',
              onChange: e => setFile(e.target.files?.[0] ?? null),
              required: true,
            }),
          ),
          h('p', { className: 'dsh-ctf-hint' }, '不同比赛使用不同模板；模板由你每次上传。也会重新生成总WP.md、总WP.docx、总WP.pdf。'),
          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy || !file }, busy ? '启动中…' : '上传模板并开始'),
          ),
        ),
      )
    }

    function ResetDialog({ onClose }) {
      const state = useStoreState()
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function reset() {
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const data = await api('/reset', { method: 'POST', body: {} })
          acceptSnapshot(data)
          setStore({ dialog: { type: 'init' } })
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      return h(DialogFrame, { title: '更换 CTF 根目录', onClose },
        h('div', { className: 'dsh-ctf-form' },
          h('p', { className: 'dsh-ctf-muted' }, '这会退出当前 CTF 根目录并回到初始化。旧目录里的文件、三个 DSH 工作区及会话都会保留；重新选择旧目录会恢复原来的状态。'),
          state.snapshot?.root ? h('pre', { className: 'dsh-ctf-description' }, state.snapshot.root) : null,
          h('p', { className: 'dsh-ctf-hint' }, '如果有 CTF 会话仍在运行，需要先等待结束或停止。'),
          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '取消'),
            h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy, onClick: reset }, busy ? '处理中…' : '更换根目录'),
          ),
        ),
      )
    }

    function ChallengeDialog({ challengeId, onClose }) {
      const state = useStoreState()
      const challenge = state.snapshot?.challenges?.find(item => item.id === challengeId)
      const [remoteText, setRemoteText] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      if (!challenge) {
        return h(DialogFrame, { title: '题目详情', onClose }, h('p', null, '题目不存在或状态已更新。'))
      }
      async function submitRemote(event) {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const data = await api('/challenge/remote', { method: 'POST', body: { challengeId, text: remoteText } })
          acceptSnapshot(data)
          setRemoteText('')
          addToast('远程环境信息已发送，解题会话已唤醒', 'info')
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      async function verify(verdict) {
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const data = await api('/challenge/verify', { method: 'POST', body: { challengeId, verdict } })
          acceptSnapshot(data)
        } catch (err) {
          setError(err?.message ?? String(err))
        } finally {
          setBusy(false)
        }
      }
      async function copyFlag(flag) {
        try {
          await navigator.clipboard.writeText(flag)
          addToast('flag 已复制', 'info')
        } catch (err) {
          setError('复制失败：请手动选中复制')
        }
      }
      const isSolved = challenge.status === 'solved'
      const canValidate = challenge.status === 'candidate' && challenge.candidateFlag
      const compact = isSolved || Boolean(canValidate)
      const submissionLine = challenge.submissionStatus === 'submitting'
        ? '自动提交中：agent0 正在向平台提交，超过 5 分钟会自动回落到手动验证。'
        : challenge.submissionStatus === 'queued'
          ? '已排队，等待 agent0 空闲后自动提交。'
          : challenge.submissionStatus === 'failed' || challenge.submissionStatus === 'unknown'
            ? `自动提交未成功：${challenge.submissionMessage || '请手动验证'}`
            : challenge.submissionStatus === 'rejected'
              ? `平台判定错误：${challenge.submissionMessage || 'flag 不正确'}`
              : null
      return h(DialogFrame, { title: `${challenge.category} / ${challenge.title}`, onClose, wide: !compact },
        h('div', { className: 'dsh-ctf-detail' },
          h('div', { className: 'dsh-ctf-detail-top' },
            h('span', { className: `dsh-ctf-badge is-${challengeTone(challenge)}` }, challengeStage(challenge)),
            h('span', { className: 'dsh-ctf-detail-path' }, `CTF/${challenge.relativeDir}`),
          ),
          challenge.error ? h('div', { className: 'dsh-ctf-form-error' }, challenge.error) : null,

          canValidate ? h('div', { className: 'dsh-ctf-candidate' },
            h('div', { className: 'dsh-ctf-candidate-title' }, '候选 flag'),
            h('div', { className: 'dsh-ctf-flag-row' },
              h('code', { className: 'dsh-ctf-flag is-highlight' }, challenge.candidateFlag),
              h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-primary', onClick: () => copyFlag(challenge.candidateFlag) }, '复制'),
            ),
            submissionLine ? h('div', { className: 'dsh-ctf-submit-line' }, submissionLine) : null,
            h('div', { className: 'dsh-ctf-verify-actions' },
              h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-good', disabled: busy, onClick: () => verify('correct') }, '正确'),
              h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-bad', disabled: busy, onClick: () => verify('incorrect') }, '不正确'),
            ),
            challenge.candidateEvidence
              ? h('details', { className: 'dsh-ctf-evidence-fold' },
                  h('summary', null, '查看上报理由'),
                  h('pre', { className: 'dsh-ctf-evidence' }, challenge.candidateEvidence),
                )
              : null,
          ) : null,

          isSolved ? h('div', { className: 'dsh-ctf-solvedbox' },
            h('div', { className: 'dsh-ctf-candidate-title' }, '本题已解出'),
            h('div', { className: 'dsh-ctf-flag-row' },
              h('code', { className: 'dsh-ctf-flag is-highlight' }, challenge.finalFlag || ''),
              h('button', { type: 'button', className: 'dsh-ctf-btn dsh-ctf-btn-primary', onClick: () => copyFlag(challenge.finalFlag || '') }, '复制'),
            ),
            submissionLine ? h('div', { className: 'dsh-ctf-submit-line' }, submissionLine) : null,
            h('div', { className: 'dsh-ctf-muted dsh-ctf-small' },
              `wp.md ${challenge.files?.hasWp ? '已生成' : '待补'} · 解题脚本 ${challenge.files?.hasScripts ? '已生成' : '待补'}`),
          ) : null,

          compact ? null : h('section', { className: 'dsh-ctf-detail-section' },
            h('h4', null, '题目描述'),
            h('pre', { className: 'dsh-ctf-description' }, challenge.description || ''),
          ),
          compact ? null : h('section', { className: 'dsh-ctf-detail-section' },
            h('h4', null, '附件'),
            (challenge.attachments ?? []).length
              ? h('ul', { className: 'dsh-ctf-filelist' }, ...challenge.attachments.map(file => h('li', { key: file.file }, `${file.file} · ${formatBytes(file.size)}`)))
              : h('div', { className: 'dsh-ctf-muted' }, '本题没有附件（题目描述中会标明）。'),
          ),
          compact ? null : h('section', { className: 'dsh-ctf-detail-section' },
            h('h4', null, '进度'),
            h('div', { className: 'dsh-ctf-progress-grid' },
              h('span', null, '解题脚本'), h('strong', null, challenge.files?.hasScripts ? '已生成' : '待补'),
              h('span', null, 'wp.md'), h('strong', null, challenge.files?.hasWp ? '已生成' : '待补'),
              h('span', null, '本题flag.txt'), h('strong', null, challenge.files?.hasFlag ? '已生成' : '待确认'),
            ),
            challenge.remoteText ? h('div', { className: 'dsh-ctf-remote-note' },
              h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, '已提供的远程环境'),
              h('pre', null, challenge.remoteText),
            ) : null,
          ),

          !compact && (challenge.needsRemote || challenge.status === 'waiting_remote')
            ? h('form', { className: 'dsh-ctf-remote-form', onSubmit: submitRemote },
                h('h4', null, '提供远程环境'),
                challenge.remoteReason ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, `解题会话：${challenge.remoteReason}`) : null,
                h('textarea', {
                  rows: 3,
                  value: remoteText,
                  onChange: e => setRemoteText(e.target.value),
                  placeholder: '贴入 URL、host:port、连接说明或凭据；例如 http://… 或 nc host 1234',
                }),
                h('div', { className: 'dsh-ctf-form-actions' },
                  h('button', { type: 'submit', className: 'dsh-ctf-btn dsh-ctf-btn-primary', disabled: busy || !remoteText.trim() }, busy ? '提交中…' : '已开启远程环境并继续'),
                ),
              )
            : null,

          h(ErrorLine, { message: error }),
          h('div', { className: 'dsh-ctf-form-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-ctf-btn dsh-ctf-btn-primary',
              disabled: !challenge.solverSessionId,
              onClick: () => { onClose(); void openSession(challenge.solverSessionId) },
            }, '打开解题会话'),
            h('button', { type: 'button', className: 'dsh-ctf-btn', onClick: onClose }, '关闭'),
          ),
        ),
      )
    }

    function WpDocIcon() {
      return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 2.5h5l3 3v8H4z' }),
        h('path', { d: 'M9 2.5v3h3' }),
        h('path', { d: 'M5.8 8.2h4.4M5.8 10.6h4.4' }),
      )
    }

    function TreeIcon() {
      return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M2.5 3.5h4v3h-4zM9.5 2.5h4v3h-4zM9.5 8h4v3h-4zM9.5 13h4' }),
        h('path', { d: 'M6.5 5h1.5M11.5 5.5V8M11.5 11v1.5M4.5 6.5V13h4' }),
      )
    }

    function CaretIcon() {
      return h('svg', { width: 11, height: 11, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M6 3.5L10.5 8 6 12.5' }),
      )
    }

    function FolderIcon({ open }) {
      return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M2 4.2c0-.4.3-.7.7-.7h3.1l1.2 1.4h6.3c.4 0 .7.3.7.7v1.1H2z' }),
        open ? h('path', { d: 'M2 6.7h12l-1.1 5.6H3.1z' }) : h('path', { d: 'M2 6.7h12v5.6H3.1c-.6 0-1.1-.5-1.1-1.1z' }),
      )
    }

    function FileLeafIcon() {
      return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 2.5h5l3 3v8H4z' }),
        h('path', { d: 'M9 2.5v3h3' }),
      )
    }

    const FILE_STATUS_LABEL = {
      solved: '已解出',
      candidate: '候选',
      solving: '解题中',
      waiting_remote: '等待远程',
      error: '出错',
      creating: '准备中',
    }

    function fileGroupKey(root, kind, id) { return `dsh-ctf-filegroup:${root ?? ''}:${kind}:${id}` }

    function readFileGroupOpen(root, kind, id, fallback) {
      try {
        const value = sessionStorage.getItem(fileGroupKey(root, kind, id))
        return value === null ? fallback : value === '1'
      } catch { return fallback }
    }

    function useFileGroupOpen(root, kind, id, fallback) {
      const [open, setOpen] = useState(() => readFileGroupOpen(root, kind, id, fallback))
      useEffect(() => { setOpen(readFileGroupOpen(root, kind, id, fallback)) }, [root, kind, id])
      const toggle = () => {
        const next = !open
        setOpen(next)
        try { sessionStorage.setItem(fileGroupKey(root, kind, id), next ? '1' : '0') } catch { /* ignore */ }
      }
      return [open, toggle]
    }

    function FileTreeNode({ node, depth, onReveal, root }) {
      const isDir = node.type === 'directory'
      const [open, toggleOpen] = useFileGroupOpen(root, 'tree', node.path, depth <= 2)
      const statusLabel = node.status ? (FILE_STATUS_LABEL[node.status] ?? node.status) : null
      return h('div', { className: 'dsh-ctf-ftree-node' },
        h('div', { className: 'dsh-ctf-ftree-row', style: { paddingLeft: `${depth * 12}px` } },
          isDir
            ? h('button', {
                type: 'button',
                className: `dsh-ctf-caret dsh-ctf-ftree-caret${open ? ' is-open' : ''}`,
                'aria-label': open ? `折叠 ${node.name}` : `展开 ${node.name}`,
                'aria-expanded': open,
                onClick: toggleOpen,
              }, h(CaretIcon))
            : h('span', { className: 'dsh-ctf-ftree-caret is-leaf', 'aria-hidden': true }, ''),
          h('button', {
            type: 'button',
            className: 'dsh-ctf-ftree-label',
            title: isDir ? `在文件管理器中打开：${node.path}` : `打开所在目录：${node.path}`,
            onClick: () => onReveal(node.path),
          },
            h('span', { className: `dsh-ctf-ftree-icon${isDir ? ' is-dir' : ''}`, 'aria-hidden': true },
              isDir ? h(FolderIcon, { open }) : h(FileLeafIcon),
            ),
            h('span', { className: `dsh-ctf-ftree-name${node.name === 'wp.md' ? ' is-wp' : ''}` }, node.name),
            statusLabel ? h('span', { className: `dsh-ctf-ftree-status is-${node.status}` }, statusLabel) : null,
            node.wp && isDir ? h('span', { className: 'dsh-ctf-ftree-wp' }, 'wp') : null,
          ),
        ),
        isDir && open && (node.children?.length ?? 0) > 0
          ? h('div', null, ...node.children.map(child => h(FileTreeNode, {
              key: child.path,
              node: child,
              depth: depth + 1,
              onReveal,
              root,
            })))
          : null,
        isDir && open && node.truncated
          ? h('div', { className: 'dsh-ctf-ftree-truncated', style: { paddingLeft: `${(depth + 1) * 12}px` } }, '… 还有更多条目未显示')
          : null,
      )
    }

    function WpGroup({ root, id, title, count, entries, onReveal }) {
      const [open, toggleOpen] = useFileGroupOpen(root, 'wp', id, false)
      return h('div', { className: 'dsh-ctf-wpgroup' },
        h('button', {
          type: 'button',
          className: 'dsh-ctf-wpgroup-head',
          'aria-expanded': open,
          onClick: toggleOpen,
        },
          h('span', { className: `dsh-ctf-caret${open ? ' is-open' : ''}`, 'aria-hidden': true }, h(CaretIcon)),
          h('span', { className: 'dsh-ctf-wpgroup-badge', 'aria-hidden': true }, title === '总题解' ? 'WP' : String(title).slice(0, 2).toUpperCase()),
          h('span', { className: 'dsh-ctf-wpgroup-title' }, title),
          h('span', { className: 'dsh-ctf-group-count' }, String(count)),
        ),
        open
          ? h('div', { className: 'dsh-ctf-wpgroup-body' }, ...entries.map(entry => h('button', {
              key: entry.id,
              type: 'button',
              className: 'dsh-ctf-wp-entry',
              title: `打开所在目录：${entry.path}`,
              onClick: () => onReveal(entry.path),
            },
              h('span', { className: 'dsh-ctf-wp-entry-label' }, entry.label),
              entry.status ? h('span', { className: `dsh-ctf-ftree-status is-${entry.status}` }, FILE_STATUS_LABEL[entry.status] ?? entry.status) : null,
              h('span', { className: 'dsh-ctf-wp-entry-open', 'aria-hidden': true }, '↗'),
            )))
          : null,
      )
    }

    function FilePanel({ state, onCollapse }) {
      const [files, setFiles] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(false)
      const updatedAt = state.snapshot?.updatedAt ?? null
      useEffect(() => {
        let alive = true
        setLoading(true)
        api('/files').then((data) => {
          if (!alive) return
          setFiles(data.files)
          setError(null)
        }).catch((err) => {
          if (alive) setError(err?.message ?? String(err))
        }).finally(() => {
          if (alive) setLoading(false)
        })
        return () => { alive = false }
      }, [updatedAt, state.active])

      const wpIndex = files?.wpIndex ?? []
      const tree = files?.tree
      const root = state.snapshot?.root ?? ''
      const categories = state.snapshot?.categories ?? []
      const reportEntries = wpIndex.filter(entry => entry.kind === 'report')
      const byCategory = new Map()
      for (const entry of wpIndex) {
        if (entry.kind !== 'challenge') continue
        const category = entry.category ?? '未分类'
        if (!byCategory.has(category)) byCategory.set(category, [])
        byCategory.get(category).push(entry)
      }
      const orderedCategories = [
        ...categories.filter(category => byCategory.has(category)),
        ...[...byCategory.keys()].filter(category => !categories.includes(category)),
      ]
      const hasWpIndex = reportEntries.length > 0 || byCategory.size > 0
      const [wpSectionOpen, toggleWpSection] = useFileGroupOpen(root, 'section', 'wp', true)
      const [treeSectionOpen, toggleTreeSection] = useFileGroupOpen(root, 'section', 'tree', true)
      return h('aside', { className: 'dsh-ctf-filepanel', 'aria-label': '文件与目录' },
        h('div', { className: 'dsh-ctf-filepanel-head' },
          h('div', { className: 'dsh-ctf-filepanel-title' }, '文件与目录'),
          h('button', {
            type: 'button',
            className: 'dsh-ctf-btn dsh-ctf-btn-subtle',
            title: '收起文件侧边栏',
            onClick: onCollapse,
          }, '收起 →'),
        ),
        h('div', { className: 'dsh-ctf-filepanel-body' },
          error ? h('div', { className: 'dsh-ctf-inline-error' }, error) : null,
          h('section', { className: 'dsh-ctf-filepanel-section is-wp' },
            h('button', {
              type: 'button',
              className: 'dsh-ctf-filepanel-section-toggle',
              'aria-expanded': wpSectionOpen,
              onClick: toggleWpSection,
            },
              h('span', { className: `dsh-ctf-caret${wpSectionOpen ? ' is-open' : ''}`, 'aria-hidden': true }, h(CaretIcon)),
              h('span', { className: 'dsh-ctf-filepanel-section-icon', 'aria-hidden': true }, h(WpDocIcon)),
              h('span', { className: 'dsh-ctf-filepanel-section-title' }, 'WP 索引'),
              h('span', { className: 'dsh-ctf-filepanel-section-count' }, String(wpIndex.length)),
            ),
            wpSectionOpen
              ? h(React.Fragment, null,
                  h('div', { className: 'dsh-ctf-filepanel-section-desc' }, '已生成的 WriteUp · 点击条目在文件管理器中打开所在目录'),
                  !files
                  ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, '正在读取…')
                  : hasWpIndex
                    ? h('div', { className: 'dsh-ctf-wp-tree' },
                        reportEntries.length
                          ? h(WpGroup, {
                              root,
                              id: 'report',
                              title: '总题解',
                              count: reportEntries.length,
                              entries: reportEntries,
                              onReveal: (target) => { void revealPath(target) },
                            })
                          : null,
                        ...orderedCategories.map(category => h(WpGroup, {
                          key: category,
                          root,
                          id: `cat:${category}`,
                          title: category,
                          count: byCategory.get(category).length,
                          entries: byCategory.get(category),
                          onReveal: (target) => { void revealPath(target) },
                        })),
                      )
                    : h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, '还没有生成 wp。'),
                )
              : null,
          ),
          h('section', { className: 'dsh-ctf-filepanel-section is-tree' },
            h('button', {
              type: 'button',
              className: 'dsh-ctf-filepanel-section-toggle',
              'aria-expanded': treeSectionOpen,
              onClick: toggleTreeSection,
            },
              h('span', { className: `dsh-ctf-caret${treeSectionOpen ? ' is-open' : ''}`, 'aria-hidden': true }, h(CaretIcon)),
              h('span', { className: 'dsh-ctf-filepanel-section-icon', 'aria-hidden': true }, h(TreeIcon)),
              h('span', { className: 'dsh-ctf-filepanel-section-title' }, '目录结构'),
            ),
            treeSectionOpen
              ? h(React.Fragment, null,
                  h('div', { className: 'dsh-ctf-filepanel-section-desc' }, '可视化目录 · 点击名称打开所在目录，▸/▾ 展开收起'),
                  loading && !files
                  ? h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, '正在读取目录…')
                  : tree
                    ? h('div', { className: 'dsh-ctf-ftree' }, h(FileTreeNode, {
                        node: tree,
                        depth: 0,
                        root,
                        onReveal: (target) => { void revealPath(target) },
                      }))
                    : h('div', { className: 'dsh-ctf-muted dsh-ctf-small' }, '暂无目录'),
                )
              : null,
          ),
        ),
      )
    }

    function HeaderFilesButton() {
      const state = useStoreState()
      if (!state.active || !state.snapshot?.initialized) return null
      return h('button', {
        type: 'button',
        className: 'dsh-ctf-header-files',
        title: '打开/收起 CTF 文件与目录侧边栏',
        'aria-pressed': Boolean(state.filePanel),
        onClick: () => toggleFilePanel(),
      }, '▤ 目录')
    }

    function SplashFlagMark() {
      return h('svg', { viewBox: '0 0 36 36', width: 88, height: 88, fill: 'none', 'aria-hidden': true },
        h('defs', null,
          h('linearGradient', { id: 'dshCtfSplashFlag', x1: '11', y1: '7', x2: '28', y2: '19', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#5EDDB7' }),
            h('stop', { offset: '1', stopColor: '#28AD89' }),
          ),
          h('mask', { id: 'dshCtfSplashCut', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 36, height: 36 },
            h('path', { d: 'M11 8.1h15.9l-2.8 4.35 2.8 4.35H11z', fill: '#fff' }),
            h('path', { d: 'M15.4 12.4l2.25 2.3 4.2-4.5', stroke: '#000', strokeWidth: 2.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          ),
        ),
        h('path', { d: 'M10.4 7.2v21', stroke: '#7C9BE3', strokeWidth: 2.4, strokeLinecap: 'round' }),
        h('path', { d: 'M10.4 8.1h15.9l-2.8 4.35 2.8 4.35H10.4z', fill: 'url(#dshCtfSplashFlag)', mask: 'url(#dshCtfSplashCut)' }),
        h('circle', { cx: 10.4, cy: 29.4, r: 1.35, fill: '#7C9BE3' }),
      )
    }

    function CtfSplash({ onDone }) {
      const doneRef = useRef(onDone)
      doneRef.current = onDone
      useEffect(() => {
        const timer = window.setTimeout(() => { try { doneRef.current?.() } catch { /* ignore */ } }, 2520)
        return () => window.clearTimeout(timer)
      }, [])
      return h('div', {
        className: 'dsh-ctf-splash',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '正在进入 CTF 模式',
        onClick: (event) => { event.stopPropagation(); onDone() },
      },
        h('div', { className: 'dsh-ctf-splash-aura', 'aria-hidden': true }),
        h('div', { className: 'dsh-ctf-splash-scan', 'aria-hidden': true }),
        h('div', { className: 'dsh-ctf-splash-stage' },
          h('div', { className: 'dsh-ctf-splash-mark' }, h(SplashFlagMark)),
          h('div', { className: 'dsh-ctf-splash-brand' }, 'oh-my-dsh-ctf'),
          h('div', { className: 'dsh-ctf-splash-sub' }, 'DEEPSEEK HARNESS · CTF WORKSPACE'),
          h('div', { className: 'dsh-ctf-splash-chips' },
            ...['理论题', 'CTF 实战题', '最终题解wp'].map((label, index) => h('span', {
              key: label,
              className: 'dsh-ctf-splash-chip',
              style: { animationDelay: `${0.66 + index * 0.16}s` },
            }, label)),
          ),
          h('div', { className: 'dsh-ctf-splash-bar' }, h('i', null)),
        ),
        h('div', { className: 'dsh-ctf-splash-hint' }, '按任意键跳过'),
        h('div', { className: 'dsh-ctf-splash-ver' }, 'v1.0.0'),
      )
    }

    function Overlay() {
      const state = useStoreState()
      let dialog = null
      if (state.dialog?.type === 'init') dialog = h(InitDialog, { onClose: closeDialog })
      else if (state.dialog?.type === 'new-challenge') dialog = h(NewChallengeDialog, { onClose: closeDialog })
      else if (state.dialog?.type === 'challenge-import') dialog = h(ChallengeImportDialog, { onClose: closeDialog })
      else if (state.dialog?.type === 'theory') dialog = h(TheoryDialog, { onClose: closeDialog })
      else if (state.dialog?.type === 'report') dialog = h(ReportDialog, { onClose: closeDialog })
      else if (state.dialog?.type === 'challenge') dialog = h(ChallengeDialog, { key: state.dialog.challengeId, challengeId: state.dialog.challengeId, onClose: closeDialog })
      else if (state.dialog?.type === 'reset') dialog = h(ResetDialog, { onClose: closeDialog })
      return h(React.Fragment, null,
        h(Style),
        state.active && state.filePanel && state.snapshot?.initialized
          ? h(FilePanel, { state, onCollapse: () => toggleFilePanel(false) })
          : null,
        h('div', { className: 'dsh-ctf-toasts', 'aria-live': 'polite' },
          ...state.toasts.map(toast => h('div', {
            key: toast.id,
            className: `dsh-ctf-toast is-${toast.kind}`,
            role: toast.kind === 'candidate' || toast.kind === 'solved' ? 'status' : 'status',
            onClick: () => {
              if (toast.challengeId) openChallengeDialog(toast.challengeId)
              dismissToast(toast.id)
            },
          },
            h('div', { className: 'dsh-ctf-toast-text' }, toast.text),
            h('button', {
              type: 'button',
              className: 'dsh-ctf-toast-close',
              'aria-label': '关闭提醒',
              onClick: event => { event.stopPropagation(); dismissToast(toast.id) },
            }, '×'),
          )),
        ),
        dialog,
        state.splash ? h(CtfSplash, { key: state.splash, onDone: () => setStore({ splash: null }) }) : null,
      )
    }

    const CSS = `
.dsh-ctf-sidebar { box-sizing:border-box; height:100%; width:100%; min-width:0; display:flex; flex-direction:column; background:var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base)); color:var(--dsw-alias-label-primary); font-family:inherit; font-size:13px; overflow:hidden; }
.dsh-ctf-sidebar.is-collapsed { align-items:center; justify-content:flex-start; padding-top:12px; }
.dsh-ctf-collapsed-btn { width:34px; height:34px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); cursor:pointer; }
.dsh-ctf-sidebar-head { display:flex; align-items:flex-start; justify-content:space-between; gap:8px; padding:16px 14px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.dsh-ctf-kicker { font-size:10px; letter-spacing:.12em; color:var(--dsw-alias-label-secondary); }
.dsh-ctf-title { font-size:17px; line-height:1.5; font-weight:650; margin-top:3px; }
html[data-platform=darwin]:not([data-fullscreen]) .dsh-ctf-sidebar-head { padding-top:calc(var(--dsh-frame-top-clearance, 48px) + 8px); }
html[data-platform=darwin]:not([data-fullscreen]) .dsh-ctf-sidebar.is-collapsed { padding-top:calc(var(--dsh-frame-top-clearance, 48px) + 8px); }
.dsh-ctf-esc-hint { margin-top:4px; padding:2px 7px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.dsh-ctf-sidebar-scroll { flex:1 1 auto; overflow-y:auto; padding:10px 10px 16px; }
.dsh-ctf-sidebar-empty { padding:22px 16px; }
.dsh-ctf-rootpath { padding:3px 5px 10px; font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:10px; line-height:1.5; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-ctf-section { padding:11px 2px 14px; border-top:1px solid var(--dsw-alias-border-l1); }
.dsh-ctf-section:first-of-type { border-top:0; }
.dsh-ctf-section-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin:0 4px 9px; }
.dsh-ctf-section-title { font-weight:650; font-size:13px; }
.dsh-ctf-count { color:var(--dsw-alias-label-secondary); font-size:11px; white-space:nowrap; }
.dsh-ctf-plus { border:0; background:transparent; color:var(--dsw-alias-brand-primary); font-size:12px; cursor:pointer; padding:2px 3px; }
.dsh-ctf-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:5px; min-height:29px; padding:5px 11px; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; line-height:1.3; cursor:pointer; white-space:nowrap; }
.dsh-ctf-btn:hover:not(:disabled) { border-color:var(--dsw-alias-border-l2); }
.dsh-ctf-btn:disabled { opacity:.5; cursor:not-allowed; }
.dsh-ctf-btn-primary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary-foreground); }
.dsh-ctf-btn-primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); border-color:var(--dsw-alias-button-primary-hover); }
.dsh-ctf-btn-subtle { min-height:25px; padding:3px 9px; font-size:11px; }
.dsh-ctf-btn-good { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-btn-bad { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.dsh-ctf-full { width:100%; }
.dsh-ctf-muted { color:var(--dsw-alias-label-secondary); line-height:1.6; }
.dsh-ctf-small { font-size:11px; }
.dsh-ctf-hint { margin:2px 0 8px; color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.6; }
.dsh-ctf-empty { padding:4px 5px 8px; font-size:12px; }
.dsh-ctf-inline-error { margin:5px 4px 8px; padding:7px 9px; border-radius:7px; color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); font-size:11px; line-height:1.55; overflow-wrap:anywhere; }
.dsh-ctf-phase { margin:0 4px 7px; font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
.dsh-ctf-theory { display:flex; flex-direction:column; gap:3px; }
.dsh-ctf-role { width:100%; display:flex; align-items:center; gap:6px; padding:5px 6px; border:0; border-radius:6px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; text-align:left; cursor:pointer; }
.dsh-ctf-role:hover { background:var(--dsw-alias-bg-layer-2); }
.dsh-ctf-dot { width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-state-idle-primary); flex:0 0 auto; }
.dsh-ctf-dot.is-run { background:var(--dsw-alias-state-business-primary); animation:dsh-ctf-pulse 1.8s ease-in-out infinite; }
.dsh-ctf-dot.is-done { background:var(--dsw-alias-state-success-primary); }
.dsh-ctf-dot.is-warn { background:var(--dsw-alias-state-warn-primary); }
.dsh-ctf-dot.is-error { background:var(--dsw-alias-state-error-primary); }
.dsh-ctf-group { margin:6px 0 8px; }
.dsh-ctf-group-head { width:100%; display:flex; align-items:center; gap:5px; padding:4px 5px; border:0; border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:10px; font-weight:650; letter-spacing:.04em; text-align:left; cursor:pointer; }
.dsh-ctf-group-head:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.dsh-ctf-group-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-ctf-group-count { flex:0 0 auto; padding:0 5px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); font-size:9px; font-weight:600; }
.dsh-ctf-group-body { padding-left:6px; }
 .dsh-ctf-caret { display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; width:18px; height:18px; border:1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius:5px; background:color-mix(in srgb, currentColor 10%, transparent); color:var(--dsw-alias-label-secondary); font-size:9px; transition:transform .12s ease, background .12s ease; }
.dsh-ctf-caret.is-open { transform:rotate(90deg); }
.dsh-ctf-caret:hover { background:color-mix(in srgb, currentColor 22%, transparent); }
.dsh-ctf-filepanel-section.is-wp .dsh-ctf-caret { color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-filepanel-section.is-tree .dsh-ctf-caret { color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-wpgroup-head .dsh-ctf-caret { color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-switch { display:flex; align-items:center; gap:7px; margin:6px 4px; padding:5px 7px; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:11px; line-height:1.4; cursor:pointer; }
.dsh-ctf-switch input { flex:0 0 auto; accent-color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-submit-line { margin:6px 2px 4px; color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.55; }
.dsh-ctf-flag.is-highlight { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); font-size:13px; font-weight:600; }
.dsh-ctf-evidence-fold { margin-top:6px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.dsh-ctf-evidence-fold summary { cursor:pointer; }
.dsh-ctf-evidence-fold pre { margin:5px 0 0; }
.dsh-ctf-role-label { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-ctf-role-status { flex:0 0 auto; color:var(--dsw-alias-label-secondary); font-size:10px; }
.dsh-ctf-category { margin:8px 0 10px; }
.dsh-ctf-category-name { padding:0 4px 4px; font-size:10px; letter-spacing:.06em; color:var(--dsw-alias-label-secondary); font-weight:650; }
.dsh-ctf-challenge { display:flex; align-items:stretch; margin:3px 0; border:1px solid transparent; border-left:3px solid transparent; border-radius:7px; background:transparent; }
.dsh-ctf-challenge:hover { background:var(--dsw-alias-bg-layer-2); }
.dsh-ctf-challenge.is-solved { border-left-color:var(--dsw-alias-state-success-primary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.dsh-ctf-challenge.is-candidate { border-left-color:var(--dsw-alias-state-warn-primary); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.dsh-ctf-challenge.is-submitting { border-left-color:var(--dsw-alias-state-business-primary); background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 9%, transparent); }
.dsh-ctf-challenge.is-solving { border-left-color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-challenge.is-attention { border-left-color:var(--dsw-alias-state-warn-primary); }
.dsh-ctf-challenge.is-waiting { border-left-color:var(--dsw-alias-state-done-primary); }
.dsh-ctf-challenge.is-error { border-left-color:var(--dsw-alias-state-error-primary); }
.dsh-ctf-challenge-main { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:4px; padding:7px 4px 7px 8px; border:0; background:transparent; color:var(--dsw-alias-label-primary); text-align:left; font:inherit; cursor:pointer; }
.dsh-ctf-challenge-main:disabled { cursor:default; }
.dsh-ctf-challenge-title { font-size:12px; line-height:1.45; font-weight:550; overflow-wrap:anywhere; }
.dsh-ctf-challenge-meta { display:flex; flex-wrap:wrap; align-items:center; gap:5px; color:var(--dsw-alias-label-secondary); font-size:10px; }
.dsh-ctf-stage { white-space:nowrap; }
.dsh-ctf-tag { padding:0 5px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; }
.dsh-ctf-flagmark { color:var(--dsw-alias-state-success-primary); font-size:12px; line-height:1; }
.dsh-ctf-detail-btn { flex:0 0 auto; align-self:center; width:25px; height:25px; margin-right:3px; border:0; border-radius:5px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:17px; cursor:pointer; }
.dsh-ctf-detail-btn:hover { background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
.dsh-ctf-report { display:flex; flex-direction:column; gap:4px; }
.dsh-ctf-outputs { margin-top:6px; padding:7px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-layer-1); }
.dsh-ctf-output-title { font-size:11px; font-weight:600; margin-bottom:3px; }
.dsh-ctf-output-line { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:10px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-ctf-output-line.is-clickable { display:block; width:100%; padding:1px 0; border:0; background:transparent; text-align:left; cursor:pointer; }
.dsh-ctf-output-line.is-clickable:hover { text-decoration:underline; }
.dsh-ctf-sidebar-foot { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:9px 10px; border-top:1px solid var(--dsw-alias-border-l1); }
.dsh-ctf-sound-btn { flex:0 0 auto; display:flex; align-items:center; justify-content:center; width:22px; height:22px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.dsh-ctf-sound-btn:hover { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-l2); }
@media (prefers-reduced-motion: no-preference) { @keyframes dsh-ctf-pulse { 0%,100% { opacity:1; } 50% { opacity:.45; } } }
.dsh-ctf-exit-btn { flex:1 1 auto; min-width:0; padding:7px 8px; border:0; border-radius:7px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; text-align:left; cursor:pointer; }
.dsh-ctf-exit-btn:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.dsh-ctf-footer-action { display:flex; align-items:center; gap:7px; min-height:29px; padding:4px 8px; border:0; border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; cursor:pointer; }
.dsh-ctf-footer-action:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.dsh-ctf-footer-glyph { display:inline-flex; align-items:center; justify-content:center; width:15px; color:var(--dsw-alias-brand-primary); font-size:15px; line-height:1; }
.dsh-ctf-dock-anchor { display:flex; }
.dsh-ctf-toasts { position:fixed; z-index:1700; top:64px; right:22px; -webkit-app-region:no-drag; display:flex; flex-direction:column; align-items:flex-end; gap:8px; pointer-events:none; max-width:min(390px, calc(100vw - 32px)); }
.dsh-ctf-toast { pointer-events:auto; -webkit-app-region:no-drag; display:flex; align-items:flex-start; gap:10px; max-width:100%; padding:10px 12px; border:1px solid var(--dsw-alias-border-l2); border-left:3px solid var(--dsw-alias-brand-primary); border-radius:9px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,.18)); font-size:12px; line-height:1.55; cursor:pointer; }
.dsh-ctf-toast.is-solved, .dsh-ctf-toast.is-success { border-left-color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-toast.is-candidate, .dsh-ctf-toast.is-warn { border-left-color:var(--dsw-alias-state-warn-primary); }
.dsh-ctf-toast-text { flex:1 1 auto; overflow-wrap:anywhere; }
.dsh-ctf-toast-close { flex:0 0 auto; width:22px; height:22px; padding:0; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:17px; line-height:1; cursor:pointer; }
.dsh-ctf-modal-backdrop { position:fixed; inset:0; z-index:1600; -webkit-app-region:no-drag; display:flex; align-items:center; justify-content:center; padding:22px; background:var(--dsw-alias-bg-mask-1, rgba(10,14,20,.48)); }
.dsh-ctf-modal { -webkit-app-region:no-drag; display:flex; flex-direction:column; max-width:560px; width:100%; max-height:88vh; overflow:hidden; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-panel, 12px); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-prominent, 0 18px 60px rgba(0,0,0,.28)); font-family:inherit; }
.dsh-ctf-modal.is-wide { max-width:760px; }
.dsh-ctf-modal-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex:0 0 auto; padding:13px 16px; border-bottom:1px solid var(--dsw-alias-border-l1); font-size:14px; }
.dsh-ctf-modal-close { width:26px; height:26px; border:0; border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font-size:22px; line-height:1; cursor:pointer; }
.dsh-ctf-modal-close:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.dsh-ctf-modal-body { flex:1 1 auto; overflow:auto; padding:15px 16px 17px; font-size:12px; line-height:1.6; }
.dsh-ctf-form { display:flex; flex-direction:column; gap:11px; }
.dsh-ctf-field { display:flex; flex-direction:column; gap:4px; font-size:12px; }
.dsh-ctf-field > span { font-weight:550; }
.dsh-ctf-field input[type=text], .dsh-ctf-field input[type=url], .dsh-ctf-field input[type=password], .dsh-ctf-field select, .dsh-ctf-field textarea, .dsh-ctf-remote-form textarea { box-sizing:border-box; width:100%; min-width:0; padding:7px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:7px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; line-height:1.55; }
.dsh-ctf-field textarea { resize:vertical; }
.dsh-ctf-field input[type=file] { font:inherit; font-size:12px; }
.dsh-ctf-path-row { display:flex; gap:6px; }
.dsh-ctf-path-row input { flex:1 1 auto; }
.dsh-ctf-two-col { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
.dsh-ctf-check { display:flex; align-items:center; gap:7px; font-size:12px; }
.dsh-ctf-check input { margin:0; }
.dsh-ctf-form-actions { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:7px; margin-top:4px; }
.dsh-ctf-form-error { padding:7px 9px; border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent); border-radius:7px; background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); color:var(--dsw-alias-state-error-primary); font-size:11px; overflow-wrap:anywhere; }
.dsh-ctf-attachment-preview { display:flex; flex-wrap:wrap; gap:5px; }
.dsh-ctf-file-chip { padding:2px 6px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; font-size:10px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-ctf-detail { display:flex; flex-direction:column; gap:12px; }
.dsh-ctf-detail-top { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsh-ctf-detail-path { color:var(--dsw-alias-label-secondary); font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:10px; overflow-wrap:anywhere; }
.dsh-ctf-badge { display:inline-flex; align-items:center; padding:2px 7px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; font-size:11px; white-space:nowrap; }
.dsh-ctf-badge.is-solved { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent); }
.dsh-ctf-badge.is-candidate { color:var(--dsw-alias-state-warn-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); }
.dsh-ctf-badge.is-error { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent); }
.dsh-ctf-candidate, .dsh-ctf-solvedbox, .dsh-ctf-remote-form { padding:10px 11px; border:1px solid var(--dsw-alias-border-l1); border-radius:9px; background:var(--dsw-alias-bg-layer-2); }
.dsh-ctf-candidate { border-left:3px solid var(--dsw-alias-state-warn-primary); }
.dsh-ctf-solvedbox { border-left:3px solid var(--dsw-alias-state-success-primary); }
.dsh-ctf-candidate-title { font-weight:650; margin-bottom:6px; }
.dsh-ctf-flag-row { display:flex; align-items:center; flex-wrap:wrap; gap:7px; }
.dsh-ctf-flag { flex:1 1 auto; min-width:0; padding:5px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:var(--dsw-alias-bg-base); font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:11px; overflow-wrap:anywhere; user-select:all; }
.dsh-ctf-evidence { margin:7px 0 0; padding:7px 8px; border-radius:6px; background:var(--dsw-alias-bg-base); white-space:pre-wrap; overflow-wrap:anywhere; font-size:11px; max-height:180px; overflow:auto; }
.dsh-ctf-verify-actions { display:flex; flex-wrap:wrap; gap:7px; }
.dsh-ctf-detail-section h4, .dsh-ctf-remote-form h4 { margin:0 0 5px; font-size:12px; }
.dsh-ctf-description { margin:0; padding:9px 10px; max-height:300px; overflow:auto; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-base); white-space:pre-wrap; overflow-wrap:anywhere; font:inherit; font-size:12px; line-height:1.65; }
.dsh-ctf-filelist { margin:0; padding-left:18px; }
.dsh-ctf-progress-grid { display:grid; grid-template-columns:max-content 1fr; gap:3px 10px; font-size:11px; }
.dsh-ctf-progress-grid span { color:var(--dsw-alias-label-secondary); }
.dsh-ctf-remote-note pre { margin:4px 0 0; padding:7px 8px; border-radius:6px; background:var(--dsw-alias-bg-base); white-space:pre-wrap; overflow-wrap:anywhere; font-size:11px; }
.dsh-ctf-remote-form { display:flex; flex-direction:column; gap:8px; }
@media (prefers-reduced-motion: no-preference) { .dsh-ctf-btn, .dsh-ctf-role, .dsh-ctf-challenge { transition: background .12s ease, border-color .12s ease; } }
.dsh-ctf-header-files { display:inline-flex; align-items:center; gap:4px; padding:3px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; cursor:pointer; white-space:nowrap; -webkit-app-region:no-drag; }
.dsh-ctf-header-files:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.dsh-ctf-header-files[aria-pressed=true] { border-color:var(--dsw-alias-state-business-primary); color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-filepanel { position:fixed; z-index:1500; -webkit-app-region:no-drag; top:64px; right:16px; bottom:16px; width:min(360px, calc(100vw - 40px)); display:flex; flex-direction:column; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-prominent, 0 18px 60px rgba(0,0,0,.28)); font-size:12px; overflow:hidden; }
.dsh-ctf-filepanel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.dsh-ctf-filepanel-title { font-weight:650; font-size:13px; }
.dsh-ctf-filepanel-body { flex:1 1 auto; overflow:auto; padding:8px 10px 14px; }
.dsh-ctf-filepanel-section { margin:0 0 12px; padding:6px 8px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); }
.dsh-ctf-filepanel-section.is-wp { border-left:3px solid var(--dsw-alias-state-success-primary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.dsh-ctf-filepanel-section.is-tree { border-left:3px solid var(--dsw-alias-state-business-primary); background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.dsh-ctf-filepanel-section-title { font-size:10px; letter-spacing:.08em; font-weight:650; color:var(--dsw-alias-label-secondary); margin:4px 2px 6px; }
.dsh-ctf-filepanel-section-toggle { display:flex; align-items:center; gap:5px; width:100%; padding:4px 2px; margin:0 0 2px; border:0; border-radius:5px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; text-align:left; cursor:pointer; }
.dsh-ctf-filepanel-section-toggle:hover { background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
.dsh-ctf-filepanel-section-toggle .dsh-ctf-filepanel-section-title { margin:0; flex:1 1 auto; }
.dsh-ctf-filepanel-section-icon { display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; }
.dsh-ctf-filepanel-section.is-wp .dsh-ctf-filepanel-section-icon { color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-filepanel-section.is-tree .dsh-ctf-filepanel-section-icon { color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-filepanel-section-count { flex:0 0 auto; padding:0 5px; border-radius:999px; background:var(--dsw-alias-bg-layer-1); font-size:9px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.dsh-ctf-filepanel-section.is-wp .dsh-ctf-filepanel-section-count { background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-filepanel-section-desc { margin:0 2px 6px; font-size:10px; line-height:1.5; color:var(--dsw-alias-label-secondary); }
.dsh-ctf-wpgroup-badge { flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; min-width:20px; height:16px; padding:0 4px; border-radius:4px; font-size:8.5px; font-weight:700; letter-spacing:.02em; background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-ftree-icon { flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; color:var(--dsw-alias-label-secondary); }
.dsh-ctf-ftree-icon.is-dir { color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-wp-tree { display:flex; flex-direction:column; gap:2px; }
.dsh-ctf-wpgroup-head { width:100%; display:flex; align-items:center; gap:5px; padding:4px 5px; border:0; border-radius:6px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; font-weight:600; text-align:left; cursor:pointer; }
.dsh-ctf-wpgroup-head:hover { background:var(--dsw-alias-bg-layer-1); }
.dsh-ctf-wpgroup-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-ctf-wpgroup-body { padding-left:16px; display:flex; flex-direction:column; gap:1px; }
.dsh-ctf-wp-entry { display:flex; align-items:center; gap:5px; width:100%; padding:3px 6px; border:0; border-radius:5px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; text-align:left; cursor:pointer; }
.dsh-ctf-wp-entry:hover { background:var(--dsw-alias-bg-layer-1); }
.dsh-ctf-wp-entry-label { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.dsh-ctf-wp-entry-open { flex:0 0 auto; color:var(--dsw-alias-label-secondary); }
.dsh-ctf-ftree { font-size:11px; }
.dsh-ctf-ftree-row { display:flex; align-items:center; gap:3px; min-height:22px; }
.dsh-ctf-ftree-caret { cursor:pointer; padding:0; color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-ftree-caret:hover { background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent); }
.dsh-ctf-ftree-caret.is-leaf { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; flex:0 0 auto; cursor:default; }
.dsh-ctf-ftree-label { flex:1 1 auto; min-width:0; display:flex; align-items:center; gap:5px; padding:2px 4px; border:0; border-radius:4px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; text-align:left; cursor:pointer; }
.dsh-ctf-ftree-label:hover { background:var(--dsw-alias-bg-base); }
.dsh-ctf-ftree-name { overflow-wrap:anywhere; }
.dsh-ctf-ftree-name.is-wp { color:var(--dsw-alias-state-success-primary); font-weight:600; }
.dsh-ctf-ftree-status { flex:0 0 auto; padding:0 5px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); font-size:9px; white-space:nowrap; }
.dsh-ctf-ftree-status.is-solved { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent); }
.dsh-ctf-ftree-status.is-candidate { color:var(--dsw-alias-state-warn-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); }
.dsh-ctf-ftree-status.is-solving { color:var(--dsw-alias-state-business-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent); }
.dsh-ctf-ftree-status.is-waiting_remote { color:var(--dsw-alias-state-done-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-done-primary) 45%, transparent); }
.dsh-ctf-ftree-status.is-error { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent); }
.dsh-ctf-ftree-wp { flex:0 0 auto; padding:0 5px; border-radius:999px; background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); color:var(--dsw-alias-state-success-primary); font-size:9px; }
.dsh-ctf-ftree-truncated { color:var(--dsw-alias-label-secondary); font-size:10px; padding-top:2px; padding-bottom:2px; }
/* Entering CTF mode: a short, skippable title screen. */
.dsh-ctf-splash { position:fixed; inset:0; z-index:2400; display:flex; align-items:center; justify-content:center; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); overflow:hidden; cursor:pointer; user-select:none; -webkit-app-region:no-drag; animation:dsh-ctf-splash-in .22s ease both, dsh-ctf-splash-out .42s ease 2.08s both; }
.dsh-ctf-splash::after { content:""; position:absolute; inset:0; background-image:linear-gradient(color-mix(in srgb, var(--dsw-alias-border-l1) 55%, transparent) 1px, transparent 1px), linear-gradient(90deg, color-mix(in srgb, var(--dsw-alias-border-l1) 55%, transparent) 1px, transparent 1px); background-size:48px 48px; opacity:.3; -webkit-mask-image:radial-gradient(60% 60% at 50% 45%, #000 10%, transparent 75%); mask-image:radial-gradient(60% 60% at 50% 45%, #000 10%, transparent 75%); pointer-events:none; }
.dsh-ctf-splash-aura { position:absolute; width:min(760px,90vw); height:min(760px,90vw); border-radius:50%; background:radial-gradient(circle, color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent), transparent 65%); filter:blur(10px); opacity:0; animation:dsh-ctf-splash-aura 2.2s ease both; pointer-events:none; }
.dsh-ctf-splash-scan { position:absolute; left:0; right:0; top:0; height:110px; background:linear-gradient(to bottom, transparent, color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent), transparent); opacity:0; animation:dsh-ctf-splash-scan 1.7s ease-in-out .1s both; pointer-events:none; }
.dsh-ctf-splash-stage { position:relative; display:flex; flex-direction:column; align-items:center; text-align:center; padding:24px; }
.dsh-ctf-splash-mark { display:flex; align-items:center; justify-content:center; }
.dsh-ctf-splash-mark svg { width:88px; height:88px; animation:dsh-ctf-splash-mark .55s cubic-bezier(.2,.75,.25,1) both; }
.dsh-ctf-splash-brand { margin-top:14px; font-size:26px; font-weight:650; letter-spacing:.08em; opacity:0; animation:dsh-ctf-splash-brand .7s cubic-bezier(.2,.7,.2,1) .1s both; }
.dsh-ctf-splash-sub { margin-top:8px; font-size:10px; letter-spacing:.26em; text-transform:uppercase; color:var(--dsw-alias-label-secondary); opacity:0; animation:dsh-ctf-splash-rise .5s ease .45s both; }
.dsh-ctf-splash-chips { display:flex; flex-wrap:wrap; justify-content:center; gap:8px; margin-top:20px; }
.dsh-ctf-splash-chip { display:inline-flex; align-items:center; height:26px; padding:0 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:999px; background:color-mix(in srgb, var(--dsw-alias-bg-layer-2) 85%, transparent); color:var(--dsw-alias-label-secondary); font-size:11px; opacity:0; animation:dsh-ctf-splash-rise .45s ease both; }
.dsh-ctf-splash-chip:nth-child(1) { border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent); color:var(--dsw-alias-state-business-primary); }
.dsh-ctf-splash-chip:nth-child(2) { border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent); color:var(--dsw-alias-state-success-primary); }
.dsh-ctf-splash-chip:nth-child(3) { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); color:var(--dsw-alias-state-warn-primary); }
.dsh-ctf-splash-bar { margin-top:22px; width:220px; height:2px; border-radius:2px; background:color-mix(in srgb, var(--dsw-alias-border-l1) 70%, transparent); overflow:hidden; }
.dsh-ctf-splash-bar i { display:block; width:100%; height:100%; background:linear-gradient(90deg, var(--dsw-alias-state-business-primary), var(--dsw-alias-state-success-primary)); transform-origin:0 50%; transform:scaleX(0); animation:dsh-ctf-splash-bar 1.5s cubic-bezier(.25,.7,.25,1) .55s both; }
.dsh-ctf-splash-hint { position:absolute; bottom:28px; left:0; right:0; text-align:center; font-size:10px; letter-spacing:.16em; color:var(--dsw-alias-label-tertiary); opacity:0; animation:dsh-ctf-splash-rise .4s ease .9s both; }
.dsh-ctf-splash-ver { position:absolute; top:22px; right:26px; font-size:9px; letter-spacing:.16em; color:var(--dsw-alias-label-tertiary); opacity:0; animation:dsh-ctf-splash-rise .4s ease .9s both; }
@keyframes dsh-ctf-splash-in { from { opacity:0 } to { opacity:1 } }
@keyframes dsh-ctf-splash-out { from { opacity:1 } to { opacity:0 } }
@keyframes dsh-ctf-splash-aura { 0% { opacity:0; transform:scale(.72) } 40% { opacity:1 } 100% { opacity:.55; transform:scale(1.04) } }
@keyframes dsh-ctf-splash-mark { 0% { opacity:0; transform:translateY(12px) scale(.84) } 100% { opacity:1; transform:none } }
@keyframes dsh-ctf-splash-brand { 0% { opacity:0; letter-spacing:.3em; transform:translateY(4px) } 100% { opacity:1; letter-spacing:.08em; transform:none } }
@keyframes dsh-ctf-splash-rise { 0% { opacity:0; transform:translateY(6px) } 100% { opacity:1; transform:none } }
@keyframes dsh-ctf-splash-bar { 0% { transform:scaleX(0) } 60% { transform:scaleX(.7) } 100% { transform:scaleX(1) } }
@keyframes dsh-ctf-splash-scan { 0% { transform:translateY(-120px); opacity:0 } 20% { opacity:1 } 80% { opacity:.6 } 100% { transform:translateY(100vh); opacity:0 } }
@media (prefers-reduced-motion: reduce) { .dsh-ctf-splash { animation:none } .dsh-ctf-splash * { animation:none !important; opacity:1 !important; transform:none !important } }

`

    return {
      inject: ['slots', 'uiWorkspace', 'layout', 'sessions'],
      apply(ctx) {
        runtimeCtx = ctx
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'ctf-mode',
          order: 20,
          label: () => 'CTF 模式',
        }, FooterAction))
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'ctf-files',
          order: 30,
          label: () => 'CTF 目录',
        }, HeaderFilesButton))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'ctf-overlay',
          order: 0,
          label: () => 'CTF',
        }, Overlay))
        ctx.slots.inject('sidebar', () => {
          installCtfSidebar()
          return () => uninstallCtfSidebar()
        })

        ctx.effect(() => {
          const timer = window.setInterval(() => {
            if (!document.hidden && store.active) void refreshState()
          }, 2000)
          return () => {
            window.clearInterval(timer)
            if (rootRetryTimer) window.clearTimeout(rootRetryTimer)
            uninstallCtfSidebar()
          }
        }, 'dsh-ctf: state polling')

        ctx.effect(() => {
          const onKeyDown = (event) => {
            if (store.splash) {
              event.preventDefault()
              event.stopPropagation()
              setStore({ splash: null })
              return
            }
            if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) return
            if (store.dialog) {
              event.preventDefault()
              event.stopPropagation()
              closeDialog()
              return
            }
            if (!store.active) return
            const target = event.target
            const tag = target && target.tagName ? String(target.tagName) : ''
            if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return
            if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
            if (store.filePanel) {
              event.preventDefault()
              event.stopPropagation()
              toggleFilePanel(false)
              return
            }
            event.preventDefault()
            event.stopPropagation()
            exitMode()
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => window.removeEventListener('keydown', onKeyDown, true)
        }, 'dsh-ctf: escape exits CTF mode')

        ctx.effect(() => {
          const unlock = () => unlockSolvedAudio()
          window.addEventListener('pointerdown', unlock)
          window.addEventListener('keydown', unlock)
          return () => {
            window.removeEventListener('pointerdown', unlock)
            window.removeEventListener('keydown', unlock)
          }
        }, 'dsh-ctf: unlock solved sound')

        ctx.effect(() => {
          void refreshState().then((data) => {
            if (store.active && data && !data.initialized && !store.dialog) openDialog({ type: 'init' })
          })
          return () => {}
        }, 'dsh-ctf: initial state')

        if (store.active) {
          installCtfSidebar()
          rootRetryTimer = window.setTimeout(() => installCtfSidebar(), 450)
        }
      },
    }
  },
})
