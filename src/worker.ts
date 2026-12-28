import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  computeJudgeAlignmentMetrics,
  extractCalibrationCases,
  selectCalibrationExamplesForRun
} from './calibration'
import {
  classifyTaskMode,
  classifyTaskType,
  detectVerificationSignals,
  extractCommandLogsFromLines,
  extractSkillsFromText,
  inferAgentFromPaneKey,
  isLikelyReworkPrompt,
  isValidSkillName,
  isWriteToolName,
  normalizeAgentName
} from './classifier'
import {
  buildCliJudgeExecutionPlan,
  detectCliJudges,
  executeCliJudgeForRun,
  readTranscriptTrajectoryForEval,
  type CliJudgeEnvProbe,
  type RunCliJudgeParams
} from './deepeval'
import { detectAntiTamperSignals, evaluateHardCeiling } from './gates'
import {
  captureGitAfterSnapshot,
  captureGitBaseline,
  computeDiffDeltaFromStats,
  readCodexRealTitle,
  readGitDiffStats,
  readLocalTranscriptTelemetry,
  readSkillsFromLocalSessionTranscript,
  type GitAfterSnapshot,
  type GitBaseline,
  type GitDiffStats,
  type LocalTranscriptTelemetry
} from './git'
import {
  ALL_FEEDBACK_TAGS,
  JUDGE_MODE_LABELS,
  MAX_IPC_SNAPSHOT_BYTES,
  MAX_STORED_RUNS,
  selectRunsForBatchDeepEval,
  type AntiTamperFlag,
  type BatchDeepEvalFilter,
  type BatchDeepEvalItemError,
  type BatchDeepEvalState,
  type BuildSignal,
  type CalibrationCase,
  type DeepEvalConfigStatus,
  type DeepEvalDimensionScore,
  type DeepEvalDimensions,
  type DeepEvalResult,
  type EvalOutcome,
  type EvalSnapshot,
  type EvaluatedRun,
  type FeedbackReasonTag,
  type JudgeSelectionMode,
  type TaskMode,
  type TaskType,
  type TestSignal,
  type TrajectorySummary,
  type UserFeedback,
  type UserVote
} from './protocol'
import {
  applyUserVote,
  buildEvalSnapshot,
  computeAutoScore,
  computeWorkspaceTokenMedians,
  resolveConfidence,
  resolveTokenBaseline
} from './scoring'
import { analyzeTrajectory, classifyToolEvent, type ToolEvent } from './trajectory'

const STORAGE_RUNS_KEY = 'eval.runs.v1'
const STORAGE_SYNC_TS_KEY = 'eval.lastSyncedAt.v1'
const STORAGE_DEEPEVAL_CFG_KEY = 'eval.deepeval.v1'
const STORAGE_CALIBRATION_KEY = 'eval.calibration.v1'
const CLI_PROBE_CACHE_TTL_MS = 30_000
const REWORK_WINDOW_MS = 10 * 60_000
const MAX_HISTORY_DURATION_MS = 2 * 60 * 60_000
const MAX_EVIDENCE_RUNS = 15
const SAFE_IPC_SNAPSHOT_BYTES = 240_000
const MAX_STORAGE_TITLE_CHARS = 120
const MAX_STORAGE_PROMPT_CHARS = 1_200
const MAX_STORAGE_LOGS_CHARS = 1_500
const MAX_STORAGE_PATCH_CHARS = 3_000
const MAX_STORAGE_CHANGED_FILES = 25
const MAX_STORAGE_REASONS = 6
const MAX_CALIBRATION_CASES = 8
const MAX_TRACE_TOOL_EVENTS = 120

const VALID_FEEDBACK_TAG_SET = new Set<string>(ALL_FEEDBACK_TAGS)

type ActiveTrace = {
  traceId: string
  terminalId: string | null
  paneKey: string | null
  sessionId: string | null
  agent: string
  workspaceId: string | null
  workspaceName: string
  title: string
  fullPrompt: string
  taskType: TaskType
  taskMode: TaskMode
  hasWriteTool: boolean
  skillsUsed: Set<string>
  startedAt: number
  blockedCount: number
  toolCallCount: number
  loopCount: number
  lastToolSignature: string | null
  consecutiveSameTool: number
  toolLogEntries: string[]
  toolEvents: ToolEvent[]
  baseline: GitBaseline
}

export type WorkerDeps = {
  readDiffStats?: (workspacePath: string) => Promise<GitDiffStats>
  captureBaseline?: (workspacePath: string) => Promise<GitBaseline>
  captureAfterSnapshot?: (
    workspacePath: string,
    baseline: GitBaseline
  ) => Promise<GitAfterSnapshot>
  readSessionSkills?: (sessionId: string) => string[]
  readSessionTokens?: (sessionId: string) => number
  readSessionVerification?: (sessionId: string) => {
    buildSignal: BuildSignal
    testSignal: TestSignal
    commandLogs?: string
  }
  readSessionTelemetry?: (sessionId: string) => LocalTranscriptTelemetry | null
  readSessionRealTitle?: (sessionId: string) => string | null
  readSessionTrajectory?: (sessionId: string | null) => TrajectorySummary | null
  detectCliJudges?: () => Promise<CliJudgeEnvProbe>
  runCliJudge?: (params: RunCliJudgeParams) => Promise<DeepEvalResult>
  now?: () => number
}

function createRunId(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

function createIdleBatchState(): BatchDeepEvalState {
  return {
    running: false,
    cancelRequested: false,
    status: 'idle',
    total: 0,
    processed: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    currentRunId: null,
    currentTitle: null,
    message: null,
    errors: [],
    startedAt: null,
    finishedAt: null
  }
}

function normalizeJudgeMode(raw: unknown): JudgeSelectionMode {
  if (raw === 'agy' || raw === 'claude' || raw === 'codex' || raw === 'auto') {
    return raw
  }
  return 'auto'
}

function normalizeAntiTamperFlags(raw: unknown): AntiTamperFlag[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const valid = raw
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item): AntiTamperFlag | null => {
      const code = item.code
      if (
        code !== 'test_skipped' &&
        code !== 'assertions_removed' &&
        code !== 'checks_disabled' &&
        code !== 'bugfix_test_only'
      ) {
        return null
      }
      const severity = item.severity === 'medium' ? 'medium' : 'high'
      const message = typeof item.message === 'string' ? item.message : ''
      if (!message) return null
      return {
        code,
        severity,
        message,
        ...(typeof item.file === 'string' ? { file: item.file } : {})
      }
    })
    .filter((x): x is AntiTamperFlag => x !== null)
  return valid
}

function normalizeFeedbackTags(raw: unknown): FeedbackReasonTag[] {
  if (!Array.isArray(raw)) return []
  const out: FeedbackReasonTag[] = []
  for (const item of raw) {
    if (typeof item === 'string' && VALID_FEEDBACK_TAG_SET.has(item)) {
      const tag = item as FeedbackReasonTag
      if (!out.includes(tag)) out.push(tag)
    }
  }
  return out
}

function normalizeUserFeedback(raw: unknown): UserFeedback | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  const vote: UserVote = rec.vote === 'up' || rec.vote === 'down' ? rec.vote : null
  if (!vote) return undefined
  const tags = normalizeFeedbackTags(rec.tags)
  const note = typeof rec.note === 'string' && rec.note.trim() ? rec.note.trim().slice(0, 200) : ''
  const votedAt = typeof rec.votedAt === 'number' ? rec.votedAt : 0
  return {
    vote,
    ...(tags.length > 0 ? { tags } : {}),
    ...(note ? { note } : {}),
    votedAt
  }
}

function normalizeTrajectory(raw: unknown): TrajectorySummary | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.totalToolCalls !== 'number') return undefined
  return {
    totalToolCalls: rec.totalToolCalls,
    successfulToolCalls:
      typeof rec.successfulToolCalls === 'number' ? rec.successfulToolCalls : rec.totalToolCalls,
    failedToolCalls: typeof rec.failedToolCalls === 'number' ? rec.failedToolCalls : 0,
    toolSuccessRate: typeof rec.toolSuccessRate === 'number' ? rec.toolSuccessRate : null,
    errorLoopCount: typeof rec.errorLoopCount === 'number' ? rec.errorLoopCount : 0,
    oscillationLoopCount:
      typeof rec.oscillationLoopCount === 'number' ? rec.oscillationLoopCount : 0,
    repeatedErrorCount: typeof rec.repeatedErrorCount === 'number' ? rec.repeatedErrorCount : 0,
    editedWithoutReadCount:
      typeof rec.editedWithoutReadCount === 'number' ? rec.editedWithoutReadCount : 0,
    editedAfterLastVerify: Boolean(rec.editedAfterLastVerify)
  }
}

