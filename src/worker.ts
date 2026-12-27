import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  classifyTaskType,
  detectTestSignalFromLines,
  extractSkillsFromText,
  inferAgentFromPaneKey,
  isLikelyReworkPrompt,
  isValidSkillName,
  normalizeAgentName
} from './classifier'
import {
  detectDeepEvalEnvironment,
  executeDeepEvalForRun,
  type DeepEvalEnvProbe
} from './deepeval'
import {
  readCodexRealTitle,
  readGitDiffStats,
  readSkillsFromLocalSessionTranscript,
  type GitDiffStats
} from './git'
import type {
  DeepEvalConfigStatus,
  DeepEvalProvider,
  DeepEvalResult,
  EvalOutcome,
  EvalSnapshot,
  EvaluatedRun,
  TaskType,
  UserVote
} from './protocol'
import { applyUserVote, buildEvalSnapshot, computeAutoScore, resolveConfidence } from './scoring'

const STORAGE_RUNS_KEY = 'eval.runs.v1'
const STORAGE_SYNC_TS_KEY = 'eval.lastSyncedAt.v1'
const STORAGE_DEEPEVAL_CFG_KEY = 'eval.deepeval.v1'
const SECRET_DEEPEVAL_KEY_PREFIX = 'deepeval:apiKey:'
const REWORK_WINDOW_MS = 10 * 60_000
const MAX_HISTORY_DURATION_MS = 2 * 60 * 60_000
const MAX_STORED_RUNS = 200

type ActiveTrace = {
  traceId: string
  terminalId: string | null
  paneKey: string | null
  sessionId: string | null
  agent: string
  workspaceId: string | null
  workspaceName: string
  title: string
  taskType: TaskType
  skillsUsed: Set<string>
  startedAt: number
  blockedCount: number
  toolCallCount: number
  loopCount: number
  lastToolSignature: string | null
  consecutiveSameTool: number
  baselineDiff: GitDiffStats
}

export type WorkerDeps = {
  readDiffStats?: (workspacePath: string) => Promise<GitDiffStats>
  readSessionSkills?: (sessionId: string) => string[]
  readSessionRealTitle?: (sessionId: string) => string | null
  detectDeepEval?: () => Promise<DeepEvalEnvProbe>
  runDeepEval?: (params: {
    run: EvaluatedRun
    provider: DeepEvalProvider
    model: string
    apiKey: string
    now?: number
  }) => Promise<DeepEvalResult>
  now?: () => number
}

function createRunId(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

function normalizeStoredRun(raw: unknown): EvaluatedRun | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Partial<EvaluatedRun>
  if (typeof r.id !== 'string' || typeof r.agent !== 'string') return null
  return {
    id: r.id,
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : null,
    terminalId: typeof r.terminalId === 'string' ? r.terminalId : null,
    agent: r.agent,
    workspaceId: typeof r.workspaceId === 'string' ? r.workspaceId : null,
    workspaceName: typeof r.workspaceName === 'string' ? r.workspaceName : 'Workspace',
    title: typeof r.title === 'string' ? r.title : 'Agent Task',
    taskType:
      r.taskType === 'bugfix' ||
      r.taskType === 'feature' ||
      r.taskType === 'refactor' ||
      r.taskType === 'ui' ||
      r.taskType === 'review' ||
      r.taskType === 'ops'
        ? r.taskType
        : 'feature',
    skillsUsed: Array.isArray(r.skillsUsed)
      ? r.skillsUsed.filter((s): s is string => typeof s === 'string')
      : [],
    outcome:
      r.outcome === 'success' ||
      r.outcome === 'failure' ||
      r.outcome === 'cancellation' ||
      r.outcome === 'interruption' ||
      r.outcome === 'unconfirmed'
        ? r.outcome
        : 'unknown',
    firstPass: typeof r.firstPass === 'boolean' ? r.firstPass : true,
    reworkCount: typeof r.reworkCount === 'number' ? r.reworkCount : 0,
    blockedCount: typeof r.blockedCount === 'number' ? r.blockedCount : 0,
    toolCallCount: typeof r.toolCallCount === 'number' ? r.toolCallCount : 0,
    loopCount: typeof r.loopCount === 'number' ? r.loopCount : 0,
    durationMs: typeof r.durationMs === 'number' ? r.durationMs : 0,
    totalTokens: typeof r.totalTokens === 'number' ? r.totalTokens : 0,
    diffFiles: typeof r.diffFiles === 'number' ? r.diffFiles : 0,
    diffInsertions: typeof r.diffInsertions === 'number' ? r.diffInsertions : 0,
    diffDeletions: typeof r.diffDeletions === 'number' ? r.diffDeletions : 0,
    testSignal:
      r.testSignal === 'pass' || r.testSignal === 'fail' ? r.testSignal : 'unknown',
    autoScore: typeof r.autoScore === 'number' ? r.autoScore : 3.0,
    finalScore: typeof r.finalScore === 'number' ? r.finalScore : 3.0,
    ...(r.confidence === 'verified' ||
    r.confidence === 'partial' ||
    r.confidence === 'unverified'
      ? { confidence: r.confidence }
      : {}),
    userVote: r.userVote === 'up' || r.userVote === 'down' ? r.userVote : null,
    ...(r.deepEval ? { deepEval: r.deepEval } : {}),
    ...(r.breakdown ? { breakdown: r.breakdown } : {}),
    reasons: Array.isArray(r.reasons)
      ? r.reasons.filter((s): s is string => typeof s === 'string')
      : [],
    startedAt: typeof r.startedAt === 'number' ? r.startedAt : 0,
    finishedAt: typeof r.finishedAt === 'number' ? r.finishedAt : 0
  }
}

