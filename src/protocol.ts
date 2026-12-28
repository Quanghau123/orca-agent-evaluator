export {}

export type TaskType = 'bugfix' | 'feature' | 'refactor' | 'ui' | 'review' | 'ops'

export type TaskMode = 'code' | 'qa'

export type EvalOutcome =
  | 'success'
  | 'failure'
  | 'cancellation'
  | 'interruption'
  | 'unconfirmed'
  | 'unknown'

export type TestSignal = 'pass' | 'fail' | 'unknown'

export type BuildSignal = 'pass' | 'fail' | 'unknown'

export type UserVote = 'up' | 'down' | null

export type ConfidenceLevel = 'verified' | 'partial' | 'unverified'

export type CliJudgeId = 'agy' | 'claude' | 'codex'

export type JudgeSelectionMode = 'auto' | CliJudgeId

export type LegacyDeepEvalProvider = 'openai' | 'gemini' | 'anthropic'

export type DeepEvalProvider = CliJudgeId | LegacyDeepEvalProvider

export type ModelFamily = 'openai' | 'google' | 'anthropic' | 'unknown'

export type AntiTamperCode =
  | 'test_skipped'
  | 'assertions_removed'
  | 'checks_disabled'
  | 'bugfix_test_only'

export type AntiTamperFlag = {
  code: AntiTamperCode
  severity: 'high' | 'medium'
  message: string
  file?: string
}

export type HardCeilingInfo = {
  cap: number
  reason: string
}

export type TrajectorySummary = {
  totalToolCalls: number
  successfulToolCalls: number
  failedToolCalls: number
  toolSuccessRate: number | null
  errorLoopCount: number
  oscillationLoopCount: number
  repeatedErrorCount: number
  editedWithoutReadCount: number
  editedAfterLastVerify: boolean
}

export type FeedbackReasonTag =
  | 'wrong_requirement'
  | 'ungrounded_claim'
  | 'dirty_diff'
  | 'error_loop_slow'
  | 'broke_tests'

export type UserFeedback = {
  vote: UserVote
  tags?: FeedbackReasonTag[]
  note?: string
  votedAt: number
}

export type CalibrationCase = {
  id: string
  runId: string
  taskType: TaskType
  taskMode: TaskMode
  agent: string
  title: string
  judgeStars: number
  userVote: 'up' | 'down'
  tags: FeedbackReasonTag[]
  note?: string
  summary: string
  createdAt: number
}

export type JudgeAlignmentMetrics = {
  sampleCount: number
  agreementRate: number | null
  mae: number | null
  calibrationCaseCount: number
  offsetsByTask?: Partial<Record<TaskType, number>>
}

export type DeepEvalDimensionScore = {
  score01: number
  reason: string
  evidences: string[]
  redFlags: string[]
}

export type DeepEvalDimensions = {
  taskCompletion: DeepEvalDimensionScore
  groundedClaims: DeepEvalDimensionScore
  diffHygiene?: DeepEvalDimensionScore | null
}

export type DeepEvalResult = {
  score01: number
  stars: number
  reason: string
  metric: string
  evaluatedAt: number
  dimensions?: DeepEvalDimensions
  judgeCli?: CliJudgeId
  judgeProvider?: DeepEvalProvider
  judgeModel?: string
  crossFamily?: boolean
  singleCliFallback?: boolean
  biasWarning?: string | null
}

export type CliJudgeStatus = {
  cli: CliJudgeId
  available: boolean
  version: string | null
}

export type DeepEvalConfigStatus = {
  judgeMode: JudgeSelectionMode
  availableClis: CliJudgeId[]
  cliStatuses: CliJudgeStatus[]
  ready: boolean
  singleCliFallback: boolean
}

export type BatchDeepEvalMode = 'suspect' | 'filtered'

export const MAX_STORED_RUNS = 100
export const MAX_IPC_SNAPSHOT_BYTES = 262_144
export const DEFAULT_BATCH_MAX_RUNS = 10

export type BatchDeepEvalFilter = {
  workspaceName?: string
  agent?: string
  taskType?: TaskType
  runIds?: string[]
  mode?: BatchDeepEvalMode
  maxRuns?: number
}

export type BatchDeepEvalItemError = {
  runId: string
  title: string
  message: string
}

export type BatchDeepEvalState = {
  running: boolean
  cancelRequested: boolean
  status: 'idle' | 'running' | 'completed' | 'cancelled'
  total: number
  processed: number
  succeeded: number
  failed: number
  skipped: number
  currentRunId: string | null
  currentTitle: string | null
  message: string | null
  errors: BatchDeepEvalItemError[]
  startedAt: number | null
  finishedAt: number | null
}