function normalizeStoredRun(raw: unknown): EvaluatedRun | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Partial<EvaluatedRun>
  if (typeof r.id !== 'string' || typeof r.agent !== 'string') return null
  const title = typeof r.title === 'string' ? r.title : 'Agent Task'
  const diffFiles = typeof r.diffFiles === 'number' ? r.diffFiles : 0
  const taskMode: TaskMode =
    r.taskMode === 'qa' || r.taskMode === 'code'
      ? r.taskMode
      : classifyTaskMode(r.fullPrompt ?? title, { diffFiles })
  const buildSignal: BuildSignal =
    r.buildSignal === 'pass' || r.buildSignal === 'fail' ? r.buildSignal : 'unknown'
  const antiTamperFlags = normalizeAntiTamperFlags(r.antiTamperFlags)
  const trajectory = normalizeTrajectory(r.trajectory)
  const userFeedback = normalizeUserFeedback(r.userFeedback)

  return {
    id: r.id,
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : null,
    terminalId: typeof r.terminalId === 'string' ? r.terminalId : null,
    agent: r.agent,
    workspaceId: typeof r.workspaceId === 'string' ? r.workspaceId : null,
    workspaceName: typeof r.workspaceName === 'string' ? r.workspaceName : 'Workspace',
    title,
    taskType:
      r.taskType === 'bugfix' ||
      r.taskType === 'feature' ||
      r.taskType === 'refactor' ||
      r.taskType === 'ui' ||
      r.taskType === 'review' ||
      r.taskType === 'ops'
        ? r.taskType
        : 'feature',
    taskMode,
    skillsUsed: Array.isArray(r.skillsUsed)
      ? r.skillsUsed.filter((s): s is string => typeof s === 'string' && isValidSkillName(s))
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
    ...(trajectory ? { trajectory } : {}),
    durationMs: typeof r.durationMs === 'number' ? r.durationMs : 0,
    totalTokens: typeof r.totalTokens === 'number' ? r.totalTokens : 0,
    diffFiles,
    diffInsertions: typeof r.diffInsertions === 'number' ? r.diffInsertions : 0,
    diffDeletions: typeof r.diffDeletions === 'number' ? r.diffDeletions : 0,
    testSignal:
      r.testSignal === 'pass' || r.testSignal === 'fail' ? r.testSignal : 'unknown',
    buildSignal,
    ...(antiTamperFlags && antiTamperFlags.length > 0 ? { antiTamperFlags } : {}),
    ...(r.ceilingApplied && typeof r.ceilingApplied.cap === 'number'
      ? { ceilingApplied: r.ceilingApplied }
      : {}),
    ...(typeof r.fullPrompt === 'string' && r.fullPrompt ? { fullPrompt: r.fullPrompt } : {}),
    ...(typeof r.commandLogs === 'string' && r.commandLogs ? { commandLogs: r.commandLogs } : {}),
    ...(typeof r.diffPatchExcerpt === 'string' && r.diffPatchExcerpt
      ? { diffPatchExcerpt: r.diffPatchExcerpt }
      : {}),
    ...(Array.isArray(r.changedFiles)
      ? { changedFiles: r.changedFiles.filter((f): f is string => typeof f === 'string') }
      : {}),
    ...(typeof r.baselineSha === 'string' || r.baselineSha === null
      ? { baselineSha: r.baselineSha }
      : {}),
    ...(typeof r.afterSha === 'string' || r.afterSha === null ? { afterSha: r.afterSha } : {}),
    ...(r.hasPersistedEvidence === true ? { hasPersistedEvidence: true } : {}),
    autoScore: typeof r.autoScore === 'number' ? r.autoScore : 3.0,
    finalScore: typeof r.finalScore === 'number' ? r.finalScore : 3.0,
    ...(r.confidence === 'verified' ||
    r.confidence === 'partial' ||
    r.confidence === 'unverified'
      ? { confidence: r.confidence }
      : {}),
    userVote: r.userVote === 'up' || r.userVote === 'down' ? r.userVote : null,
    ...(userFeedback ? { userFeedback } : {}),
    ...(r.deepEval ? { deepEval: r.deepEval } : {}),
    ...(r.breakdown ? { breakdown: r.breakdown } : {}),
    reasons: Array.isArray(r.reasons)
      ? r.reasons.filter((s): s is string => typeof s === 'string')
      : [],
    startedAt: typeof r.startedAt === 'number' ? r.startedAt : 0,
    finishedAt: typeof r.finishedAt === 'number' ? r.finishedAt : 0
  }
}

function isRetentionProtectedRun(run: EvaluatedRun): boolean {
  return Boolean(run.deepEval) || run.userVote === 'up' || run.userVote === 'down'
}

/**
 * Applies a ring-buffer retention cap on persisted runs, preserving judged and user-voted runs first.
 * Formula: Keep newest protected runs (deepEval or userVote) up to maxRuns, fill remaining slots with newest regular runs, then sort newest-first.
 * Warning: Guarantees output length <= maxRuns (default 100) without mutating input array.
 */
export function applyRunRetention(
  runs: readonly EvaluatedRun[],
  maxRuns = MAX_STORED_RUNS
): EvaluatedRun[] {
  const limit = Math.max(1, Math.floor(maxRuns))
  const sorted = [...runs].sort((a, b) => b.finishedAt - a.finishedAt)
  if (sorted.length <= limit) return sorted

  const protectedRuns: EvaluatedRun[] = []
  const regularRuns: EvaluatedRun[] = []
  for (const run of sorted) {
    if (isRetentionProtectedRun(run)) protectedRuns.push(run)
    else regularRuns.push(run)
  }

  const keptProtected = protectedRuns.slice(0, limit)
  const remainingSlots = Math.max(0, limit - keptProtected.length)
  const keptRegular = regularRuns.slice(0, remainingSlots)
  return [...keptProtected, ...keptRegular].sort((a, b) => b.finishedAt - a.finishedAt)
}

function compactDimensionScore(dim: DeepEvalDimensionScore): DeepEvalDimensionScore {
  return {
    score01: dim.score01,
    reason: dim.reason.slice(0, 220),
    evidences: dim.evidences.slice(0, 3).map((e) => e.slice(0, 160)),
    redFlags: dim.redFlags.slice(0, 3).map((rf) => rf.slice(0, 160))
  }
}

function compactDeepEval(
  deepEval: DeepEvalResult,
  mode: 'storage' | 'full_ipc' | 'compact_dims' | 'minimal'
): DeepEvalResult {
  const maxReason = mode === 'minimal' ? 120 : mode === 'compact_dims' ? 220 : 420
  const { dimensions, ...rest } = deepEval
  const base: DeepEvalResult = {
    ...rest,
    reason: deepEval.reason.slice(0, maxReason),
    ...(deepEval.biasWarning ? { biasWarning: deepEval.biasWarning.slice(0, 220) } : {})
  }
  if (!dimensions || mode === 'compact_dims' || mode === 'minimal') {
    return base
  }
  const compactDims: DeepEvalDimensions = {
    taskCompletion: compactDimensionScore(dimensions.taskCompletion),
    groundedClaims: compactDimensionScore(dimensions.groundedClaims),
    ...(dimensions.diffHygiene !== undefined
      ? {
          diffHygiene: dimensions.diffHygiene ? compactDimensionScore(dimensions.diffHygiene) : null
        }
      : {})
  }
  return { ...base, dimensions: compactDims }
}

/**
 * Trims heavy per-run evidence fields before persisting to storage.json to prevent unbounded disk bloat.
 * Formula: Bound prompt/logs/patch/reasons lengths; strip raw evidence outside the recent evidence window while preserving hasPersistedEvidence.
 * Warning: Never removes score, trajectory, DeepEval verdict, or user vote metadata.
 */
export function compactRunForStorage(run: EvaluatedRun, keepEvidence: boolean): EvaluatedRun {
  const hadEvidence = Boolean(
    run.hasPersistedEvidence ||
      run.fullPrompt?.trim() ||
      run.commandLogs?.trim() ||
      run.diffPatchExcerpt?.trim()
  )
  const {
    fullPrompt,
    commandLogs,
    diffPatchExcerpt,
    changedFiles,
    deepEval,
    ...rest
  } = run

  const trimmedReasons = run.reasons.slice(0, MAX_STORAGE_REASONS).map((s) => s.slice(0, 180))
  const compactedBase: EvaluatedRun = {
    ...rest,
    title: run.title.slice(0, MAX_STORAGE_TITLE_CHARS),
    reasons: trimmedReasons,
    ...(deepEval ? { deepEval: compactDeepEval(deepEval, 'storage') } : {}),
    ...(hadEvidence ? { hasPersistedEvidence: true } : {})
  }

  if (!keepEvidence) {
    return compactedBase
  }

  return {
    ...compactedBase,
    ...(fullPrompt?.trim() ? { fullPrompt: fullPrompt.slice(0, MAX_STORAGE_PROMPT_CHARS) } : {}),
    ...(commandLogs?.trim() ? { commandLogs: commandLogs.slice(-MAX_STORAGE_LOGS_CHARS) } : {}),
    ...(diffPatchExcerpt?.trim()
      ? { diffPatchExcerpt: diffPatchExcerpt.slice(0, MAX_STORAGE_PATCH_CHARS) }
      : {}),
    ...(changedFiles && changedFiles.length > 0
      ? { changedFiles: changedFiles.slice(0, MAX_STORAGE_CHANGED_FILES) }
      : {})
  }
}

function sanitizeRunForIpc(
  run: EvaluatedRun,
  detailLevel: 'full' | 'compact_dims' | 'minimal'
): EvaluatedRun {
  const hadEvidence = Boolean(
    run.hasPersistedEvidence ||
      run.fullPrompt?.trim() ||
      run.commandLogs?.trim() ||
      run.diffPatchExcerpt?.trim()
  )
  const {
    fullPrompt: _fp,
    commandLogs: _cl,
    diffPatchExcerpt: _dp,
    changedFiles: _cf,
    baselineSha: _bs,
    afterSha: _as,
    deepEval,
    ...rest
  } = run

  const reasons =
    detailLevel === 'minimal'
      ? []
      : detailLevel === 'compact_dims'
        ? run.reasons.slice(0, 3).map((s) => s.slice(0, 140))
        : run.reasons.slice(0, MAX_STORAGE_REASONS).map((s) => s.slice(0, 160))

  const nextDeepEval = deepEval
    ? compactDeepEval(
        deepEval,
        detailLevel === 'full' ? 'full_ipc' : detailLevel
      )
    : undefined

  return {
    ...rest,
    title: run.title.slice(0, detailLevel === 'minimal' ? 80 : MAX_STORAGE_TITLE_CHARS),
    reasons,
    ...(hadEvidence ? { hasPersistedEvidence: true } : {}),
    ...(nextDeepEval ? { deepEval: nextDeepEval } : {})
  }
}

