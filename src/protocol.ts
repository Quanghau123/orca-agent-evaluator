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
    'eval.deleteRun': { input: { runId: string }; output: EvalSnapshot }
    'eval.clearAll': { output: EvalSnapshot }
  }
  interface PluginPanelEvents {
    'eval.snapshot': EvalSnapshot
  }
}