export type BatchSelectionResult = {
  mode: BatchDeepEvalMode
  maxRuns: number
  eligible: EvaluatedRun[]
  totalCandidates: number
  totalSuspects: number
  skippedAlreadyJudged: number
  skippedInvalid: number
  skippedNotSuspect: number
  skippedByLimit: number
  totalInScope: number
}

export type ScoreBreakdown = {
  outcomePts: number
  cleanlinessPts: number
  tokenPts: number
  speedPts: number
  total100: number
  voteDelta: number
  tokenBaseline?: number
  tokenRatio?: number | null
  tier2Stars?: number
  tier3Stars?: number | null
  calibrationOffset?: number
}

export type EvaluatedRun = {
  id: string
  sessionId: string | null
  terminalId: string | null
  agent: string
  workspaceId: string | null
  workspaceName: string
  title: string
  taskType: TaskType
  taskMode?: TaskMode
  skillsUsed: string[]
  outcome: EvalOutcome
  firstPass: boolean
  reworkCount: number
  blockedCount: number
  toolCallCount: number
  loopCount: number
  trajectory?: TrajectorySummary
  durationMs: number
  totalTokens: number
  diffFiles: number
  diffInsertions: number
  diffDeletions: number
  testSignal: TestSignal
  buildSignal?: BuildSignal
  antiTamperFlags?: AntiTamperFlag[]
  ceilingApplied?: HardCeilingInfo | null
  fullPrompt?: string
  commandLogs?: string
  diffPatchExcerpt?: string
  changedFiles?: string[]
  baselineSha?: string | null
  afterSha?: string | null
  hasPersistedEvidence?: boolean
  autoScore: number
  finalScore: number
  confidence?: ConfidenceLevel
  userVote: UserVote
  userFeedback?: UserFeedback
  deepEval?: DeepEvalResult
  breakdown?: ScoreBreakdown
  reasons: string[]
  startedAt: number
  finishedAt: number
}

export type MatrixCell = {
  count: number
  avgStars: number | null
  firstPassRate: number | null
  avgDurationMs: number | null
  avgTokens: number | null
}

export type AgentMatrixRow = {
  agent: string
  totalRuns: number
  verifiedRuns: number
  overallStars: number | null
  firstPassRate: number | null
  avgDurationMs: number | null
  avgTokens: number | null
  testPassCount: number
  testFailCount: number
  reworkTotal: number
  explanation: string
  byTask: Record<TaskType, MatrixCell>
}

export type SkillVerdict = 'effective' | 'neutral' | 'token_heavy'

export type SkillImpactRow = {
  skill: string
  usageCount: number
  verifiedCount: number
  firstPassRateWithSkill: number | null
  baselineFirstPassRate: number | null
  testPassCount: number
  testFailCount: number
  avgDurationWithSkill: number | null
  avgStarsWithSkill: number
  baselineStars: number | null
  baselineCount: number
  starDelta: number | null
  avgTokensWithSkill: number
  baselineTokens: number | null
  tokenDeltaPct: number | null
  verdict: SkillVerdict
  explanation: string
  sampleRuns: { title: string; agent: string; stars: number }[]
}

export type AdvisorRecommendation = {
  taskType: TaskType
  recommendedAgent: string | null
  avgStars: number | null
  sampleCount: number
  firstPassRate: number | null
  avgDurationMs: number | null
  reason: string
}

export type EvalSnapshot = {
  totalRuns: number
  verifiedRuns: number
  firstPassRate: number | null
  leadingAgent: string | null
  topSkill: string | null
  activeAgentsCount: number
  deepEvalStatus?: DeepEvalConfigStatus
  batchDeepEval?: BatchDeepEvalState
  alignment?: JudgeAlignmentMetrics
  runs: EvaluatedRun[]
  matrix: AgentMatrixRow[]
  skills: SkillImpactRow[]
  recommendations: Record<TaskType, AdvisorRecommendation>
  lastSyncedAt: number | null
  lastNotice: string | null
}

export const TASK_TYPE_LABELS: Record<TaskType, string> = {
  bugfix: 'Bugfix',
  feature: 'New Feature',
  refactor: 'Refactor',
  ui: 'UI / Frontend',
  review: 'Review / Q&A / Test',
  ops: 'Ops / Debug'
}

export const TASK_MODE_LABELS: Record<TaskMode, string> = {
  code: 'Code (Sửa mã)',
  qa: 'Q&A (Chỉ đọc)'
}

export const FEEDBACK_TAG_LABELS: Record<FeedbackReasonTag, string> = {
  wrong_requirement: 'Sai yêu cầu',
  ungrounded_claim: 'Bịa/chưa kiểm chứng',
  dirty_diff: 'Sửa thừa/bẩn diff',
  error_loop_slow: 'Lặp lỗi/chậm',
  broke_tests: 'Làm hỏng test'
}