const UTF8_ENCODER = new TextEncoder()

/**
 * Computes the exact UTF-8 byte length of a JSON-serialized payload.
 * Formula: Encode JSON.stringify(value) via TextEncoder and read .byteLength.
 * Warning: Used for strict IPC frame budget checks (< 262,144 bytes) without requiring @types/node Buffer.
 */
export function utf8JsonByteLength(value: unknown): number {
  return UTF8_ENCODER.encode(JSON.stringify(value)).byteLength
}

/**
 * Strips storage-only raw logs/patches and enforces a hard UTF-8 byte ceiling below Orca's 262,144-byte IPC limit.
 * Formula: Always omit fullPrompt/commandLogs/diffPatchExcerpt/changedFiles; progressively compact older runs if UTF-8 JSON size exceeds maxBytes.
 * Warning: Target default 240,000 bytes leaves headroom for JSON-RPC envelope framing while preserving UI fields.
 */
export function sanitizeSnapshotForIpc(
  snapshot: EvalSnapshot,
  maxBytes = SAFE_IPC_SNAPSHOT_BYTES
): EvalSnapshot {
  const ceiling = Math.min(Math.max(16_384, maxBytes), MAX_IPC_SNAPSHOT_BYTES - 1_024)

  const stage0: EvalSnapshot = {
    ...snapshot,
    runs: snapshot.runs.slice(0, MAX_STORED_RUNS).map((r) => sanitizeRunForIpc(r, 'full'))
  }
  if (utf8JsonByteLength(stage0) <= ceiling) return stage0

  const stage1: EvalSnapshot = {
    ...stage0,
    runs: snapshot.runs
      .slice(0, MAX_STORED_RUNS)
      .map((r, idx) => sanitizeRunForIpc(r, idx < 25 ? 'full' : 'compact_dims'))
  }
  if (utf8JsonByteLength(stage1) <= ceiling) return stage1

  const stage2: EvalSnapshot = {
    ...stage1,
    skills: stage1.skills.map((sk) => ({ ...sk, sampleRuns: sk.sampleRuns.slice(0, 3) })),
    runs: snapshot.runs
      .slice(0, MAX_STORED_RUNS)
      .map((r, idx) => sanitizeRunForIpc(r, idx < 10 ? 'full' : 'minimal'))
  }
  if (utf8JsonByteLength(stage2) <= ceiling) return stage2

  const stage3: EvalSnapshot = {
    ...stage2,
    ...(stage2.batchDeepEval
      ? {
          batchDeepEval: {
            ...stage2.batchDeepEval,
            errors: stage2.batchDeepEval.errors.slice(0, 5)
          }
        }
      : {}),
    matrix: stage2.matrix.map((m) => ({ ...m, explanation: m.explanation.slice(0, 160) })),
    skills: stage2.skills.map((sk) => ({
      ...sk,
      explanation: sk.explanation.slice(0, 160),
      sampleRuns: []
    })),
    runs: snapshot.runs.slice(0, MAX_STORED_RUNS).map((r) => sanitizeRunForIpc(r, 'minimal'))
  }
  if (utf8JsonByteLength(stage3) <= ceiling) return stage3

  // Last-resort tail trim guarantees strict compliance under pathological payloads.
  const trimmedRuns = [...stage3.runs]
  while (trimmedRuns.length > 0 && utf8JsonByteLength({ ...stage3, runs: trimmedRuns }) > ceiling) {
    const drop = Math.max(1, Math.ceil(trimmedRuns.length * 0.15))
    trimmedRuns.splice(Math.max(0, trimmedRuns.length - drop), drop)
  }
  return { ...stage3, runs: trimmedRuns }
}

async function readStoredRuns(orca: OrcaWorkerApi): Promise<EvaluatedRun[]> {
  const raw = await orca.storage.get(STORAGE_RUNS_KEY)
  if (!Array.isArray(raw)) return []
  return raw.map(normalizeStoredRun).filter((item): item is EvaluatedRun => item !== null)
}

async function saveStoredRuns(orca: OrcaWorkerApi, runs: readonly EvaluatedRun[]): Promise<void> {
  const retained = applyRunRetention(runs, MAX_STORED_RUNS)
  let evidenceKept = 0
  const compacted = retained.map((run, idx) => {
    const wantsEvidence = !run.deepEval || idx < 5
    const keepEvidence = wantsEvidence && evidenceKept < MAX_EVIDENCE_RUNS
    if (keepEvidence) evidenceKept += 1
    return compactRunForStorage(run, keepEvidence)
  })
  await orca.storage.set(STORAGE_RUNS_KEY, compacted as unknown as JsonValue)
}

async function readStoredCalibrationCases(orca: OrcaWorkerApi): Promise<CalibrationCase[]> {
  const raw = await orca.storage.get(STORAGE_CALIBRATION_KEY)
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is CalibrationCase =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as { id?: unknown }).id === 'string' &&
      typeof (item as { summary?: unknown }).summary === 'string'
  )
}

