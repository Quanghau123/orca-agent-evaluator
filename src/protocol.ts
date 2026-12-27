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

export type DeepEvalProvider = 'openai' | 'gemini' | 'anthropic'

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
  judgeProvider?: DeepEvalProvider
  judgeModel?: string
  crossFamily?: boolean
  biasWarning?: string | null
}

export type ProviderKeyStatus = {
  provider: DeepEvalProvider
  model: string
  hasApiKey: boolean
}

export type DeepEvalConfigStatus = {
  pythonAvailable: boolean
  pythonVersion: string | null
  deepevalInstalled: boolean
  provider: DeepEvalProvider
  model: string
  hasApiKey: boolean
  configuredProviders?: DeepEvalProvider[]
  providerStatuses?: ProviderKeyStatus[]
  ready: boolean
}

export type ScoreBreakdown = {
  outcomePts: number
  cleanlinessPts: number
  tokenPts: number
  speedPts: number
  total100: number
  voteDelta: number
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

export const ALL_TASK_TYPES: readonly TaskType[] = [
  'bugfix',
  'feature',
  'refactor',
  'ui',
  'review',
  'ops'
]

export const ALL_DEEPEVAL_PROVIDERS: readonly DeepEvalProvider[] = [
  'openai',
  'gemini',
  'anthropic'
]

export const DEFAULT_DEEPEVAL_MODELS: Record<DeepEvalProvider, string> = {
  openai: 'gpt-4o-mini',
  gemini: 'gemini-3.5-flash-lite',
  anthropic: 'claude-3-5-haiku-latest'
}

declare module 'orca' {
  interface PluginRequests {
    'eval.getSnapshot': { output: EvalSnapshot }
    'eval.syncSessions': { output: EvalSnapshot }
    'eval.voteRun': { input: { runId: string; vote: UserVote }; output: EvalSnapshot }
    'eval.overrideTaskType': { input: { runId: string; taskType: TaskType }; output: EvalSnapshot }
    'eval.overrideTaskMode': { input: { runId: string; taskMode: TaskMode }; output: EvalSnapshot }
    'eval.saveDeepEvalConfig': {
      input: { provider: DeepEvalProvider; model?: string; apiKey?: string }
      output: EvalSnapshot
    }
    'eval.runDeepEval': { input: { runId: string }; output: EvalSnapshot }
    'eval.deleteRun': { input: { runId: string }; output: EvalSnapshot }
    'eval.clearAll': { output: EvalSnapshot }
  }
  interface PluginPanelEvents {
    'eval.snapshot': EvalSnapshot
  }
}