export const ALL_FEEDBACK_TAGS: readonly FeedbackReasonTag[] = [
  'wrong_requirement',
  'ungrounded_claim',
  'dirty_diff',
  'error_loop_slow',
  'broke_tests'
]

export const ALL_TASK_TYPES: readonly TaskType[] = [
  'bugfix',
  'feature',
  'refactor',
  'ui',
  'review',
  'ops'
]

export const ALL_CLI_JUDGES: readonly CliJudgeId[] = ['agy', 'claude', 'codex']

export const CLI_JUDGE_LABELS: Record<CliJudgeId, string> = {
  agy: 'Antigravity CLI (agy)',
  claude: 'Claude CLI (claude)',
  codex: 'Codex CLI (codex)'
}

export const JUDGE_MODE_LABELS: Record<JudgeSelectionMode, string> = {
  auto: 'Tự động — Cross-Family (Khuyên dùng)',
  agy: 'Cố định: Antigravity CLI (agy)',
  claude: 'Cố định: Claude CLI (claude)',
  codex: 'Cố định: Codex CLI (codex)'
}

const PLACEHOLDER_RUN_TITLES = new Set(['Agent Task', 'Phiên nối tiếp (Carry-over)'])

/**
 * Checks whether a run contains enough evidence or meaningful title to audit via AI Judge.
 * Formula: Accept runs with sessionId, persisted evidence flag/fields, diffFiles > 0, or a non-placeholder title.
 * Warning: Checks hasPersistedEvidence so IPC-trimmed snapshots keep accurate eligibility in the panel.
 */
export function hasValidDataForDeepEval(run: EvaluatedRun): boolean {
  if (run.sessionId && run.sessionId.trim().length > 0) return true
  if (run.hasPersistedEvidence) return true
  if (run.fullPrompt && run.fullPrompt.trim().length > 0) return true
  if (run.diffPatchExcerpt && run.diffPatchExcerpt.trim().length > 0) return true
  if (run.commandLogs && run.commandLogs.trim().length > 0) return true
  if (run.diffFiles > 0) return true
  const title = run.title.trim()
  return title.length > 0 && !PLACEHOLDER_RUN_TITLES.has(title)
}

/**
 * Lists human-readable triage red-flag reasons why a run warrants AI Judge inspection.
 * Formula: Flag testSignal === 'fail', loopCount >= 5, editedWithoutReadCount > 0, userVote === 'down', or firstPass === false.
 * Warning: Pure function shared by worker batch queueing and panel Smart Triage badges.
 */
export function getSuspectReasons(run: EvaluatedRun): string[] {
  const reasons: string[] = []
  if (run.testSignal === 'fail') reasons.push('test_fail')
  if (Math.max(run.loopCount, run.trajectory?.errorLoopCount ?? 0) >= 5) reasons.push('high_loop')
  if ((run.trajectory?.editedWithoutReadCount ?? 0) > 0) reasons.push('edited_without_read')
  if (run.userVote === 'down' || run.userFeedback?.vote === 'down') reasons.push('user_downvote')
  if (run.firstPass === false) reasons.push('not_first_pass')
  return reasons
}

/**
 * Determines whether a run qualifies as a Smart Triage suspect case for prioritized AI Judge audit.
 * Formula: True when any suspect triage signal is present (test fail, loops >= 5, edit-without-read, downvote, or not first-pass).
 * Warning: Keep synchronized with getSuspectReasons so UI counts and worker batch selection always match.
 */
export function isSuspectRunForTriage(run: EvaluatedRun): boolean {
  return getSuspectReasons(run).length > 0
}

function batchEvidencePriority(run: EvaluatedRun): number {
  let score = 0
  if (run.diffPatchExcerpt && run.diffPatchExcerpt.trim().length > 0) score += 3
  else if (run.diffFiles > 0) score += 2
  if (run.commandLogs && run.commandLogs.trim().length > 0) score += 2
  if (run.fullPrompt && run.fullPrompt.trim().length > 0) score += 2
  if (run.hasPersistedEvidence && score === 0) score += 2
  if (run.sessionId && run.sessionId.trim().length > 0) score += 1
  return score
}

function suspectSeverityPriority(run: EvaluatedRun): number {
  let score = 0
  if (run.testSignal === 'fail') score += 4
  if (run.userVote === 'down' || run.userFeedback?.vote === 'down') score += 4
  if ((run.trajectory?.editedWithoutReadCount ?? 0) > 0) score += 3
  if (Math.max(run.loopCount, run.trajectory?.errorLoopCount ?? 0) >= 5) score += 3
  if (run.firstPass === false) score += 2
  return score
}

function normalizeBatchMaxRuns(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_BATCH_MAX_RUNS
  return Math.max(1, Math.min(DEFAULT_BATCH_MAX_RUNS, Math.floor(raw)))
}