async function readStoredRuns(orca: OrcaWorkerApi): Promise<EvaluatedRun[]> {
  const raw = await orca.storage.get(STORAGE_RUNS_KEY)
  if (!Array.isArray(raw)) return []
  return raw.map(normalizeStoredRun).filter((item): item is EvaluatedRun => item !== null)
}

async function saveStoredRuns(orca: OrcaWorkerApi, runs: readonly EvaluatedRun[]): Promise<void> {
  const bounded = [...runs]
    .sort((a, b) => b.finishedAt - a.finishedAt)
    .slice(0, MAX_STORED_RUNS)
  await orca.storage.set(STORAGE_RUNS_KEY, bounded as unknown as JsonValue)
}

function isCarryOverPlaceholder(title: string): boolean {
  const clean = title.trim()
  return (
    /^\[Conversation context carried over/i.test(clean) ||
    /^# AGENTS\.md instructions/i.test(clean) ||
    clean === 'Phiên nối tiếp (Carry-over)'
  )
}

function summarizePromptTitle(prompt: string): string {
  const cleaned = prompt
    .replace(/^\[Conversation context carried over[^\]]*(?:\]|$)/i, '')
    .replace(/\r?\n/g, ' ')
    .trim()
  if (!cleaned) return 'Phiên nối tiếp (Carry-over)'
  return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned
}

function mapHostOutcome(raw: string | undefined): EvalOutcome {
  if (
    raw === 'success' ||
    raw === 'failure' ||
    raw === 'cancellation' ||
    raw === 'interruption' ||
    raw === 'unconfirmed'
  ) {
    return raw
  }
  return 'unknown'
}

/**
 * Creates the Agent Evaluator worker with injectable git/clock deps for deterministic testing.
 * Formula: Observe prompt/tool hooks + agent status events, score completed runs, sync session history.
 * Warning: Hooks always pass through immediately via next() so agent execution is never blocked.
 */
