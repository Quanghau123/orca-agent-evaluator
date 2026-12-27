import {
  ALL_TASK_TYPES,
  FEEDBACK_TAG_LABELS,
  type CalibrationCase,
  type EvaluatedRun,
  type FeedbackReasonTag,
  type JudgeAlignmentMetrics,
  type TaskMode,
  type TaskType
} from './protocol'

const MAX_CALIBRATION_OFFSET = 0.4
const MIN_VOTES_FOR_OFFSET = 10

function round1(val: number): number {
  return Math.round(val * 10) / 10
}

function round2(val: number): number {
  return Math.round(val * 100) / 100
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

function getReferenceScore(run: EvaluatedRun): number {
  return run.deepEval ? run.deepEval.stars : run.autoScore
}

function getUserTargetStars(vote: 'up' | 'down'): number {
  return vote === 'up' ? 4.5 : 2.0
}

function isAlignedWithVote(score: number, vote: 'up' | 'down'): boolean {
  return vote === 'up' ? score >= 3.7 : score <= 3.3
}

/**
 * Builds a bounded list of high-signal Judge-vs-User calibration cases (never storing full chat).
 * Formula: Select verified/DeepEval runs with user votes exhibiting significant divergence or explicit reason tags, ranked by divergence & recency.
 * Warning: Strictly bounded to maxCases (default 8) and short summaries so storage stays tiny.
 */
export function extractCalibrationCases(
  runs: readonly EvaluatedRun[],
  maxCases = 8
): CalibrationCase[] {
  const scored: { item: CalibrationCase; priority: number }[] = []

  for (const run of runs) {
    const vote = run.userFeedback?.vote ?? run.userVote
    if (vote !== 'up' && vote !== 'down') continue
    if (!run.deepEval && run.confidence !== 'verified') continue

    const judgeStars = getReferenceScore(run)
    const tags: FeedbackReasonTag[] = run.userFeedback?.tags ?? []
    const note = run.userFeedback?.note?.trim() || undefined

    const strongDownDivergence = vote === 'down' && judgeStars >= 3.6
    const strongUpDivergence = vote === 'up' && judgeStars <= 3.2
    const hasExplicitTags = tags.length > 0 || Boolean(note)

    if (!strongDownDivergence && !strongUpDivergence && !hasExplicitTags) continue

    const target = getUserTargetStars(vote)
    const divergence = Math.abs(judgeStars - target)
    const tagLabels = tags.map((t) => FEEDBACK_TAG_LABELS[t]).join(', ')
    const summaryParts = [
      `Judge chấm ${judgeStars.toFixed(1)}★ nhưng User đánh giá "${vote === 'up' ? 'Tốt' : 'Chưa ổn'}"`
    ]
    if (tagLabels) summaryParts.push(`Lý do: ${tagLabels}`)
    if (note) summaryParts.push(`Ghi chú: ${note.slice(0, 120)}`)

    const item: CalibrationCase = {
      id: `cal_${run.id}`,
      runId: run.id,
      taskType: run.taskType,
      taskMode: run.taskMode ?? 'code',
      agent: run.agent,
      title: run.title.slice(0, 72),
      judgeStars: round1(judgeStars),
      userVote: vote,
      tags,
      ...(note ? { note: note.slice(0, 160) } : {}),
      summary: summaryParts.join(' · ').slice(0, 260),
      createdAt: run.userFeedback?.votedAt ?? run.finishedAt
    }

    const priority =
      divergence * 10 + (hasExplicitTags ? 4 : 0) + (run.deepEval ? 3 : 0)
    scored.push({ item, priority })
  }

  scored.sort((a, b) => b.priority - a.priority || b.item.createdAt - a.item.createdAt)
  return scored.slice(0, maxCases).map((s) => s.item)
}

/**
 * Selects 2-3 most relevant calibration few-shot examples for a target run's taskType and taskMode.
 * Formula: Prefer exact taskType match, then taskMode match, then tagged examples and recency.
 * Warning: Excludes the target run itself so a re-audited run never self-references.
 */
export function selectCalibrationExamplesForRun(
  cases: readonly CalibrationCase[],
  target: { runId?: string; taskType: TaskType; taskMode: TaskMode },
  maxExamples = 3
): CalibrationCase[] {
  const candidates = cases.filter((c) => !target.runId || c.runId !== target.runId)
  if (candidates.length === 0) return []

  const ranked = candidates
    .map((c) => {
      let score = 0
      if (c.taskType === target.taskType) score += 5
      if (c.taskMode === target.taskMode) score += 3
      if (c.tags.length > 0) score += 2
      if (c.note) score += 1
      return { c, score }
    })
    .sort((a, b) => b.score - a.score || b.c.createdAt - a.c.createdAt)

  return ranked.slice(0, maxExamples).map((r) => r.c)
}

/**
 * Computes Judge-User alignment rate, MAE, and bounded per-taskType calibration offsets.
 * Formula: Compare Judge/auto stars against user vote polarity; enable bounded ±0.4★ offset only when a taskType reaches >= 10 votes.
 * Warning: Never modifies scores when sampleCount is below threshold so small noise cannot skew ratings.
 */
export function computeJudgeAlignmentMetrics(
  runs: readonly EvaluatedRun[],
  calibrationCaseCount: number
): JudgeAlignmentMetrics {
  const evaluated = runs.filter(
    (r) => (r.userVote === 'up' || r.userVote === 'down') && (r.deepEval || r.confidence === 'verified')
  )

  if (evaluated.length === 0) {
    return {
      sampleCount: 0,
      agreementRate: null,
      mae: null,
      calibrationCaseCount
    }
  }

  let alignedCount = 0
  let absErrorSum = 0

  for (const run of evaluated) {
    const vote = run.userVote as 'up' | 'down'
    const ref = getReferenceScore(run)
    if (isAlignedWithVote(ref, vote)) alignedCount += 1
    absErrorSum += Math.abs(ref - getUserTargetStars(vote))
  }

  const offsetsByTask: Partial<Record<TaskType, number>> = {}
  for (const taskType of ALL_TASK_TYPES) {
    const votedInTask = runs.filter(
      (r) =>
        r.taskType === taskType &&
        (r.userVote === 'up' || r.userVote === 'down') &&
        r.confidence !== 'unverified'
    )
    if (votedInTask.length < MIN_VOTES_FOR_OFFSET) continue

    const signedDiffSum = votedInTask.reduce((sum, r) => {
      const target = getUserTargetStars(r.userVote as 'up' | 'down')
      return sum + (target - r.autoScore)
    }, 0)
    const meanSigned = signedDiffSum / votedInTask.length
    const damped = round1(clamp(meanSigned * 0.25, -MAX_CALIBRATION_OFFSET, MAX_CALIBRATION_OFFSET))
    if (damped !== 0) {
      offsetsByTask[taskType] = damped
    }
  }

  return {
    sampleCount: evaluated.length,
    agreementRate: Math.round((alignedCount / evaluated.length) * 100),
    mae: round2(absErrorSum / evaluated.length),
    calibrationCaseCount,
    ...(Object.keys(offsetsByTask).length > 0 ? { offsetsByTask } : {})
  }
}
