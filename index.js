import { CtfController } from './lib/controller.js'

export const inject = ['webServer', 'agents', 'sessionController', 'sessionTitle', 'workspaceRegistry', 'approval']

const ROUTE_PREFIX = '/ctf-plugin/api'

function sendJson(res, status, value) {
  if (res.headersSent) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJson(req, limit = 320 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      const error = new Error('请求内容过大')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    const error = new Error('请求体不是有效的 JSON')
    error.statusCode = 400
    throw error
  }
}

export function apply(ctx) {
  const controller = new CtfController(ctx)

  const onCreate = (payload) => {
    const agent = payload?.agent
    if (!agent) return
    controller.attachRole(agent)
  }
  ctx.on('agent/created', onCreate)
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'user/message') return
    try {
      controller.onSolverUserMessage(session?.id ?? '', event.data)
    } catch (error) {
      controller.log('onSolverUserMessage failed', error)
    }
  })
  for (const agent of ctx.agents.list()) {
    const role = controller.roleFor(agent.id)
    if (!role) continue
    try { ctx.approval.setPolicy(agent, 'never') } catch { /* ignore */ }
    controller.attachRole(agent)
  }

  const handler = async (req, res) => {
    try {
      if (!req.url) {
        sendJson(res, 400, { ok: false, error: '缺少 URL' })
        return
      }
      const pathname = new URL(req.url, 'http://dsh.local').pathname
      const sub = pathname.startsWith(ROUTE_PREFIX) ? pathname.slice(ROUTE_PREFIX.length) : ''

      if (req.method === 'GET' && sub === '/state') {
        sendJson(res, 200, { ok: true, ...controller.uiState() })
        return
      }

      if (req.method === 'GET' && sub === '/files') {
        sendJson(res, 200, { ok: true, files: controller.filesUi() })
        return
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '只支持 GET /state 和 POST 操作' })
        return
      }

      if (sub === '/init') {
        const body = await readJson(req, 64 * 1024)
        const state = await controller.init(body.root)
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/reset') {
        const state = controller.deactivate()
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/create') {
        const body = await readJson(req)
        const state = controller.createChallenge(body)
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/remote') {
        const body = await readJson(req, 1024 * 1024)
        const state = await controller.provideRemote(body.challengeId, body.text)
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/verify') {
        const body = await readJson(req, 1024 * 1024)
        const state = await controller.verifyFlag({ challengeId: body.challengeId, verdict: body.verdict })
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/import/start') {
        const body = await readJson(req, 1024 * 1024)
        const state = await controller.startChallengeImport({
          url: body.url,
          account: body.account,
          password: body.password,
          autoSubmit: body.autoSubmit,
        })
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/import/retry') {
        const state = await controller.retryChallengeImport()
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/import/sync') {
        const state = await controller.syncChallengeImport()
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/challenge/import/auto-submit') {
        const body = await readJson(req, 64 * 1024)
        const state = controller.setAutoSubmit(Boolean(body.enabled))
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/file/reveal') {
        const body = await readJson(req, 64 * 1024)
        await controller.revealPath(body.path)
        sendJson(res, 200, { ok: true })
        return
      }

      if (sub === '/theory/start') {
        const body = await readJson(req, 1024 * 1024)
        const state = await controller.startTheory({ url: body.url, account: body.account, password: body.password })
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/theory/retry') {
        const state = await controller.retryTheory()
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/report/start') {
        const body = await readJson(req)
        const state = await controller.startReport({
          templateName: body.templateName,
          templateBase64: body.templateBase64,
        })
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      if (sub === '/report/resume') {
        const state = await controller.resumeReportExport()
        sendJson(res, 200, { ok: true, ...state })
        return
      }

      sendJson(res, 404, { ok: false, error: '未知的 CTF 接口' })
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 400
      controller.log('API error:', error?.message ?? String(error))
      sendJson(res, status, { ok: false, error: error?.message ?? String(error) })
    }
  }

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler,
    })
    return () => {
      try { disposeRoute() } catch { /* ignore */ }
      controller.dispose()
    }
  }, 'dsh-ctf: HTTP API and tool cleanup')

  if (controller.legacyJudgeRepair) {
    ctx.effect(() => {
      const timer = setTimeout(() => {
        void controller.repairLegacyTheoryJudging().catch(error => {
          controller.log('legacy judge migration failed', error)
        })
      }, 1200)
      return () => clearTimeout(timer)
    }, 'dsh-ctf: migrate legacy batched judge')
  }

  if (controller.solverRecoveryNeeded) {
    ctx.effect(() => {
      const timer = setTimeout(() => {
        void controller.recoverStalledTheorySolvers().catch(error => {
          controller.log('stalled theory solver recovery failed', error)
        })
      }, 1000)
      return () => clearTimeout(timer)
    }, 'dsh-ctf: recover stalled theory solvers')
  }

  ctx.effect(() => {
    const timer = setTimeout(() => {
      void controller.cleanupLegacyJudgeSessions().catch(error => {
        controller.log('legacy judge session cleanup failed', error)
      })
    }, 1600)
    return () => clearTimeout(timer)
  }, 'dsh-ctf: cleanup legacy batched judge sessions')

  ctx.effect(() => {
    const timer = setTimeout(() => {
      try {
        controller.recoverStaleAutoSubmit()
      } catch (error) {
        controller.log('stale auto-submit recovery failed', error)
      }
      try {
        controller.recoverStaleReport()
      } catch (error) {
        controller.log('stale report recovery failed', error)
      }
    }, 2000)
    return () => clearTimeout(timer)
  }, 'dsh-ctf: recover stale auto-submit')
}