export function createWorker(deps: WorkerDeps = {}) {
  const getDiffStats = deps.readDiffStats ?? readGitDiffStats
  const getSessionSkills = deps.readSessionSkills ?? readSkillsFromLocalSessionTranscript
  const getSessionRealTitle = deps.readSessionRealTitle ?? readCodexRealTitle
  const probeDeepEval = deps.detectDeepEval ?? detectDeepEvalEnvironment
  const execDeepEval = deps.runDeepEval ?? executeDeepEvalForRun
  const now = deps.now ?? (() => Date.now())

  return function activate(orca: OrcaWorkerApi): void {
    let lastNotice: string | null = null
    let lastSyncedAt: number | null = null
    const tracesByTerminalId = new Map<string, ActiveTrace>()
    const tracesByPaneKey = new Map<string, ActiveTrace>()
    const workspaceMetaById = new Map<string, { name: string; path: string }>()

    const refreshWorkspaceCache = async (): Promise<void> => {
      if (!orca.host.has('workspace.list')) return
      try {
        const res = await orca.host.call('workspace.list', undefined)
        workspaceMetaById.clear()
        for (const ws of res.workspaces) {
          workspaceMetaById.set(ws.id, { name: ws.name, path: ws.path })
        }
      } catch {
        // Ignore if workspace.list is unavailable.
      }
    }

    const updateStatusBar = async (snapshot: EvalSnapshot): Promise<void> => {
      const text =
        snapshot.totalRuns === 0
          ? 'Eval: Chưa có dữ liệu'
          : snapshot.leadingAgent
            ? `Eval: ${snapshot.leadingAgent} (${snapshot.totalRuns} lượt)`
            : `Eval: ${snapshot.totalRuns} lượt`
      const tooltip = snapshot.leadingAgent
        ? `Agent Evaluator — Dẫn đầu: ${snapshot.leadingAgent} · 1-pass: ${snapshot.firstPassRate ?? 0}%`
        : 'Agent Evaluator — Tự động chấm sao Agent & Skill'
      try {
        await orca.host.call('statusBar.update', {
          id: 'eval-status',
          text,
          tone: snapshot.totalRuns > 0 ? 'accent' : 'neutral',
          tooltip
        })
      } catch {
        // Status bar is desktop-only.
      }
    }

    const readDeepEvalConfig = async (): Promise<{
      provider: DeepEvalProvider
      model: string
    }> => {
      const raw = await orca.storage.get(STORAGE_DEEPEVAL_CFG_KEY)
      const rec =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          ? (raw as { provider?: unknown; model?: unknown })
          : {}
      const provider: DeepEvalProvider = rec.provider === 'gemini' ? 'gemini' : 'openai'
      const defaultModel = provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini'
      const rawModel =
        typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : defaultModel
      const model =
        provider === 'gemini' && rawModel === 'gemini-2.5-flash'
          ? 'gemini-3.5-flash-lite'
          : rawModel
      return { provider, model }
    }

    const getDeepEvalStatus = async (): Promise<DeepEvalConfigStatus> => {
      const [probe, cfg] = await Promise.all([probeDeepEval(), readDeepEvalConfig()])
      let hasApiKey = false
      try {
        const keyVal = await orca.secrets.get(`${SECRET_DEEPEVAL_KEY_PREFIX}${cfg.provider}`)
        hasApiKey = Boolean(keyVal && keyVal.trim())
      } catch {
        hasApiKey = false
      }
      return {
        pythonAvailable: probe.pythonAvailable,
        pythonVersion: probe.pythonVersion,
        deepevalInstalled: probe.deepevalInstalled,
        provider: cfg.provider,
        model: cfg.model,
        hasApiKey,
        ready: probe.pythonAvailable && probe.deepevalInstalled && hasApiKey
      }
    }

    const buildAndSyncUi = async (): Promise<EvalSnapshot> => {
      const [runs, rawSyncTs, deepEvalStatus] = await Promise.all([
        readStoredRuns(orca),
        orca.storage.get(STORAGE_SYNC_TS_KEY),
        getDeepEvalStatus()
      ])
      if (typeof rawSyncTs === 'number') {
        lastSyncedAt = rawSyncTs
      }
      const snapshot = {
        ...buildEvalSnapshot(runs, { lastSyncedAt, lastNotice }),
        deepEvalStatus
      }
      orca.panels.post('eval.snapshot', snapshot)
      await updateStatusBar(snapshot)
      return snapshot
    }

    const syncHistorySessions = async (): Promise<EvalSnapshot> => {
      await refreshWorkspaceCache()
      const existingRuns = await readStoredRuns(orca)
      const bySessionId = new Map<string, number>()
      existingRuns.forEach((r, idx) => {
        if (r.sessionId) bySessionId.set(r.sessionId, idx)
      })

      let importedCount = 0
      let enrichedCount = 0
      const updatedRuns = [...existingRuns]

      if (orca.host.has('agent.listSessions')) {
        try {
          const res = await orca.host.call('agent.listSessions', { limit: 50 })
          for (const sess of res.sessions) {
            if (sess.running) continue
            const existingIdx = bySessionId.get(sess.sessionId)
            const normAgent = normalizeAgentName(sess.agent)
            const rawSessTitle = sess.title.trim() || `${normAgent} session`
            const resolvedTitle = isCarryOverPlaceholder(rawSessTitle)
              ? getSessionRealTitle(sess.sessionId) ?? 'Phiên nối tiếp (Carry-over)'
              : rawSessTitle
            const cleanTitle = summarizePromptTitle(resolvedTitle)

            if (existingIdx !== undefined) {
              const prev = updatedRuns[existingIdx]
              const transcriptSkills =
                prev.skillsUsed.length === 0 ? getSessionSkills(sess.sessionId) : []
              const prevNeedsRealTitle =
                prev.title === 'Agent Task' ||
                isCarryOverPlaceholder(prev.title) ||
                prev.title === 'Phiên nối tiếp (Carry-over)'
              const needsPatch =
                (prev.agent === 'unknown' && normAgent !== 'unknown') ||
                (prevNeedsRealTitle && cleanTitle !== prev.title) ||
                (prev.totalTokens === 0 && sess.totalTokens > 0) ||
                transcriptSkills.length > 0
              if (needsPatch) {
                const nextTitle = prevNeedsRealTitle ? cleanTitle : prev.title
                const nextSkills =
                  prev.skillsUsed.length > 0
                    ? prev.skillsUsed
                    : Array.from(
                        new Set([...extractSkillsFromText(cleanTitle), ...transcriptSkills])
                      )
                updatedRuns[existingIdx] = {
                  ...prev,
                  agent: prev.agent === 'unknown' ? normAgent : prev.agent,
                  title: nextTitle,
                  taskType: prevNeedsRealTitle ? classifyTaskType(nextTitle) : prev.taskType,
                  skillsUsed: nextSkills,
                  totalTokens: prev.totalTokens > 0 ? prev.totalTokens : sess.totalTokens
                }
                enrichedCount += 1
              }
              continue
            }

            const rawDuration =
              sess.createdAt !== null && sess.updatedAt >= sess.createdAt
                ? sess.updatedAt - sess.createdAt
                : 0
            // Ignore multi-day idle chat lifetimes when estimating single-turn run speed.
            const durationMs = rawDuration <= MAX_HISTORY_DURATION_MS ? rawDuration : 0
            const taskType = classifyTaskType(cleanTitle)
            const skillsUsed = Array.from(
              new Set([
                ...extractSkillsFromText(cleanTitle),
                ...getSessionSkills(sess.sessionId)
              ])
            )
            const { score, confidence, reasons, breakdown } = computeAutoScore({
              outcome: 'unconfirmed',
              firstPass: true,
              reworkCount: 0,
              blockedCount: 0,
              loopCount: 0,
              durationMs,
              totalTokens: sess.totalTokens,
              diffInsertions: 0,
              diffDeletions: 0,
              testSignal: 'unknown'
            })

            const wsName = sess.workspaceId
              ? workspaceMetaById.get(sess.workspaceId)?.name ?? sess.branch ?? 'Workspace'
              : sess.branch ?? 'Workspace'

            updatedRuns.push({
              id: createRunId(),
              sessionId: sess.sessionId,
              terminalId: null,
              agent: normAgent,
              workspaceId: sess.workspaceId,
              workspaceName: wsName,
              title: summarizePromptTitle(cleanTitle),
              taskType,
              skillsUsed,
              outcome: 'unconfirmed',
              firstPass: true,
              reworkCount: 0,
              blockedCount: 0,
              toolCallCount: 0,
              loopCount: 0,
              durationMs,
              totalTokens: sess.totalTokens,
              diffFiles: 0,
              diffInsertions: 0,
              diffDeletions: 0,
              testSignal: 'unknown',
              autoScore: score,
              finalScore: score,
              confidence,
              userVote: null,
              breakdown,
              reasons: ['Đồng bộ từ lịch sử', ...reasons],
              startedAt: sess.createdAt ?? sess.updatedAt,
              finishedAt: sess.updatedAt
            })
            bySessionId.set(sess.sessionId, updatedRuns.length - 1)
            importedCount += 1
          }
        } catch {
          // Ignore if agent.listSessions is denied or unavailable.
        }
      }

      // Re-calibrate unverified historical runs & clean skills.
      for (let i = 0; i < updatedRuns.length; i += 1) {
        const cur = updatedRuns[i]
        let changed = false
        let nextAgent = cur.agent
        let nextSkills = cur.skillsUsed
        let nextDuration = cur.durationMs

        if (cur.agent === 'unknown' && cur.terminalId === null) {
          nextAgent = 'antigravity'
          changed = true
        }
        let nextTitle = cur.title
        let nextTaskType = cur.taskType
        if (isCarryOverPlaceholder(cur.title)) {
          const real = cur.sessionId ? getSessionRealTitle(cur.sessionId) : null
          nextTitle = real ?? 'Phiên nối tiếp (Carry-over)'
          nextTaskType = classifyTaskType(nextTitle)
          changed = true
        }
        if (cur.outcome === 'unconfirmed' && cur.durationMs > MAX_HISTORY_DURATION_MS) {
          nextDuration = 0
          changed = true
        }
        if (cur.sessionId) {
          const transcriptSkills = getSessionSkills(cur.sessionId)
          const titleSkills = extractSkillsFromText(cur.title)
          const keptExisting = cur.skillsUsed.filter((s) => isValidSkillName(s))
          const merged = Array.from(
            new Set([...keptExisting, ...transcriptSkills, ...titleSkills])
          )
          if (JSON.stringify(merged) !== JSON.stringify(cur.skillsUsed)) {
            nextSkills = merged
            changed = true
          }
        }

        const nextScored = computeAutoScore({
          outcome: cur.outcome,
          firstPass: cur.firstPass,
          reworkCount: cur.reworkCount,
          blockedCount: cur.blockedCount,
          loopCount: cur.loopCount,
          durationMs: nextDuration,
          totalTokens: cur.totalTokens,
          diffInsertions: cur.diffInsertions,
          diffDeletions: cur.diffDeletions,
          testSignal: cur.testSignal,
          deepEval: cur.deepEval
        })
        const nextConfidence = resolveConfidence({
          outcome: cur.outcome,
          testSignal: cur.testSignal,
          diffInsertions: cur.diffInsertions,
          diffDeletions: cur.diffDeletions,
          deepEval: cur.deepEval,
          userVote: cur.userVote
        })
        const nextFinal = applyUserVote(nextScored.score, cur.userVote)

        if (
          changed ||
          cur.autoScore !== nextScored.score ||
          cur.finalScore !== nextFinal ||
          cur.confidence !== nextConfidence
        ) {
          updatedRuns[i] = {
            ...cur,
            agent: nextAgent,
            title: nextTitle,
            taskType: nextTaskType,
            skillsUsed: nextSkills,
            durationMs: nextDuration,
            autoScore: nextScored.score,
            finalScore: nextFinal,
            confidence: nextConfidence,
            breakdown: nextScored.breakdown,
            reasons: cur.deepEval ? nextScored.reasons : cur.outcome === 'unconfirmed' ? ['Đồng bộ từ lịch sử', ...nextScored.reasons] : nextScored.reasons
          }
          enrichedCount += 1
        }
      }

      lastSyncedAt = now()
      await orca.storage.set(STORAGE_SYNC_TS_KEY, lastSyncedAt)
      if (importedCount > 0 || enrichedCount > 0) {
        await saveStoredRuns(orca, updatedRuns)
        lastNotice = `Đã đồng bộ ${importedCount} phiên mới và cập nhật ${enrichedCount} phiên.`
      } else {
        lastNotice = 'Không có phiên chạy mới nào cần đồng bộ.'
      }
      return buildAndSyncUi()
    }

    const startOrReuseTrace = async (params: {
      terminalId?: string
      paneKey?: string
      sessionId?: string | null
      agent?: string | null
      workspaceId?: string | null
      prompt?: string
      title?: string
    }): Promise<ActiveTrace> => {
      const existing =
        (params.terminalId ? tracesByTerminalId.get(params.terminalId) : undefined) ??
        (params.paneKey ? tracesByPaneKey.get(params.paneKey) : undefined)
      if (existing) {
        if (params.prompt) {
          for (const skill of extractSkillsFromText(params.prompt)) {
            existing.skillsUsed.add(skill)
          }
        }
        if (params.sessionId) existing.sessionId = params.sessionId
        return existing
      }

      let wsId = params.workspaceId ?? null
      let wsName = wsId ? workspaceMetaById.get(wsId)?.name ?? 'Workspace' : 'Workspace'
      let wsPath = wsId ? workspaceMetaById.get(wsId)?.path ?? '' : ''

      if (!wsPath && orca.host.has('workspace.list')) {
        await refreshWorkspaceCache()
        if (wsId) {
          const meta = workspaceMetaById.get(wsId)
          if (meta) {
            wsName = meta.name
            wsPath = meta.path
          }
        }
      }

      const baselineDiff = wsPath
        ? await getDiffStats(wsPath)
        : { files: 0, insertions: 0, deletions: 0 }
      const rawText = params.prompt ?? params.title ?? ''
      const resolvedAgent =
        normalizeAgentName(params.agent) !== 'unknown'
          ? normalizeAgentName(params.agent)
          : inferAgentFromPaneKey(params.paneKey)
      const trace: ActiveTrace = {
        traceId: createRunId(),
        terminalId: params.terminalId ?? null,
        paneKey: params.paneKey ?? null,
        sessionId: params.sessionId ?? null,
        agent: resolvedAgent,
        workspaceId: wsId,
        workspaceName: wsName,
        title: summarizePromptTitle(rawText),
        taskType: classifyTaskType(rawText),
        skillsUsed: new Set(extractSkillsFromText(rawText)),
        startedAt: now(),
        blockedCount: 0,
        toolCallCount: 0,
        loopCount: 0,
        lastToolSignature: null,
        consecutiveSameTool: 0,
        baselineDiff
      }

      if (trace.terminalId) tracesByTerminalId.set(trace.terminalId, trace)
      if (trace.paneKey) tracesByPaneKey.set(trace.paneKey, trace)
      return trace
    }

    const finalizeTrace = async (
      trace: ActiveTrace,
      outcome: EvalOutcome,
      finishedAt: number
    ): Promise<void> => {
      if (trace.terminalId) tracesByTerminalId.delete(trace.terminalId)
      if (trace.paneKey) tracesByPaneKey.delete(trace.paneKey)

      const wsPath = trace.workspaceId ? workspaceMetaById.get(trace.workspaceId)?.path ?? '' : ''
      const afterDiff = wsPath
        ? await getDiffStats(wsPath)
        : { files: 0, insertions: 0, deletions: 0 }
      const diffFiles = Math.max(0, afterDiff.files - trace.baselineDiff.files) || afterDiff.files
      const diffInsertions = Math.max(0, afterDiff.insertions - trace.baselineDiff.insertions)
      const diffDeletions = Math.max(0, afterDiff.deletions - trace.baselineDiff.deletions)

      let testSignal = 'unknown' as EvaluatedRun['testSignal']
      if (trace.terminalId && orca.host.has('terminal.read')) {
        try {
          const termOut = await orca.host.call('terminal.read', {
            terminalId: trace.terminalId,
            maxLines: 80
          })
          testSignal = detectTestSignalFromLines(termOut.lines)
        } catch {
          // Terminal may already be closed.
        }
      }

      let totalTokens = 0
      if (trace.sessionId && orca.host.has('agent.listSessions')) {
        try {
          const sessionsRes = await orca.host.call('agent.listSessions', {
            workspaceId: trace.workspaceId ?? undefined,
            limit: 20
          })
          const match = sessionsRes.sessions.find((s) => s.sessionId === trace.sessionId)
          if (match) {
            totalTokens = match.totalTokens
            if (trace.agent === 'unknown') {
              trace.agent = normalizeAgentName(match.agent)
            }
            if (trace.title === 'Agent Task' && match.title.trim()) {
              trace.title = summarizePromptTitle(match.title)
              trace.taskType = classifyTaskType(trace.title)
              for (const sk of extractSkillsFromText(match.title)) {
                trace.skillsUsed.add(sk)
              }
            }
          }
        } catch {
          // Ignore session lookup errors.
        }
      }

      if (trace.agent === 'unknown' && orca.host.has('agents.list')) {
        try {
          const liveAgents = await orca.host.call('agents.list', {
            workspaceId: trace.workspaceId ?? undefined
          })
          const match = liveAgents.agents.find(
            (a) =>
              (trace.sessionId && a.sessionId === trace.sessionId) ||
              (trace.terminalId && a.terminalId === trace.terminalId)
          )
          if (match?.agent) {
            trace.agent = normalizeAgentName(match.agent)
          }
          if (trace.title === 'Agent Task' && match?.task?.title) {
            trace.title = summarizePromptTitle(match.task.title)
            trace.taskType = classifyTaskType(trace.title)
          }
        } catch {
          // Ignore agents.list errors.
        }
      }

      if (trace.agent === 'unknown' && trace.terminalId === null) {
        trace.agent = 'antigravity'
      }

      if (trace.sessionId && trace.skillsUsed.size === 0) {
        for (const sk of getSessionSkills(trace.sessionId)) {
          trace.skillsUsed.add(sk)
        }
      }

      const durationMs = Math.max(0, finishedAt - trace.startedAt)
      const { score, confidence, reasons, breakdown } = computeAutoScore({
        outcome,
        firstPass: true,
        reworkCount: 0,
        blockedCount: trace.blockedCount,
        loopCount: trace.loopCount,
        durationMs,
        totalTokens,
        diffInsertions,
        diffDeletions,
        testSignal
      })

      const run: EvaluatedRun = {
        id: trace.traceId,
        sessionId: trace.sessionId,
        terminalId: trace.terminalId,
        agent: trace.agent,
        workspaceId: trace.workspaceId,
        workspaceName: trace.workspaceName,
        title: trace.title,
        taskType: trace.taskType,
        skillsUsed: Array.from(trace.skillsUsed),
        outcome,
        firstPass: outcome === 'success' || outcome === 'unconfirmed' || outcome === 'unknown',
        reworkCount: 0,
        blockedCount: trace.blockedCount,
        toolCallCount: trace.toolCallCount,
        loopCount: trace.loopCount,
        durationMs,
        totalTokens,
        diffFiles,
        diffInsertions,
        diffDeletions,
        testSignal,
        autoScore: score,
        finalScore: score,
        confidence,
        userVote: null,
        breakdown,
        reasons,
        startedAt: trace.startedAt,
        finishedAt
      }

      const existing = await readStoredRuns(orca)
      const filtered = run.sessionId
        ? existing.filter((r) => r.sessionId !== run.sessionId)
        : existing
      await saveStoredRuns(orca, [run, ...filtered])
      lastNotice = `Đã chấm ${run.agent} (${run.finalScore}★) cho task "${run.title}".`
      await buildAndSyncUi()
    }

    // Never block user/agent prompts; observe prompt metadata & rework signals passively.
    orca.hooks.on('agent.prompt.before', async (event, next) => {
      const promptTs = now()
      const existingRuns = await readStoredRuns(orca)
      if (isLikelyReworkPrompt(event.prompt)) {
        const recentIdx = existingRuns.findIndex(
          (r) =>
            r.terminalId === event.terminalId &&
            promptTs - r.finishedAt <= REWORK_WINDOW_MS &&
            promptTs >= r.finishedAt
        )
        if (recentIdx >= 0) {
          const prev = existingRuns[recentIdx]
          const nextRework = prev.reworkCount + 1
          const { score, confidence, reasons, breakdown } = computeAutoScore({
            outcome: prev.outcome,
            firstPass: false,
            reworkCount: nextRework,
            blockedCount: prev.blockedCount,
            loopCount: prev.loopCount,
            durationMs: prev.durationMs,
            totalTokens: prev.totalTokens,
            diffInsertions: prev.diffInsertions,
            diffDeletions: prev.diffDeletions,
            testSignal: prev.testSignal,
            deepEval: prev.deepEval
          })
          existingRuns[recentIdx] = {
            ...prev,
            firstPass: false,
            reworkCount: nextRework,
            autoScore: score,
            finalScore: applyUserVote(score, prev.userVote),
            confidence,
            breakdown,
            reasons
          }
          await saveStoredRuns(orca, existingRuns)
          void buildAndSyncUi()
        }
      }

      await startOrReuseTrace({
        terminalId: event.terminalId,
        agent: event.agent,
        prompt: event.prompt
      })
      return next(event)
    })

    // Observe tool calls to detect SKILL.md reads and repeated command loops.
    orca.hooks.on('agent.tool.after', (event) => {
      const trace = event.terminalId ? tracesByTerminalId.get(event.terminalId) : undefined
      if (!trace) return
      trace.toolCallCount += 1

      const inputStr = JSON.stringify(event.input ?? {})
      for (const skill of extractSkillsFromText(inputStr)) {
        trace.skillsUsed.add(skill)
      }

      const sig = `${event.tool}:${inputStr.slice(0, 120)}`
      if (trace.lastToolSignature === sig) {
        trace.consecutiveSameTool += 1
        if (trace.consecutiveSameTool >= 3) {
          trace.loopCount += 1
        }
      } else {
        trace.lastToolSignature = sig
        trace.consecutiveSameTool = 1
      }
    })

    orca.events.on('agent.status.changed', async (payload) => {
      const trace =
        (payload.terminalId ? tracesByTerminalId.get(payload.terminalId) : undefined) ??
        tracesByPaneKey.get(payload.paneKey) ??
        (await startOrReuseTrace({
          terminalId: payload.terminalId,
          paneKey: payload.paneKey,
          sessionId: payload.sessionId ?? null,
          workspaceId: payload.workspaceListId ?? payload.workspaceId,
          title: payload.title
        }))

      if (payload.sessionId) trace.sessionId = payload.sessionId
      if (payload.workspaceListId || payload.workspaceId) {
        trace.workspaceId = payload.workspaceListId ?? payload.workspaceId
      }

      if (payload.state === 'blocked' || payload.state === 'waiting') {
        trace.blockedCount += 1
        return
      }

      if (payload.state === 'done') {
        const outcome = mapHostOutcome(payload.mainAgent?.outcome)
        await finalizeTrace(trace, outcome, payload.receivedAt || now())
      }
    })

    orca.events.on('workspace.changed', () => {
      void refreshWorkspaceCache()
    })

    orca.panels.handle('eval.getSnapshot', async () => buildAndSyncUi())
    orca.panels.handle('eval.syncSessions', async () => syncHistorySessions())

    orca.panels.handle('eval.voteRun', async ({ runId, vote }: { runId: string; vote: UserVote }) => {
      const runs = await readStoredRuns(orca)
      const updated = runs.map((r) => {
        if (r.id !== runId) return r
        const confidence = resolveConfidence({
          outcome: r.outcome,
          testSignal: r.testSignal,
          diffInsertions: r.diffInsertions,
          diffDeletions: r.diffDeletions,
          deepEval: r.deepEval,
          userVote: vote
        })
        return {
          ...r,
          userVote: vote,
          confidence,
          finalScore: applyUserVote(r.autoScore, vote)
        }
      })
      await saveStoredRuns(orca, updated)
      lastNotice = vote ? 'Đã cập nhật đánh giá thủ công.' : 'Đã bỏ đánh giá thủ công.'
      return buildAndSyncUi()
    })

    orca.panels.handle(
      'eval.saveDeepEvalConfig',
      async ({
        provider,
        model,
        apiKey
      }: {
        provider: DeepEvalProvider
        model?: string
        apiKey?: string
      }) => {
        const trimmedKey = (apiKey ?? '').trim()
        let cleanProvider: DeepEvalProvider = provider === 'gemini' ? 'gemini' : 'openai'
        if (trimmedKey.startsWith('AIza') || trimmedKey.startsWith('AQ.')) {
          cleanProvider = 'gemini'
        } else if (trimmedKey.startsWith('sk-')) {
          cleanProvider = 'openai'
        }

        const defaultModel = cleanProvider === 'gemini' ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini'
        let cleanModel = (model ?? '').trim() || defaultModel
        if (
          cleanProvider === 'gemini' &&
          (cleanModel.startsWith('gpt-') || cleanModel === 'gemini-2.5-flash')
        ) {
          cleanModel = 'gemini-3.5-flash-lite'
        } else if (cleanProvider === 'openai' && cleanModel.startsWith('gemini-')) {
          cleanModel = 'gpt-4o-mini'
        }

        await orca.storage.set(STORAGE_DEEPEVAL_CFG_KEY, {
          provider: cleanProvider,
          model: cleanModel
        })

        if (trimmedKey) {
          await orca.secrets.set(`${SECRET_DEEPEVAL_KEY_PREFIX}${cleanProvider}`, trimmedKey)
        }

        lastNotice = `Đã lưu cấu hình DeepEval (${cleanProvider} · ${cleanModel}).`
        return buildAndSyncUi()
      }
    )

    orca.panels.handle('eval.runDeepEval', async ({ runId }: { runId: string }) => {
      const status = await getDeepEvalStatus()
      if (!status.pythonAvailable) {
        throw new Error('Không tìm thấy Python trên máy. Hãy cài Python 3.10+ trước.')
      }
      if (!status.deepevalInstalled) {
        throw new Error('Chưa cài gói deepeval. Hãy chạy: pip install deepeval')
      }

      const apiKey = await orca.secrets.get(`${SECRET_DEEPEVAL_KEY_PREFIX}${status.provider}`)
      if (!apiKey || !apiKey.trim()) {
        throw new Error(
          `Chưa có API Key cho ${status.provider}. Hãy nhập API Key trong mục Cấu hình DeepEval.`
        )
      }

      const runs = await readStoredRuns(orca)
      const target = runs.find((r) => r.id === runId)
      if (!target) {
        throw new Error('Không tìm thấy phiên chạy cần chấm DeepEval.')
      }

      const deepEval = await execDeepEval({
        run: target,
        provider: status.provider,
        model: status.model,
        apiKey: apiKey.trim(),
        now: now()
      })

      const rescored = computeAutoScore({
        outcome: target.outcome,
        firstPass: target.firstPass,
        reworkCount: target.reworkCount,
        blockedCount: target.blockedCount,
        loopCount: target.loopCount,
        durationMs: target.durationMs,
        totalTokens: target.totalTokens,
        diffInsertions: target.diffInsertions,
        diffDeletions: target.diffDeletions,
        testSignal: target.testSignal,
        deepEval
      })

      const updated = runs.map((r) =>
        r.id === runId
          ? {
              ...r,
              deepEval,
              confidence: 'verified' as const,
              autoScore: rescored.score,
              finalScore: applyUserVote(rescored.score, r.userVote),
              breakdown: rescored.breakdown,
              reasons: rescored.reasons
            }
          : r
      )
      await saveStoredRuns(orca, updated)
      lastNotice = `DeepEval đã chấm "${target.title}": ${rescored.score.toFixed(1)}★.`
      return buildAndSyncUi()
    })

    orca.panels.handle(
      'eval.overrideTaskType',
      async ({ runId, taskType }: { runId: string; taskType: TaskType }) => {
        const runs = await readStoredRuns(orca)
        const updated = runs.map((r) => (r.id === runId ? { ...r, taskType } : r))
        await saveStoredRuns(orca, updated)
        lastNotice = 'Đã cập nhật phân loại task.'
        return buildAndSyncUi()
      }
    )

    orca.panels.handle(
      'eval.setRunSkills',
      async ({ runId, skills }: { runId: string; skills: string[] }) => {
        const cleanSkills = Array.from(
          new Set(skills.map((s) => s.trim().toLowerCase()).filter(Boolean))
        )
        const runs = await readStoredRuns(orca)
        const updated = runs.map((r) => (r.id === runId ? { ...r, skillsUsed: cleanSkills } : r))
        await saveStoredRuns(orca, updated)
        lastNotice = 'Đã cập nhật danh sách Skill cho phiên chạy.'
        return buildAndSyncUi()
      }
    )

    orca.panels.handle('eval.deleteRun', async ({ runId }: { runId: string }) => {
      const runs = await readStoredRuns(orca)
      const remaining = runs.filter((r) => r.id !== runId)
      await saveStoredRuns(orca, remaining)
      lastNotice = 'Đã xóa bản ghi đánh giá.'
      return buildAndSyncUi()
    })

    orca.panels.handle('eval.clearAll', async () => {
      await saveStoredRuns(orca, [])
      lastNotice = 'Đã xóa toàn bộ lịch sử đánh giá.'
      return buildAndSyncUi()
    })

    orca.commands.register('refresh-eval', async () => {
      const snapshot = await syncHistorySessions()
      return `Agent Evaluator: ${snapshot.totalRuns} phiên đánh giá.`
    })

    void refreshWorkspaceCache().then(() => buildAndSyncUi())
  }
}

const defaultWorker = createWorker()
export default defaultWorker