/**
 * Selects unevaluated, valid runs for Smart Triage batch AI Judge with strict per-batch capping.
 * Formula: Default to 'suspect' mode (red-flag runs only) or 'filtered' mode (most recent matching runs), always capped at <= maxRuns (default 10).
 * Warning: Caps maxRuns at DEFAULT_BATCH_MAX_RUNS (10) so a single batch never hangs or burns excessive CLI quota.
 */
export function selectRunsForBatchDeepEval(
  runs: readonly EvaluatedRun[],
  filter?: BatchDeepEvalFilter
): BatchSelectionResult {
  const mode: BatchDeepEvalMode = filter?.mode === 'filtered' ? 'filtered' : 'suspect'
  const maxRuns = normalizeBatchMaxRuns(filter?.maxRuns)
  const runIdSet =
    filter?.runIds && filter.runIds.length > 0 ? new Set(filter.runIds) : null

  const inScope = runs.filter((r) => {
    if (
      filter?.workspaceName &&
      filter.workspaceName !== 'all' &&
      r.workspaceName !== filter.workspaceName
    ) {
      return false
    }
    if (filter?.agent && filter.agent !== 'all' && r.agent !== filter.agent) {
      return false
    }
    if (filter?.taskType && r.taskType !== filter.taskType) {
      return false
    }
    if (runIdSet && !runIdSet.has(r.id)) {
      return false
    }
    return true
  })

  let skippedAlreadyJudged = 0
  let skippedInvalid = 0
  const validPending: EvaluatedRun[] = []

  for (const run of inScope) {
    if (run.deepEval) {
      skippedAlreadyJudged += 1
      continue
    }
    if (!hasValidDataForDeepEval(run)) {
      skippedInvalid += 1
      continue
    }
    validPending.push(run)
  }

  const suspects = validPending.filter(isSuspectRunForTriage)
  const totalSuspects = suspects.length
  const candidates = mode === 'suspect' ? [...suspects] : [...validPending]
  const skippedNotSuspect = mode === 'suspect' ? validPending.length - suspects.length : 0

  if (mode === 'suspect') {
    candidates.sort((a, b) => {
      const sevDiff = suspectSeverityPriority(b) - suspectSeverityPriority(a)
      if (sevDiff !== 0) return sevDiff
      const prioDiff = batchEvidencePriority(b) - batchEvidencePriority(a)
      if (prioDiff !== 0) return prioDiff
      return b.finishedAt - a.finishedAt
    })
  } else {
    // Filtered mode picks the most recent runs up to maxRuns, then prioritizes richer evidence inside the batch.
    candidates.sort((a, b) => b.finishedAt - a.finishedAt)
  }

  const bounded = candidates.slice(0, maxRuns)
  if (mode === 'filtered') {
    bounded.sort((a, b) => {
      const prioDiff = batchEvidencePriority(b) - batchEvidencePriority(a)
      if (prioDiff !== 0) return prioDiff
      return b.finishedAt - a.finishedAt
    })
  }

  return {
    mode,
    maxRuns,
    eligible: bounded,
    totalCandidates: candidates.length,
    totalSuspects,
    skippedAlreadyJudged,
    skippedInvalid,
    skippedNotSuspect,
    skippedByLimit: Math.max(0, candidates.length - bounded.length),
    totalInScope: inScope.length
  }
}

declare module 'orca' {
  interface PluginRequests {
    'eval.getSnapshot': { output: EvalSnapshot }
    'eval.syncSessions': { output: EvalSnapshot }
    'eval.voteRun': {
      input: {
        runId: string
        vote: UserVote
        tags?: FeedbackReasonTag[]
        note?: string
      }
      output: EvalSnapshot
    }
    'eval.overrideTaskType': { input: { runId: string; taskType: TaskType }; output: EvalSnapshot }
    'eval.overrideTaskMode': { input: { runId: string; taskMode: TaskMode }; output: EvalSnapshot }
    'eval.saveDeepEvalConfig': {
      input: { judgeMode: JudgeSelectionMode }
      output: EvalSnapshot
    }
    'eval.refreshCliJudges': { output: EvalSnapshot }
    'eval.runDeepEval': { input: { runId: string }; output: EvalSnapshot }
    'eval.runBatchDeepEval': {
      input: BatchDeepEvalFilter | undefined
      output: EvalSnapshot
    }
    'eval.cancelBatchDeepEval': { output: EvalSnapshot }
    'eval.deleteRun': { input: { runId: string }; output: EvalSnapshot }
    'eval.deleteRuns': { input: { runIds: string[] }; output: EvalSnapshot }
    'eval.clearAll': { output: EvalSnapshot }
  }
  interface PluginPanelEvents {
    'eval.snapshot': EvalSnapshot
  }
}