async function syncCalibrationStore(
  orca: OrcaWorkerApi,
  runs: readonly EvaluatedRun[]
): Promise<CalibrationCase[]> {
  const cases = extractCalibrationCases(runs, MAX_CALIBRATION_CASES)
  await orca.storage.set(STORAGE_CALIBRATION_KEY, cases as unknown as JsonValue)
  return cases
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

function rescoreRun(
  run: EvaluatedRun,
  context?: {
    tokenMedians?: ReadonlyMap<string, number>
    offsetsByTask?: Partial<Record<TaskType, number>>
  }
): EvaluatedRun {
  const taskMode: TaskMode =
    run.taskMode ??
    classifyTaskMode(run.fullPrompt ?? run.title, {
      diffFiles: run.diffFiles,
      skillsUsed: run.skillsUsed
    })
  const buildSignal: BuildSignal = run.buildSignal ?? 'unknown'
  const antiTamperFlags = run.antiTamperFlags ?? []
  const tokenBaseline = resolveTokenBaseline(run.taskType, taskMode, context?.tokenMedians)
  const calibrationOffset = context?.offsetsByTask?.[run.taskType] ?? 0

  const scored = computeAutoScore({
    outcome: run.outcome,
    firstPass: run.firstPass,
    reworkCount: run.reworkCount,
    blockedCount: run.blockedCount,
    loopCount: Math.max(run.loopCount, run.trajectory?.errorLoopCount ?? 0),
    durationMs: run.durationMs,
    totalTokens: run.totalTokens,
    diffFiles: run.diffFiles,
    diffInsertions: run.diffInsertions,
    diffDeletions: run.diffDeletions,
    testSignal: run.testSignal,
    buildSignal,
    taskType: run.taskType,
    taskMode,
    antiTamperFlags,
    trajectory: run.trajectory,
    tokenBaseline,
    calibrationOffset,
    deepEval: run.deepEval
  })
  const confidence = resolveConfidence({
    outcome: run.outcome,
    testSignal: run.testSignal,
    buildSignal,
    taskMode,
    diffFiles: run.diffFiles,
    diffInsertions: run.diffInsertions,
    diffDeletions: run.diffDeletions,
    antiTamperFlags,
    deepEval: run.deepEval,
    userVote: run.userVote
  })
  const ceilingForVote = evaluateHardCeiling({
    taskMode,
    taskType: run.taskType,
    outcome: run.outcome,
    firstPass: run.firstPass,
    reworkCount: run.reworkCount,
    buildSignal,
    testSignal: run.testSignal,
    diffFiles: run.diffFiles,
    diffInsertions: run.diffInsertions,
    diffDeletions: run.diffDeletions,
    antiTamperFlags,
    hasDeepEval: Boolean(run.deepEval),
    confidence
  })
  const finalScore = applyUserVote(scored.score, run.userVote, ceilingForVote?.cap)
  const ceilingApplied = ceilingForVote ?? scored.ceilingApplied

  const { ceilingApplied: _prevCeil, ...baseRun } = run
  return {
    ...baseRun,
    taskMode,
    buildSignal,
    autoScore: scored.score,
    finalScore,
    confidence,
    ...(ceilingApplied ? { ceilingApplied } : { ceilingApplied: null }),
    breakdown: scored.breakdown,
    reasons: run.deepEval
      ? scored.reasons
      : run.outcome === 'unconfirmed'
        ? ['Đồng bộ từ lịch sử', ...scored.reasons]
        : scored.reasons
  }
}

/**
 * Creates the Agent Evaluator worker with injectable git/clock/DeepEval deps for deterministic testing.
 * Formula: Observe prompt/tool hooks + status events, run Tier-1 gates, Tier-2 trajectory & efficiency, and Tier-3 Cross-Family DeepEval with calibration loop.
 * Warning: Hooks always pass through immediately via next() so agent execution is never blocked.
 */
export function createWorker(deps: WorkerDeps = {}) {
  const fallbackReadStats = deps.readDiffStats ?? readGitDiffStats
  const getBaseline: (workspacePath: string) => Promise<GitBaseline> =
    deps.captureBaseline ??
    (deps.readDiffStats
      ? async (wsPath) => ({
          sha: null,
          dirtyFiles: [],
          diffStats: await fallbackReadStats(wsPath)
        })
      : captureGitBaseline)
  const getAfterSnapshot: (
    workspacePath: string,
    baseline: GitBaseline
  ) => Promise<GitAfterSnapshot> =
    deps.captureAfterSnapshot ??
    (deps.readDiffStats
      ? async (wsPath, baseline) => {
          const afterStats = await fallbackReadStats(wsPath)
          const delta = computeDiffDeltaFromStats(baseline.diffStats, afterStats)
          return {
            afterSha: null,
            diffFiles: delta.files,
            diffInsertions: delta.insertions,
            diffDeletions: delta.deletions,
            changedFiles: [],
            patchExcerpt: ''
          }
        }
      : captureGitAfterSnapshot)

  const hasCustomTelemetryDeps = Boolean(
    deps.readSessionSkills ||
      deps.readSessionTokens ||
      deps.readSessionVerification ||
      deps.readSessionTelemetry
  )
  const getSessionSkills = deps.readSessionSkills ?? readSkillsFromLocalSessionTranscript
  const getSessionRealTitle = deps.readSessionRealTitle ?? readCodexRealTitle
  const getSessionTrajectory = deps.readSessionTrajectory ?? readTranscriptTrajectoryForEval
  const probeCliJudges = deps.detectCliJudges ?? detectCliJudges
  const execCliJudge = deps.runCliJudge ?? executeCliJudgeForRun
  const useCliProbeCache = !deps.detectCliJudges
  const now = deps.now ?? (() => Date.now())

  type ResolvedSessionTelemetry = LocalTranscriptTelemetry & { hasTranscript: boolean }

  const readTelemetryUncached = (sessionId: string): ResolvedSessionTelemetry => {
    if (deps.readSessionTelemetry) {
      const tel = deps.readSessionTelemetry(sessionId)
      if (!tel) {
        return {
          skills: [],
          totalTokens: 0,
          buildSignal: 'unknown',
          testSignal: 'unknown',
          commandLogs: '',
          hasTranscript: false
        }
      }
      return { ...tel, skills: tel.skills.filter(isValidSkillName), hasTranscript: true }
    }
    if (!hasCustomTelemetryDeps) {
      const tel = readLocalTranscriptTelemetry(sessionId)
      if (!tel) {
        return {
          skills: [],
          totalTokens: 0,
          buildSignal: 'unknown',
          testSignal: 'unknown',
          commandLogs: '',
          hasTranscript: false
        }
      }
      return { ...tel, skills: tel.skills.filter(isValidSkillName), hasTranscript: true }
    }
    const skills = (deps.readSessionSkills ? deps.readSessionSkills(sessionId) : getSessionSkills(sessionId)).filter(
      isValidSkillName
    )
    const totalTokens = deps.readSessionTokens ? deps.readSessionTokens(sessionId) : 0
    const verification = deps.readSessionVerification
      ? deps.readSessionVerification(sessionId)
      : { buildSignal: 'unknown' as BuildSignal, testSignal: 'unknown' as TestSignal, commandLogs: '' }
    return {
      skills,
      totalTokens,
      buildSignal: verification.buildSignal,
      testSignal: verification.testSignal,
      commandLogs: verification.commandLogs ?? '',
      hasTranscript: false
    }
  }

  return function activate(orca: OrcaWorkerApi): void {
    let lastNotice: string | null = null
    let lastSyncedAt: number | null = null
    let cachedCliProbe: { probe: CliJudgeEnvProbe; at: number } | null = null
    let batchLockHeld = false
    let singleDeepEvalRunning = false
    let batchState: BatchDeepEvalState = createIdleBatchState()
    const tracesByTerminalId = new Map<string, ActiveTrace>()
    const tracesByPaneKey = new Map<string, ActiveTrace>()
    const lastSessionByTerminalId = new Map<string, string>()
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
      const batch = snapshot.batchDeepEval
      const text = batch?.running
        ? `Eval: AI Judge ${Math.min(batch.processed + 1, batch.total)}/${batch.total}...`
        : snapshot.totalRuns === 0
          ? 'Eval: Chưa có dữ liệu'
          : snapshot.leadingAgent
            ? `Eval: ${snapshot.leadingAgent} (${snapshot.totalRuns} lượt)`
            : `Eval: ${snapshot.totalRuns} lượt`
      const tooltip = batch?.running
        ? batch.message ?? `Đang chấm AI Judge hàng loạt (${batch.processed}/${batch.total})`
        : snapshot.leadingAgent
          ? `Agent Evaluator — Dẫn đầu: ${snapshot.leadingAgent} · 1-pass: ${snapshot.firstPassRate ?? 0}%`
          : 'Agent Evaluator — Tự động chấm sao Agent & Skill'
      try {
        await orca.host.call('statusBar.update', {
          id: 'eval-status',
          text,
          tone: batch?.running || snapshot.totalRuns > 0 ? 'accent' : 'neutral',
          tooltip
        })
      } catch {
        // Status bar is desktop-only.
      }
    }

    const readJudgeConfig = async (): Promise<{ judgeMode: JudgeSelectionMode }> => {
      const raw = await orca.storage.get(STORAGE_DEEPEVAL_CFG_KEY)
      const rec =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          ? (raw as { judgeMode?: unknown })
          : {}
      return { judgeMode: normalizeJudgeMode(rec.judgeMode) }
    }

    const getCliProbe = async (forceRefresh = false): Promise<CliJudgeEnvProbe> => {
      const ts = now()
      if (
        useCliProbeCache &&
        !forceRefresh &&
        cachedCliProbe &&
        ts - cachedCliProbe.at < CLI_PROBE_CACHE_TTL_MS
      ) {
        return cachedCliProbe.probe
      }
      const probe = await probeCliJudges()
      cachedCliProbe = { probe, at: ts }
      return probe
    }

    const getDeepEvalStatus = async (forceRefresh = false): Promise<DeepEvalConfigStatus> => {
      const [probe, cfg] = await Promise.all([getCliProbe(forceRefresh), readJudgeConfig()])
      return {
        judgeMode: cfg.judgeMode,
        availableClis: probe.availableClis,
        cliStatuses: probe.cliStatuses,
        ready: probe.availableClis.length > 0,
        singleCliFallback: probe.availableClis.length === 1
      }
    }

    const buildAndSyncUi = async (options?: { forceRefreshCli?: boolean }): Promise<EvalSnapshot> => {
      const [runs, rawSyncTs, deepEvalStatus, calibrationCases] = await Promise.all([
        readStoredRuns(orca),
        orca.storage.get(STORAGE_SYNC_TS_KEY),
        getDeepEvalStatus(options?.forceRefreshCli ?? false),
        readStoredCalibrationCases(orca)
      ])
      if (typeof rawSyncTs === 'number') {
        lastSyncedAt = rawSyncTs
      }
      const alignment = computeJudgeAlignmentMetrics(runs, calibrationCases.length)
      const rawSnapshot: EvalSnapshot = {
        ...buildEvalSnapshot(runs, { lastSyncedAt, lastNotice }),
        deepEvalStatus,
        batchDeepEval: { ...batchState, errors: [...batchState.errors] },
        alignment
      }
      const snapshot = sanitizeSnapshotForIpc(rawSnapshot)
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
      const telemetryCache = new Map<string, ResolvedSessionTelemetry>()
      const getCachedTelemetry = (sessionId: string): ResolvedSessionTelemetry => {
        const hit = telemetryCache.get(sessionId)
        if (hit) return hit
        const fresh = readTelemetryUncached(sessionId)
        telemetryCache.set(sessionId, fresh)
        return fresh
      }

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
            const tel = getCachedTelemetry(sess.sessionId)

            if (existingIdx !== undefined) {
              const prev = updatedRuns[existingIdx]
              const prevNeedsRealTitle =
                prev.title === 'Agent Task' ||
                isCarryOverPlaceholder(prev.title) ||
                prev.title === 'Phiên nối tiếp (Carry-over)'
              const nextTitle = prevNeedsRealTitle ? cleanTitle : prev.title
              const nextTokens =
                prev.totalTokens > 0
                  ? prev.totalTokens
                  : sess.totalTokens > 0
                    ? sess.totalTokens
                    : tel.totalTokens
              const nextBuildSignal =
                prev.buildSignal && prev.buildSignal !== 'unknown'
                  ? prev.buildSignal
                  : tel.buildSignal
              const nextTestSignal =
                prev.testSignal !== 'unknown' ? prev.testSignal : tel.testSignal
              const nextFirstPass =
                nextTestSignal === 'fail' || nextBuildSignal === 'fail' ? false : prev.firstPass
              const nextCommandLogs = prev.commandLogs || tel.commandLogs || undefined
              const nextSkills = tel.hasTranscript
                ? Array.from(
                    new Set([
                      ...tel.skills,
                      ...extractSkillsFromText(nextTitle),
                      ...(prev.fullPrompt ? extractSkillsFromText(prev.fullPrompt) : [])
                    ])
                  ).filter(isValidSkillName)
                : Array.from(
                    new Set([
                      ...prev.skillsUsed.filter(isValidSkillName),
                      ...tel.skills,
                      ...extractSkillsFromText(nextTitle)
                    ])
                  ).filter(isValidSkillName)

              const needsPatch =
                (prev.agent === 'unknown' && normAgent !== 'unknown') ||
                (prevNeedsRealTitle && nextTitle !== prev.title) ||
                nextTokens !== prev.totalTokens ||
                nextBuildSignal !== (prev.buildSignal ?? 'unknown') ||
                nextTestSignal !== prev.testSignal ||
                nextFirstPass !== prev.firstPass ||
                Boolean(!prev.commandLogs && nextCommandLogs) ||
                JSON.stringify(nextSkills) !== JSON.stringify(prev.skillsUsed)
              if (needsPatch) {
                updatedRuns[existingIdx] = {
                  ...prev,
                  agent: prev.agent === 'unknown' ? normAgent : prev.agent,
                  title: nextTitle,
                  taskType: prevNeedsRealTitle ? classifyTaskType(nextTitle) : prev.taskType,
                  taskMode: prevNeedsRealTitle
                    ? classifyTaskMode(nextTitle, { diffFiles: prev.diffFiles })
                    : prev.taskMode,
                  skillsUsed: nextSkills,
                  totalTokens: nextTokens,
                  buildSignal: nextBuildSignal,
                  testSignal: nextTestSignal,
                  firstPass: nextFirstPass,
                  ...(nextCommandLogs ? { commandLogs: nextCommandLogs } : {})
                }
                enrichedCount += 1
              }
              continue
            }

            const rawDuration =
              sess.createdAt !== null && sess.updatedAt >= sess.createdAt
                ? sess.updatedAt - sess.createdAt
                : 0
            const durationMs = rawDuration <= MAX_HISTORY_DURATION_MS ? rawDuration : 0
            const taskType = classifyTaskType(cleanTitle)
            const skillsUsed = Array.from(
              new Set([...extractSkillsFromText(cleanTitle), ...tel.skills])
            ).filter(isValidSkillName)
            const taskMode = classifyTaskMode(cleanTitle, { skillsUsed })
            const totalTokens = sess.totalTokens > 0 ? sess.totalTokens : tel.totalTokens
            const buildSignal = tel.buildSignal
            const testSignal = tel.testSignal
            const firstPass = testSignal !== 'fail' && buildSignal !== 'fail'
            const offlineTrajectory = getSessionTrajectory(sess.sessionId)
            const { score, confidence, reasons, breakdown, ceilingApplied } = computeAutoScore({
              outcome: 'unconfirmed',
              firstPass,
              reworkCount: 0,
              blockedCount: 0,
              loopCount: offlineTrajectory?.errorLoopCount ?? 0,
              durationMs,
              totalTokens,
              diffFiles: 0,
              diffInsertions: 0,
              diffDeletions: 0,
              testSignal,
              buildSignal,
              taskType,
              taskMode,
              trajectory: offlineTrajectory ?? undefined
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
              taskMode,
              skillsUsed,
              outcome: 'unconfirmed',
              firstPass,
              reworkCount: 0,
              blockedCount: 0,
              toolCallCount: offlineTrajectory?.totalToolCalls ?? 0,
              loopCount: offlineTrajectory?.errorLoopCount ?? 0,
              ...(offlineTrajectory ? { trajectory: offlineTrajectory } : {}),
              durationMs,
              totalTokens,
              diffFiles: 0,
              diffInsertions: 0,
              diffDeletions: 0,
              testSignal,
              buildSignal,
              ...(tel.commandLogs ? { commandLogs: tel.commandLogs } : {}),
              ceilingApplied,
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

      // First pass: enrich stored runs with transcript telemetry so workspace token medians include newly recovered tokens.
      const patchedFlags = new Array<boolean>(updatedRuns.length).fill(false)
      for (let i = 0; i < updatedRuns.length; i += 1) {
        const cur = updatedRuns[i]
        let changed = false
        let nextAgent = cur.agent
        let nextSkills = cur.skillsUsed.filter(isValidSkillName)
        let nextDuration = cur.durationMs
        let nextTokens = cur.totalTokens
        let nextBuildSignal: BuildSignal = cur.buildSignal ?? 'unknown'
        let nextTestSignal: TestSignal = cur.testSignal
        let nextFirstPass = cur.firstPass
        let nextCommandLogs = cur.commandLogs

        if (JSON.stringify(nextSkills) !== JSON.stringify(cur.skillsUsed)) {
          changed = true
        }
        if (cur.agent === 'unknown' && cur.terminalId === null) {
          nextAgent = 'antigravity'
          changed = true
        }
        let nextTitle = cur.title
        let nextTaskType = cur.taskType
        let nextTaskMode =
          cur.taskMode ??
          classifyTaskMode(cur.fullPrompt ?? cur.title, {
            diffFiles: cur.diffFiles,
            skillsUsed: nextSkills
          })
        if (isCarryOverPlaceholder(cur.title)) {
          const real = cur.sessionId ? getSessionRealTitle(cur.sessionId) : null
          nextTitle = real ?? 'Phiên nối tiếp (Carry-over)'
          nextTaskType = classifyTaskType(nextTitle)
          nextTaskMode = classifyTaskMode(nextTitle, {
            diffFiles: cur.diffFiles,
            skillsUsed: nextSkills
          })
          changed = true
        }
        if (cur.outcome === 'unconfirmed' && cur.durationMs > MAX_HISTORY_DURATION_MS) {
          nextDuration = 0
          changed = true
        }
        if (cur.sessionId) {
          const tel = getCachedTelemetry(cur.sessionId)
          const titleSkills = extractSkillsFromText(nextTitle)
          const promptSkills = cur.fullPrompt ? extractSkillsFromText(cur.fullPrompt) : []
          const mergedSkills = tel.hasTranscript
            ? Array.from(new Set([...tel.skills, ...titleSkills, ...promptSkills])).filter(
                isValidSkillName
              )
            : Array.from(new Set([...nextSkills, ...tel.skills, ...titleSkills])).filter(
                isValidSkillName
              )
          if (JSON.stringify(mergedSkills) !== JSON.stringify(cur.skillsUsed)) {
            nextSkills = mergedSkills
            changed = true
          }
          if (nextTokens === 0 && tel.totalTokens > 0) {
            nextTokens = tel.totalTokens
            changed = true
          }
          if (nextBuildSignal === 'unknown' && tel.buildSignal !== 'unknown') {
            nextBuildSignal = tel.buildSignal
            changed = true
          }
          if (nextTestSignal === 'unknown' && tel.testSignal !== 'unknown') {
            nextTestSignal = tel.testSignal
            changed = true
          }
          if ((nextTestSignal === 'fail' || nextBuildSignal === 'fail') && nextFirstPass) {
            nextFirstPass = false
            changed = true
          }
          if (!nextCommandLogs && tel.commandLogs) {
            nextCommandLogs = tel.commandLogs
            changed = true
          }
        }

        const nextTrajectory =
          cur.trajectory ??
          (cur.sessionId ? getSessionTrajectory(cur.sessionId) ?? undefined : undefined)
        if (!cur.trajectory && Boolean(nextTrajectory)) {
          changed = true
        }

        updatedRuns[i] = {
          ...cur,
          agent: nextAgent,
          title: nextTitle,
          taskType: nextTaskType,
          taskMode: nextTaskMode,
          skillsUsed: nextSkills,
          durationMs: nextDuration,
          totalTokens: nextTokens,
          buildSignal: nextBuildSignal,
          testSignal: nextTestSignal,
          firstPass: nextFirstPass,
          ...(nextCommandLogs ? { commandLogs: nextCommandLogs } : {}),
          ...(nextTrajectory
            ? {
                trajectory: nextTrajectory,
                toolCallCount: Math.max(cur.toolCallCount, nextTrajectory.totalToolCalls),
                loopCount: Math.max(cur.loopCount, nextTrajectory.errorLoopCount)
              }
            : {})
        }
        patchedFlags[i] = changed
      }

      const tokenMedians = computeWorkspaceTokenMedians(updatedRuns)
      const alignment = computeJudgeAlignmentMetrics(updatedRuns, 0)

      // Second pass: re-calibrate stored runs & enforce current Tier-1/2/3 rules.
      for (let i = 0; i < updatedRuns.length; i += 1) {
        const cur = updatedRuns[i]
        const rescored = rescoreRun(cur, { tokenMedians, offsetsByTask: alignment.offsetsByTask })
        if (
          patchedFlags[i] ||
          cur.autoScore !== rescored.autoScore ||
          cur.finalScore !== rescored.finalScore ||
          cur.confidence !== rescored.confidence ||
          cur.taskMode !== rescored.taskMode
        ) {
          updatedRuns[i] = rescored
          enrichedCount += 1
        }
      }

      lastSyncedAt = now()
      await orca.storage.set(STORAGE_SYNC_TS_KEY, lastSyncedAt)
      const needsRetentionCompaction = updatedRuns.length > MAX_STORED_RUNS
      if (importedCount > 0 || enrichedCount > 0 || needsRetentionCompaction) {
        await saveStoredRuns(orca, updatedRuns)
        await syncCalibrationStore(orca, updatedRuns)
        lastNotice =
          importedCount > 0 || enrichedCount > 0
            ? `Đã đồng bộ ${importedCount} phiên mới và cập nhật ${enrichedCount} phiên.`
            : `Đã gọn hóa bộ nhớ xuống tối đa ${MAX_STORED_RUNS} phiên gần nhất.`
      } else {
        lastNotice = 'Không có phiên chạy mới nào cần đồng bộ.'
      }
      return buildAndSyncUi({ forceRefreshCli: true })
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
          if (!existing.fullPrompt) {
            existing.fullPrompt = params.prompt.trim().slice(0, 3500)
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

      const baseline: GitBaseline = wsPath
        ? await getBaseline(wsPath)
        : { sha: null, dirtyFiles: [], diffStats: { files: 0, insertions: 0, deletions: 0 } }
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
        fullPrompt: rawText.trim().slice(0, 3500),
        taskType: classifyTaskType(rawText),
        taskMode: classifyTaskMode(rawText),
        hasWriteTool: false,
        skillsUsed: new Set(extractSkillsFromText(rawText)),
        startedAt: now(),
        blockedCount: 0,
        toolCallCount: 0,
        loopCount: 0,
        lastToolSignature: null,
        consecutiveSameTool: 0,
        toolLogEntries: [],
        toolEvents: [],
        baseline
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
      if (trace.terminalId) {
        tracesByTerminalId.delete(trace.terminalId)
        if (trace.sessionId) {
          lastSessionByTerminalId.set(trace.terminalId, trace.sessionId)
        }
      }
      if (trace.paneKey) tracesByPaneKey.delete(trace.paneKey)

      const wsPath = trace.workspaceId ? workspaceMetaById.get(trace.workspaceId)?.path ?? '' : ''
      const afterSnapshot: GitAfterSnapshot = wsPath
        ? await getAfterSnapshot(wsPath, trace.baseline)
        : {
            afterSha: null,
            diffFiles: 0,
            diffInsertions: 0,
            diffDeletions: 0,
            changedFiles: [],
            patchExcerpt: ''
          }

      const diffFiles = afterSnapshot.diffFiles
      const diffInsertions = afterSnapshot.diffInsertions
      const diffDeletions = afterSnapshot.diffDeletions

      let buildSignal: BuildSignal = 'unknown'
      let testSignal: EvaluatedRun['testSignal'] = 'unknown'
      let terminalLogExcerpt = ''

      if (trace.terminalId && orca.host.has('terminal.read')) {
        try {
          const termOut = await orca.host.call('terminal.read', {
            terminalId: trace.terminalId,
            maxLines: 120
          })
          const detected = detectVerificationSignals(termOut.lines)
          buildSignal = detected.buildSignal
          testSignal = detected.testSignal
          terminalLogExcerpt = extractCommandLogsFromLines(termOut.lines, 3000)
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

      const sessionTelemetry = trace.sessionId ? readTelemetryUncached(trace.sessionId) : null
      if (sessionTelemetry) {
        if (totalTokens === 0 && sessionTelemetry.totalTokens > 0) {
          totalTokens = sessionTelemetry.totalTokens
        }
        if (buildSignal === 'unknown' && sessionTelemetry.buildSignal !== 'unknown') {
          buildSignal = sessionTelemetry.buildSignal
        }
        if (testSignal === 'unknown' && sessionTelemetry.testSignal !== 'unknown') {
          testSignal = sessionTelemetry.testSignal
        }
        if (!terminalLogExcerpt && sessionTelemetry.commandLogs) {
          terminalLogExcerpt = sessionTelemetry.commandLogs
        }
        if (trace.skillsUsed.size === 0) {
          for (const sk of sessionTelemetry.skills) {
            trace.skillsUsed.add(sk)
          }
        }
      }

      const trajectory: TrajectorySummary | null =
        trace.toolEvents.length > 0
          ? analyzeTrajectory(trace.toolEvents)
          : getSessionTrajectory(trace.sessionId)

      const taskMode = classifyTaskMode(trace.fullPrompt || trace.title, {
        diffFiles,
        hasWriteTool: trace.hasWriteTool,
        skillsUsed: Array.from(trace.skillsUsed)
      })
      const antiTamperFlags = detectAntiTamperSignals(
        afterSnapshot.patchExcerpt,
        afterSnapshot.changedFiles,
        trace.taskType
      )

      const existing = await readStoredRuns(orca)
      const tokenMedians = computeWorkspaceTokenMedians(existing)
      const alignment = computeJudgeAlignmentMetrics(existing, 0)
      const tokenBaseline = resolveTokenBaseline(trace.taskType, taskMode, tokenMedians)
      const calibrationOffset = alignment.offsetsByTask?.[trace.taskType] ?? 0

      const durationMs = Math.max(0, finishedAt - trace.startedAt)
      const initialFirstPass =
        (outcome === 'success' || outcome === 'unconfirmed' || outcome === 'unknown') &&
        testSignal !== 'fail' &&
        buildSignal !== 'fail'
      const effectiveLoopCount = Math.max(trace.loopCount, trajectory?.errorLoopCount ?? 0)

      const { score, confidence, reasons, breakdown, ceilingApplied } = computeAutoScore({
        outcome,
        firstPass: initialFirstPass,
        reworkCount: 0,
        blockedCount: trace.blockedCount,
        loopCount: effectiveLoopCount,
        durationMs,
        totalTokens,
        diffFiles,
        diffInsertions,
        diffDeletions,
        testSignal,
        buildSignal,
        taskType: trace.taskType,
        taskMode,
        antiTamperFlags,
        trajectory: trajectory ?? undefined,
        tokenBaseline,
        calibrationOffset
      })

      const mergedCommandLogs = [
        trace.toolLogEntries.slice(-15).join('\n'),
        terminalLogExcerpt
      ]
        .filter(Boolean)
        .join('\n')
        .slice(-3500)

      const run: EvaluatedRun = {
        id: trace.traceId,
        sessionId: trace.sessionId,
        terminalId: trace.terminalId,
        agent: trace.agent,
        workspaceId: trace.workspaceId,
        workspaceName: trace.workspaceName,
        title: trace.title,
        taskType: trace.taskType,
        taskMode,
        skillsUsed: Array.from(trace.skillsUsed).filter(isValidSkillName),
        outcome,
        firstPass: initialFirstPass,
        reworkCount: 0,
        blockedCount: trace.blockedCount,
        toolCallCount: Math.max(trace.toolCallCount, trajectory?.totalToolCalls ?? 0),
        loopCount: effectiveLoopCount,
        ...(trajectory ? { trajectory } : {}),
        durationMs,
        totalTokens,
        diffFiles,
        diffInsertions,
        diffDeletions,
        testSignal,
        buildSignal,
        ...(antiTamperFlags.length > 0 ? { antiTamperFlags } : {}),
        ceilingApplied,
        ...(trace.fullPrompt ? { fullPrompt: trace.fullPrompt } : {}),
        ...(mergedCommandLogs ? { commandLogs: mergedCommandLogs } : {}),
        ...(afterSnapshot.patchExcerpt ? { diffPatchExcerpt: afterSnapshot.patchExcerpt } : {}),
        ...(afterSnapshot.changedFiles.length > 0
          ? { changedFiles: afterSnapshot.changedFiles.map((f) => f.path).slice(0, 40) }
          : {}),
        baselineSha: trace.baseline.sha,
        afterSha: afterSnapshot.afterSha,
        autoScore: score,
        finalScore: score,
        confidence,
        userVote: null,
        breakdown,
        reasons,
        startedAt: trace.startedAt,
        finishedAt
      }

      const filtered = run.sessionId
        ? existing.filter((r) => r.sessionId !== run.sessionId)
        : existing
      const nextRuns = [run, ...filtered]
      await saveStoredRuns(orca, nextRuns)
      lastNotice = `Đã chấm ${run.agent} (${run.finalScore}★) cho task "${run.title}".`
      await buildAndSyncUi()
    }

    // Never block user/agent prompts; observe prompt metadata & improved rework matching passively.
    orca.hooks.on('agent.prompt.before', async (event, next) => {
      const promptTs = now()
      const existingRuns = await readStoredRuns(orca)
      if (isLikelyReworkPrompt(event.prompt)) {
        const knownSessionId = lastSessionByTerminalId.get(event.terminalId) ?? null
        const normEventAgent = normalizeAgentName(event.agent)
        const recentIdx = existingRuns.findIndex((r) => {
          const withinWindow =
            promptTs - r.finishedAt <= REWORK_WINDOW_MS && promptTs >= r.finishedAt
          if (!withinWindow) return false
          if (knownSessionId && r.sessionId === knownSessionId) return true
          if (r.terminalId && r.terminalId === event.terminalId) return true
          // Match sessions without terminalId (e.g. Antigravity) by same agent within rework window.
          if (!r.terminalId && normEventAgent !== 'unknown' && r.agent === normEventAgent) {
            return true
          }
          return false
        })

        if (recentIdx >= 0) {
          const prev = existingRuns[recentIdx]
          const nextRework = prev.reworkCount + 1
          const tokenMedians = computeWorkspaceTokenMedians(existingRuns)
          const alignment = computeJudgeAlignmentMetrics(existingRuns, 0)
          existingRuns[recentIdx] = rescoreRun(
            {
              ...prev,
              firstPass: false,
              reworkCount: nextRework
            },
            { tokenMedians, offsetsByTask: alignment.offsetsByTask }
          )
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

    // Observe tool calls & outputs for real-time Trajectory Analysis, skills, and write detection.
    orca.hooks.on('agent.tool.after', (event) => {
      const trace = event.terminalId ? tracesByTerminalId.get(event.terminalId) : undefined
      if (!trace) return
      trace.toolCallCount += 1

      if (isWriteToolName(event.tool)) {
        trace.hasWriteTool = true
        trace.taskMode = 'code'
      }

      const inputStr = JSON.stringify(event.input ?? {})
      if (!isWriteToolName(event.tool)) {
        for (const skill of extractSkillsFromText(inputStr)) {
          trace.skillsUsed.add(skill)
        }
      }

      if (trace.toolLogEntries.length < 30) {
        trace.toolLogEntries.push(`[TOOL ${event.tool}]: ${inputStr.slice(0, 180)}`)
      }

      if (trace.toolEvents.length < MAX_TRACE_TOOL_EVENTS) {
        trace.toolEvents.push(
          classifyToolEvent({
            tool: event.tool,
            input: event.input,
            output: event.output,
            ts: now()
          })
        )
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

    orca.panels.handle(
      'eval.voteRun',
      async ({
        runId,
        vote,
        tags,
        note
      }: {
        runId: string
        vote: UserVote
        tags?: FeedbackReasonTag[]
        note?: string
      }) => {
        const runs = await readStoredRuns(orca)
        const tokenMedians = computeWorkspaceTokenMedians(runs)
        const votedAt = now()
        const cleanTags = normalizeFeedbackTags(tags)
        const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 200) : ''

        const draftUpdated = runs.map((r) => {
          if (r.id !== runId) return r
          const { userFeedback: _prevFb, ...rest } = r
          const nextFeedback: UserFeedback | null = vote
            ? {
                vote,
                ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
                ...(cleanNote ? { note: cleanNote } : {}),
                votedAt
              }
            : null
          return {
            ...rest,
            userVote: vote,
            ...(nextFeedback ? { userFeedback: nextFeedback } : {})
          }
        })

        const alignment = computeJudgeAlignmentMetrics(draftUpdated, 0)
        const updated = draftUpdated.map((r) =>
          r.id === runId
            ? rescoreRun(r, { tokenMedians, offsetsByTask: alignment.offsetsByTask })
            : r
        )

        await saveStoredRuns(orca, updated)
        await syncCalibrationStore(orca, updated)
        lastNotice = vote
          ? cleanTags.length > 0
            ? `Đã lưu đánh giá kèm ${cleanTags.length} lý do hiệu chuẩn Judge.`
            : 'Đã cập nhật đánh giá thủ công.'
          : 'Đã bỏ đánh giá thủ công.'
        return buildAndSyncUi()
      }
    )

    orca.panels.handle(
      'eval.saveDeepEvalConfig',
      async ({ judgeMode }: { judgeMode: JudgeSelectionMode }) => {
        const cleanMode = normalizeJudgeMode(judgeMode)
        await orca.storage.set(STORAGE_DEEPEVAL_CFG_KEY, {
          judgeMode: cleanMode
        })
        lastNotice = `Đã lưu chế độ AI Judge: ${JUDGE_MODE_LABELS[cleanMode]}.`
        return buildAndSyncUi({ forceRefreshCli: true })
      }
    )

    orca.panels.handle('eval.refreshCliJudges', async () => {
      const status = await getDeepEvalStatus(true)
      lastNotice =
        status.availableClis.length > 0
          ? `Đã quét CLI Judge: có sẵn ${status.availableClis.join(', ')}${status.singleCliFallback ? ' (chỉ có 1 CLI — sẽ tự fallback cùng họ khi cần)' : ''}.`
          : 'Không tìm thấy CLI Judge nào (agy, claude, codex) trên máy.'
      return buildAndSyncUi()
    })

    const evaluateSingleRunWithCliJudge = async (
      target: EvaluatedRun,
      status: DeepEvalConfigStatus,
      runsSnapshot: readonly EvaluatedRun[],
      storedCases: readonly CalibrationCase[]
    ) => {
      const plan = buildCliJudgeExecutionPlan(target.agent, status.availableClis, status.judgeMode)
      if (!plan.ok) {
        throw new Error(plan.message)
      }

      const calibrationExamples = selectCalibrationExamplesForRun(
        storedCases.length > 0
          ? storedCases
          : extractCalibrationCases(runsSnapshot, MAX_CALIBRATION_CASES),
        {
          runId: target.id,
          taskType: target.taskType,
          taskMode: target.taskMode ?? 'code'
        },
        3
      )

      let rawDeepEval: DeepEvalResult | null = null
      let chosenRouting = plan.candidates[0]
      const failures: string[] = []

      for (const candidate of plan.candidates) {
        try {
          rawDeepEval = await execCliJudge({
            run: target,
            cli: candidate.cli,
            crossFamily: candidate.crossFamily,
            singleCliFallback: candidate.singleCliFallback,
            biasWarning: candidate.biasWarning,
            calibrationExamples,
            now: now()
          })
          chosenRouting = candidate
          break
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          failures.push(`${candidate.cli}: ${msg}`)
        }
      }

      if (!rawDeepEval) {
        throw new Error(
          failures.length === 1
            ? failures[0]
            : `Không thể chấm AI Judge qua các CLI khả dụng (${failures.join(' | ')})`
        )
      }

      const deepEval: DeepEvalResult = {
        ...rawDeepEval,
        judgeCli: rawDeepEval.judgeCli ?? chosenRouting.cli,
        judgeProvider: rawDeepEval.judgeProvider ?? chosenRouting.cli,
        judgeModel: rawDeepEval.judgeModel ?? `${chosenRouting.cli} CLI`,
        crossFamily: rawDeepEval.crossFamily ?? chosenRouting.crossFamily,
        singleCliFallback: rawDeepEval.singleCliFallback ?? chosenRouting.singleCliFallback,
        biasWarning:
          rawDeepEval.biasWarning !== undefined
            ? rawDeepEval.biasWarning
            : chosenRouting.biasWarning
      }

      return { deepEval, routing: chosenRouting, calibrationCount: calibrationExamples.length }
    }

    const persistDeepEvalResult = async (
      runId: string,
      deepEval: DeepEvalResult
    ): Promise<EvaluatedRun | null> => {
      // Re-read storage so concurrent votes, overrides, or deletions are preserved.
      const latestRuns = await readStoredRuns(orca)
      const latestTarget = latestRuns.find((r) => r.id === runId)
      if (!latestTarget) return null

      const storedCases = await readStoredCalibrationCases(orca)
      const enrichedTrajectory =
        latestTarget.trajectory ??
        (latestTarget.sessionId
          ? getSessionTrajectory(latestTarget.sessionId) ?? undefined
          : undefined)
      const tokenMedians = computeWorkspaceTokenMedians(latestRuns)
      const alignment = computeJudgeAlignmentMetrics(latestRuns, storedCases.length)

      const rescoredTarget = rescoreRun(
        {
          ...latestTarget,
          deepEval,
          ...(enrichedTrajectory
            ? {
                trajectory: enrichedTrajectory,
                toolCallCount: Math.max(latestTarget.toolCallCount, enrichedTrajectory.totalToolCalls),
                loopCount: Math.max(latestTarget.loopCount, enrichedTrajectory.errorLoopCount)
              }
            : {})
        },
        { tokenMedians, offsetsByTask: alignment.offsetsByTask }
      )

      const updated = latestRuns.map((r) => (r.id === runId ? rescoredTarget : r))
      await saveStoredRuns(orca, updated)
      await syncCalibrationStore(orca, updated)
      return rescoredTarget
    }

    const runBatchItem = async (
      queuedRun: EvaluatedRun,
      status: DeepEvalConfigStatus
    ): Promise<
      | { outcome: 'succeeded' }
      | { outcome: 'skipped' }
      | { outcome: 'failed'; error: BatchDeepEvalItemError }
    > => {
      const latestRuns = await readStoredRuns(orca)
      const currentRun = latestRuns.find((r) => r.id === queuedRun.id)
      if (!currentRun || currentRun.deepEval) {
        return { outcome: 'skipped' }
      }

      try {
        const storedCases = await readStoredCalibrationCases(orca)
        const evaluated = await evaluateSingleRunWithCliJudge(
          currentRun,
          status,
          latestRuns,
          storedCases
        )
        const saved = await persistDeepEvalResult(currentRun.id, evaluated.deepEval)
        return saved ? { outcome: 'succeeded' } : { outcome: 'skipped' }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          outcome: 'failed',
          error: {
            runId: currentRun.id,
            title: currentRun.title,
            message: msg.slice(0, 220)
          }
        }
      }
    }

    const executeBatchLoop = async (
      queue: readonly EvaluatedRun[],
      status: DeepEvalConfigStatus,
      initialSkipped: number
    ): Promise<void> => {
      let succeeded = 0
      let failed = 0
      let skipped = initialSkipped
      let processed = 0
      const errors: BatchDeepEvalItemError[] = []

      try {
        for (let idx = 0; idx < queue.length; idx += 1) {
          if (batchState.cancelRequested) break

          const itemResult = await runBatchItem(queue[idx], status)
          processed = idx + 1
          if (itemResult.outcome === 'succeeded') succeeded += 1
          else if (itemResult.outcome === 'skipped') skipped += 1
          else {
            failed += 1
            errors.push(itemResult.error)
          }

          const hasMore = idx + 1 < queue.length
          if (!hasMore || batchState.cancelRequested) {
            batchState = {
              ...batchState,
              processed,
              succeeded,
              failed,
              skipped,
              errors: [...errors]
            }
            continue
          }

          const nextRun = queue[idx + 1]
          const progressMsg = `Đang chấm AI Judge ${processed + 1}/${queue.length}: "${nextRun.title}" (xong ${succeeded}, lỗi ${failed})...`
          batchState = {
            ...batchState,
            processed,
            succeeded,
            failed,
            skipped,
            currentRunId: nextRun.id,
            currentTitle: nextRun.title,
            message: progressMsg,
            errors: [...errors]
          }
          lastNotice = progressMsg
          await buildAndSyncUi()
        }

        const cancelled = batchState.cancelRequested
        const remaining = Math.max(0, queue.length - processed)
        const summary = cancelled
          ? `Đã dừng chấm AI Judge hàng loạt: đã chấm ${succeeded}/${queue.length}, bỏ qua ${skipped}, lỗi ${failed}${remaining > 0 ? `, chưa chấm ${remaining}` : ''}.`
          : `Hoàn tất chấm AI Judge hàng loạt: đã chấm ${succeeded}/${queue.length}, bỏ qua ${skipped}, lỗi ${failed}.`

        batchState = {
          ...batchState,
          running: false,
          cancelRequested: false,
          status: cancelled ? 'cancelled' : 'completed',
          processed,
          succeeded,
          failed,
          skipped,
          currentRunId: null,
          currentTitle: null,
          message: summary,
          errors: [...errors],
          finishedAt: now()
        }
        lastNotice = summary
        await buildAndSyncUi()
      } catch (unexpectedErr) {
        const msg = unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr)
        const summary = `Chấm AI Judge hàng loạt dừng do lỗi không mong muốn: ${msg.slice(0, 200)} (đã chấm ${succeeded}/${queue.length}, bỏ qua ${skipped}, lỗi ${failed}).`
        batchState = {
          ...batchState,
          running: false,
          cancelRequested: false,
          status: 'completed',
          processed,
          succeeded,
          failed,
          skipped,
          currentRunId: null,
          currentTitle: null,
          message: summary,
          errors: [...errors],
          finishedAt: now()
        }
        lastNotice = summary
        await buildAndSyncUi()
      } finally {
        batchLockHeld = false
      }
    }

    orca.panels.handle('eval.runDeepEval', async ({ runId }: { runId: string }) => {
      if (batchLockHeld) {
        throw new Error('Đang chấm hàng loạt AI Judge. Vui lòng đợi hoàn tất hoặc bấm Dừng.')
      }
      if (singleDeepEvalRunning) {
        throw new Error('Đang chấm AI Judge cho một phiên khác. Vui lòng đợi hoàn tất.')
      }

      singleDeepEvalRunning = true
      try {
        let status = await getDeepEvalStatus()
        if (status.availableClis.length === 0) {
          status = await getDeepEvalStatus(true)
        }

        const runs = await readStoredRuns(orca)
        const target = runs.find((r) => r.id === runId)
        if (!target) {
          throw new Error('Không tìm thấy phiên chạy cần chấm AI Judge.')
        }

        const storedCases = await readStoredCalibrationCases(orca)
        const { deepEval, routing, calibrationCount } = await evaluateSingleRunWithCliJudge(
          target,
          status,
          runs,
          storedCases
        )
        const rescoredTarget = await persistDeepEvalResult(runId, deepEval)
        if (!rescoredTarget) {
          throw new Error('Phiên chạy đã bị xóa trước khi lưu kết quả AI Judge.')
        }

        const biasNote = routing.crossFamily
          ? 'Cross-Family'
          : routing.singleCliFallback
            ? 'Fallback 1 CLI cùng họ'
            : 'cùng họ model'
        const calNote = calibrationCount > 0 ? ` · ${calibrationCount} mẫu hiệu chuẩn` : ''
        lastNotice = `AI Judge [${routing.cli} · ${biasNote}${calNote}] đã chấm "${target.title}": ${rescoredTarget.finalScore.toFixed(1)}★.`
        return buildAndSyncUi()
      } finally {
        singleDeepEvalRunning = false
      }
    })

    orca.panels.handle(
      'eval.runBatchDeepEval',
      async (filter?: BatchDeepEvalFilter) => {
        if (batchLockHeld) {
          throw new Error('Đang chấm hàng loạt AI Judge. Vui lòng đợi hoàn tất hoặc bấm Dừng.')
        }
        if (singleDeepEvalRunning) {
          throw new Error('Đang chấm AI Judge cho một phiên riêng lẻ. Vui lòng đợi hoàn tất.')
        }

        batchLockHeld = true
        let handedOffToLoop = false
        try {
          let status = await getDeepEvalStatus()
          if (status.availableClis.length === 0) {
            status = await getDeepEvalStatus(true)
          }
          if (status.availableClis.length === 0) {
            throw new Error(
              'Không tìm thấy CLI Judge nào (agy, claude, codex). Hãy cài ít nhất 1 CLI trên máy trước khi chấm hàng loạt.'
            )
          }
          if (status.judgeMode !== 'auto' && !status.availableClis.includes(status.judgeMode)) {
            throw new Error(
              `CLI Judge cố định "${status.judgeMode}" hiện chưa có trên máy. Hãy đổi sang Tự động hoặc cài CLI này.`
            )
          }

          const runs = await readStoredRuns(orca)
          const selection = selectRunsForBatchDeepEval(runs, filter)
          const totalSkipped = selection.skippedAlreadyJudged + selection.skippedInvalid
          const modeLabel =
            selection.mode === 'suspect' ? 'ca nghi ngờ' : 'theo bộ lọc'

          if (selection.eligible.length === 0) {
            const msg =
              selection.totalInScope === 0
                ? 'Không có phiên nào khớp bộ lọc để chấm AI Judge.'
                : selection.mode === 'suspect'
                  ? `Không có ca nghi ngờ nào cần chấm AI Judge (đã bỏ qua ${totalSkipped + selection.skippedNotSuspect} phiên).`
                  : `Không còn phiên nào cần chấm AI Judge (đã bỏ qua ${totalSkipped} phiên).`
            batchState = {
              ...createIdleBatchState(),
              status: 'completed',
              skipped: totalSkipped,
              message: msg,
              startedAt: now(),
              finishedAt: now()
            }
            lastNotice = msg
            return buildAndSyncUi()
          }

          const firstRun = selection.eligible[0]
          const startMsg = `Đang chấm AI Judge (${modeLabel}) 1/${selection.eligible.length}: "${firstRun.title}"...`
          batchState = {
            running: true,
            cancelRequested: false,
            status: 'running',
            total: selection.eligible.length,
            processed: 0,
            succeeded: 0,
            failed: 0,
            skipped: totalSkipped,
            currentRunId: firstRun.id,
            currentTitle: firstRun.title,
            message: startMsg,
            errors: [],
            startedAt: now(),
            finishedAt: null
          }
          lastNotice = startMsg
          const initialSnap = await buildAndSyncUi()

          handedOffToLoop = true
          void executeBatchLoop(selection.eligible, status, totalSkipped)
          return initialSnap
        } finally {
          if (!handedOffToLoop) {
            batchLockHeld = false
          }
        }
      }
    )

    orca.panels.handle('eval.cancelBatchDeepEval', async () => {
      if (!batchLockHeld || !batchState.running) {
        lastNotice = 'Hiện không có tiến trình chấm AI Judge hàng loạt nào đang chạy.'
        return buildAndSyncUi()
      }
      const currentStep = Math.min(batchState.processed + 1, batchState.total)
      batchState = {
        ...batchState,
        cancelRequested: true,
        message: `Đang dừng chấm AI Judge sau phiên hiện tại (${currentStep}/${batchState.total})...`
      }
      lastNotice = batchState.message
      return buildAndSyncUi()
    })

    orca.panels.handle(
      'eval.overrideTaskType',
      async ({ runId, taskType }: { runId: string; taskType: TaskType }) => {
        const runs = await readStoredRuns(orca)
        const tokenMedians = computeWorkspaceTokenMedians(runs)
        const alignment = computeJudgeAlignmentMetrics(runs, 0)
        const updated = runs.map((r) => {
          if (r.id !== runId) return r
          const nextAntiTamper =
            r.diffPatchExcerpt || (r.changedFiles && r.changedFiles.length > 0)
              ? detectAntiTamperSignals(
                  r.diffPatchExcerpt ?? '',
                  (r.changedFiles ?? []).map((p) => ({ path: p })),
                  taskType
                )
              : r.antiTamperFlags
          const { antiTamperFlags: _prevFlags, ...rest } = r
          return rescoreRun(
            {
              ...rest,
              taskType,
              ...(nextAntiTamper && nextAntiTamper.length > 0
                ? { antiTamperFlags: nextAntiTamper }
                : {})
            },
            { tokenMedians, offsetsByTask: alignment.offsetsByTask }
          )
        })
        await saveStoredRuns(orca, updated)
        lastNotice = 'Đã cập nhật phân loại task và tính lại điểm.'
        return buildAndSyncUi()
      }
    )

    orca.panels.handle(
      'eval.overrideTaskMode',
      async ({ runId, taskMode }: { runId: string; taskMode: TaskMode }) => {
        const runs = await readStoredRuns(orca)
        const tokenMedians = computeWorkspaceTokenMedians(runs)
        const alignment = computeJudgeAlignmentMetrics(runs, 0)
        const updated = runs.map((r) => {
          if (r.id !== runId) return r
          return rescoreRun(
            { ...r, taskMode },
            { tokenMedians, offsetsByTask: alignment.offsetsByTask }
          )
        })
        await saveStoredRuns(orca, updated)
        lastNotice = `Đã chuyển chế độ phiên sang ${taskMode === 'qa' ? 'Q&A (Chỉ đọc)' : 'Code (Sửa mã)'}.`
        return buildAndSyncUi()
      }
    )

    orca.panels.handle('eval.deleteRun', async ({ runId }: { runId: string }) => {
      const runs = await readStoredRuns(orca)
      const remaining = runs.filter((r) => r.id !== runId)
      await saveStoredRuns(orca, remaining)
      await syncCalibrationStore(orca, remaining)
      lastNotice = 'Đã xóa bản ghi đánh giá.'
      return buildAndSyncUi()
    })

    orca.panels.handle('eval.deleteRuns', async ({ runIds }: { runIds: string[] }) => {
      if (batchLockHeld && batchState.running) {
        throw new Error(
          'Đang chấm hàng loạt AI Judge. Vui lòng đợi hoàn tất hoặc bấm Dừng trước khi dọn phiên.'
        )
      }
      const idSet = new Set(Array.isArray(runIds) ? runIds.filter((id) => typeof id === 'string') : [])
      if (idSet.size === 0) {
        lastNotice = 'Không có phiên nào được chọn để dọn.'
        return buildAndSyncUi()
      }
      const runs = await readStoredRuns(orca)
      const remaining = runs.filter((r) => !idSet.has(r.id))
      const deletedCount = runs.length - remaining.length
      if (deletedCount > 0) {
        await saveStoredRuns(orca, remaining)
        await syncCalibrationStore(orca, remaining)
        lastNotice = `Đã dọn ${deletedCount} phiên đánh giá.`
      } else {
        lastNotice = 'Không tìm thấy phiên cần dọn.'
      }
      return buildAndSyncUi()
    })

    orca.panels.handle('eval.clearAll', async () => {
      if (batchLockHeld && batchState.running) {
        batchState = { ...batchState, cancelRequested: true }
      }
      await saveStoredRuns(orca, [])
      await orca.storage.set(STORAGE_CALIBRATION_KEY, [])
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
