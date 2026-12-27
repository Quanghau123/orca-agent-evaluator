import { evaluateHardCeiling } from './gates'
import {
  ALL_TASK_TYPES,
  TASK_TYPE_LABELS,
  type AdvisorRecommendation,
  type AgentMatrixRow,
  type AntiTamperFlag,
  type BuildSignal,
  type ConfidenceLevel,
  type DeepEvalResult,
  type EvalOutcome,
  type EvalSnapshot,
  type EvaluatedRun,
  type HardCeilingInfo,
  type MatrixCell,
  type ScoreBreakdown,
  type SkillImpactRow,
  type SkillVerdict,
  type TaskMode,
  type TaskType,
  type TestSignal,
  type UserVote
} from './protocol'

export type ScoreInput = {
  outcome: EvalOutcome
  firstPass: boolean
  reworkCount: number
  blockedCount: number
  loopCount: number
  durationMs: number
  totalTokens: number
  diffFiles?: number
  diffInsertions: number
  diffDeletions: number
  testSignal: TestSignal
  buildSignal?: BuildSignal
  taskMode?: TaskMode
  antiTamperFlags?: readonly AntiTamperFlag[]
  deepEval?: DeepEvalResult
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function effectiveDiffFiles(input: {
  diffFiles?: number
  diffInsertions: number
  diffDeletions: number
}): number {
  if (typeof input.diffFiles === 'number') return input.diffFiles
  return input.diffInsertions + input.diffDeletions > 0 ? 1 : 0
}

/**
 * Determines how much real verification evidence backs a run's rating.
 * Formula: 'verified' when test/build output, anti-tamper evidence, or DeepEval ran; 'partial' when code diff/failure/vote exists; else 'unverified'.
 * Warning: Prevents unverified chat/history sessions from inflating agent leaderboards.
 */
export function resolveConfidence(input: {
  outcome: EvalOutcome
  testSignal: TestSignal
  buildSignal?: BuildSignal
  diffFiles?: number
  diffInsertions: number
  diffDeletions: number
  antiTamperFlags?: readonly AntiTamperFlag[]
  deepEval?: DeepEvalResult
  userVote?: UserVote
}): ConfidenceLevel {
  const buildSignal = input.buildSignal ?? 'unknown'
  const antiTamperCount = input.antiTamperFlags?.length ?? 0
  const hasDiff =
    (input.diffFiles ?? 0) > 0 || input.diffInsertions + input.diffDeletions > 0

  if (
    input.deepEval ||
    input.testSignal === 'pass' ||
    input.testSignal === 'fail' ||
    buildSignal === 'pass' ||
    buildSignal === 'fail' ||
    antiTamperCount > 0
  ) {
    return 'verified'
  }
  if (
    hasDiff ||
    input.outcome === 'failure' ||
    input.outcome === 'cancellation' ||
    input.userVote === 'up' ||
    input.userVote === 'down'
  ) {
    return 'partial'
  }
  return 'unverified'
}

/**
 * Computes an anti-inflation 1.0-5.0 star rating with deterministic Tier-1 Hard Ceilings.
 * Formula: Compute heuristic or DeepEval score, then enforce evaluateHardCeiling uniformly across all paths.
 * Warning: Missing telemetry (0 tokens or unknown tests) never grants bonus points.
 */
export function computeAutoScore(input: ScoreInput): {
  score: number
  confidence: ConfidenceLevel
  reasons: string[]
  breakdown: ScoreBreakdown
  ceilingApplied: HardCeilingInfo | null
} {
  const taskMode: TaskMode = input.taskMode ?? 'code'
  const buildSignal: BuildSignal = input.buildSignal ?? 'unknown'
  const diffFiles = effectiveDiffFiles(input)
  const antiTamperFlags = input.antiTamperFlags ?? []

  const confidence = resolveConfidence({
    outcome: input.outcome,
    testSignal: input.testSignal,
    buildSignal,
    diffFiles,
    diffInsertions: input.diffInsertions,
    diffDeletions: input.diffDeletions,
    antiTamperFlags,
    deepEval: input.deepEval
  })

  const ceiling = evaluateHardCeiling({
    taskMode,
    outcome: input.outcome,
    buildSignal,
    testSignal: input.testSignal,
    diffFiles,
    diffInsertions: input.diffInsertions,
    diffDeletions: input.diffDeletions,
    antiTamperFlags,
    hasDeepEval: Boolean(input.deepEval),
    confidence
  })

  const applyCeiling = (
    rawStars: number,
    reasons: string[]
  ): { stars: number; ceilingApplied: HardCeilingInfo | null } => {
    const rounded = round1(clamp(rawStars, 1, 5))
    if (ceiling && rounded > ceiling.cap) {
      reasons.push(ceiling.reason)
      return { stars: round1(ceiling.cap), ceilingApplied: ceiling }
    }
    return {
      stars: rounded,
      ceilingApplied: ceiling
    }
  }

  if (confidence === 'unverified') {
    const reasons = [
      taskMode === 'qa'
        ? 'Phiên Q&A chưa chấm DeepEval (giữ mức trung tính 3.0★).'
        : 'Chưa đủ bằng chứng để chấm chính xác (chưa có kết quả build/test, chưa đo được code sửa và chưa chấm DeepEval).'
    ]
    const capped = applyCeiling(3.0, reasons)
    const total100 = Math.round(((capped.stars - 1) / 4) * 100)
    return {
      score: capped.stars,
      confidence,
      reasons,
      ceilingApplied: capped.ceilingApplied,
      breakdown: {
        outcomePts: 20,
        cleanlinessPts: 15,
        tokenPts: 10,
        speedPts: 5,
        total100,
        voteDelta: 0
      }
    }
  }

  const reasons: string[] = []

  // When DeepEval verified result is available, anchor star rating to DeepEval + deterministic gates.
  if (input.deepEval) {
    let stars = input.deepEval.stars
    if (input.outcome === 'failure') {
      stars = clamp(stars - 1.2, 1, 5)
      reasons.push('Agent báo thất bại')
    } else if (input.outcome === 'cancellation' || input.outcome === 'interruption') {
      stars = clamp(stars - 0.8, 1, 5)
      reasons.push('Phiên bị dừng hoặc hủy giữa chừng')
    }

    if (input.testSignal === 'pass') {
      stars = clamp(stars + 0.2, 1, 5)
      reasons.push('Chạy kiểm thử (test) đạt')
    } else if (input.testSignal === 'fail') {
      stars = clamp(stars - 0.8, 1, 5)
      reasons.push('Chạy kiểm thử (test) bị lỗi')
    }

    if (buildSignal === 'pass' && input.testSignal !== 'pass') {
      stars = clamp(stars + 0.1, 1, 5)
      reasons.push('Build / typecheck đạt')
    } else if (buildSignal === 'fail') {
      stars = clamp(stars - 0.6, 1, 5)
      reasons.push('Build / typecheck bị lỗi')
    }

    if (!input.firstPass && input.reworkCount > 0) {
      stars = clamp(stars - Math.min(1.0, input.reworkCount * 0.4), 1, 5)
      reasons.push(`Phải nhắc sửa lại ${input.reworkCount} lần`)
    }
    if (input.loopCount > 0) {
      stars = clamp(stars - Math.min(0.6, input.loopCount * 0.2), 1, 5)
      reasons.push(`Bị lặp lệnh ${input.loopCount} lần`)
    }
    if (antiTamperFlags.length > 0) {
      reasons.push(`Cảnh báo anti-tamper: ${antiTamperFlags[0].message}`)
    }

    reasons.unshift(`DeepEval chấm ${input.deepEval.stars.toFixed(1)}★`)
    const capped = applyCeiling(stars, reasons)
    const total100 = Math.round(((capped.stars - 1) / 4) * 100)

    return {
      score: capped.stars,
      confidence: 'verified',
      reasons,
      ceilingApplied: capped.ceilingApplied,
      breakdown: {
        outcomePts: Math.round((total100 / 100) * 40),
        cleanlinessPts: Math.round((total100 / 100) * 25),
        tokenPts: Math.round((total100 / 100) * 20),
        speedPts: Math.round((total100 / 100) * 15),
        total100,
        voteDelta: 0
      }
    }
  }

  // 1. Outcome & build/test verification (0..40)
  let outcomePts = 20
  if (input.outcome === 'success') {
    outcomePts = 32
    reasons.push('Agent hoàn thành phiên chạy')
  } else if (input.outcome === 'unconfirmed' || input.outcome === 'unknown') {
    outcomePts = 20
  } else if (input.outcome === 'interruption' || input.outcome === 'cancellation') {
    outcomePts = 10
    reasons.push('Phiên bị dừng hoặc hủy giữa chừng')
  } else if (input.outcome === 'failure') {
    outcomePts = 4
    reasons.push('Agent báo thất bại')
  }

  if (input.testSignal === 'pass') {
    outcomePts = Math.min(40, outcomePts + 8)
    reasons.push('Test chạy đạt 100%')
  } else if (input.testSignal === 'fail') {
    outcomePts = Math.max(0, outcomePts - 14)
    reasons.push('Test chạy bị lỗi')
  } else if (buildSignal === 'pass') {
    outcomePts = Math.min(38, outcomePts + 5)
    reasons.push('Build / typecheck đạt (chưa thấy log unit test)')
  } else if (buildSignal === 'fail') {
    outcomePts = Math.max(0, outcomePts - 12)
    reasons.push('Build / typecheck bị lỗi')
  } else if (taskMode === 'code') {
    reasons.push('Chưa thấy log chạy build/test')
  }

  if (buildSignal === 'fail' && input.testSignal === 'pass') {
    outcomePts = Math.max(0, outcomePts - 12)
    reasons.push('Build / typecheck bị lỗi')
  }

  // 2. First-pass & loop cleanliness (0..25)
  let cleanlinessPts = input.firstPass ? 23 : Math.max(6, 18 - input.reworkCount * 5)
  if (!input.firstPass && input.reworkCount > 0) {
    reasons.push(`Phải nhắc sửa lại ${input.reworkCount} lần`)
  }
  if (input.loopCount > 0) {
    cleanlinessPts = Math.max(4, cleanlinessPts - Math.min(10, input.loopCount * 3))
    reasons.push(`Lặp cùng một lệnh ${input.loopCount} lần`)
  }

  // 3. Token efficiency relative to diff size (0..20)
  const diffLines = input.diffInsertions + input.diffDeletions
  let tokenPts = 12
  if (input.totalTokens > 0 && diffLines > 0) {
    const tokensPerLine = input.totalTokens / Math.max(10, diffLines)
    if (tokensPerLine <= 250) {
      tokenPts = 20
      reasons.push('Tiết kiệm token so với lượng code sửa')
    } else if (tokensPerLine <= 600) {
      tokenPts = 15
    } else if (tokensPerLine <= 1500) {
      tokenPts = 11
    } else {
      tokenPts = 6
      reasons.push('Tốn nhiều token so với lượng code sửa')
    }
  } else if (input.totalTokens > 80_000 && diffLines === 0) {
    tokenPts = 7
    reasons.push('Tiêu thụ nhiều token')
  }

  // 4. Speed & low friction (0..15)
  const minutes = input.durationMs / 60_000
  let speedPts = 10
  if (minutes > 0 && minutes <= 3) {
    speedPts = 15
  } else if (minutes <= 8) {
    speedPts = 12
  } else if (minutes <= 15) {
    speedPts = 9
  } else if (minutes > 15) {
    speedPts = 6
    reasons.push('Thời gian xử lý khá lâu')
  }

  if (input.blockedCount > 1) {
    speedPts = Math.max(2, speedPts - Math.min(6, (input.blockedCount - 1) * 2))
    reasons.push(`Bị kẹt chờ người dùng ${input.blockedCount} lần`)
  }

  const total100 = clamp(outcomePts + cleanlinessPts + tokenPts + speedPts, 0, 100)
  const rawStars = 1 + (total100 / 100) * 4
  const capped = applyCeiling(rawStars, reasons)

  return {
    score: capped.stars,
    confidence,
    reasons,
    ceilingApplied: capped.ceilingApplied,
    breakdown: {
      outcomePts,
      cleanlinessPts,
      tokenPts,
      speedPts,
      total100,
      voteDelta: 0
    }
  }
}

/**
 * Applies optional user thumb vote adjustment on top of the objective auto score, respecting Hard Ceilings.
 * Formula: 'up' adds +0.5 (capped at min(5.0, ceilingCap)), 'down' subtracts -0.8 (floored at 1.0).
 * Warning: Keeps autoScore untouched so users can toggle votes reversibly without bypassing Tier-1 gates.
 */
export function applyUserVote(
  autoScore: number,
  vote: UserVote,
  ceilingCap?: number | null
): number {
  const upperBound =
    typeof ceilingCap === 'number' && Number.isFinite(ceilingCap)
      ? Math.min(5, Math.max(1, ceilingCap))
      : 5
  if (vote === 'up') return round1(clamp(autoScore + 0.5, 1, upperBound))
  if (vote === 'down') return round1(clamp(autoScore - 0.8, 1, upperBound))
  return round1(clamp(autoScore, 1, upperBound))
}

function emptyCell(): MatrixCell {
  return {
    count: 0,
    avgStars: null,
    firstPassRate: null,
    avgDurationMs: null,
    avgTokens: null
  }
}

function average(nums: readonly number[]): number | null {
  if (nums.length === 0) return null
  return nums.reduce((acc, n) => acc + n, 0) / nums.length
}

function getRunConfidence(run: EvaluatedRun): ConfidenceLevel {
  return (
    run.confidence ??
    resolveConfidence({
      outcome: run.outcome,
      testSignal: run.testSignal,
      buildSignal: run.buildSignal,
      diffFiles: run.diffFiles,
      diffInsertions: run.diffInsertions,
      diffDeletions: run.diffDeletions,
      antiTamperFlags: run.antiTamperFlags,
      deepEval: run.deepEval,
      userVote: run.userVote
    })
  )
}

/**
 * Picks ranking pool: prefer verified/partial runs when available so unverified history never dominates.
 * Formula: Filter out 'unverified' runs if at least one verified/partial run exists in the group.
 * Warning: Preserves totalRuns count for transparency while keeping star averages honest.
 */
function pickScoringPool(runs: readonly EvaluatedRun[]): {
  pool: EvaluatedRun[]
  hasEvidence: boolean
} {
  const evidenced = runs.filter((r) => getRunConfidence(r) !== 'unverified')
  if (evidenced.length > 0) {
    return { pool: evidenced, hasEvidence: true }
  }
  return { pool: [...runs], hasEvidence: false }
}

/**
 * Aggregates evaluated runs into the Agent x Task matrix, Skill impact table, and Task advisor.
 * Formula: Group runs by agent/taskType and by skill vs no-skill baseline using evidenced runs first.
 * Warning: Pure function; generates beginner-friendly Vietnamese explanations for every row.
 */
export function buildEvalSnapshot(
  runs: readonly EvaluatedRun[],
  meta: { lastSyncedAt: number | null; lastNotice: string | null }
): EvalSnapshot {
  const sortedRuns = [...runs].sort((a, b) => b.finishedAt - a.finishedAt)
  const totalRuns = sortedRuns.length
  const verifiedRuns = sortedRuns.filter((r) => getRunConfidence(r) === 'verified').length

  const evidencedGlobal = sortedRuns.filter((r) => getRunConfidence(r) !== 'unverified')
  const fpSource = evidencedGlobal.length > 0 ? evidencedGlobal : sortedRuns
  const firstPassRate =
    fpSource.length > 0
      ? Math.round((fpSource.filter((r) => r.firstPass).length / fpSource.length) * 100)
      : null

  const byAgent = new Map<string, EvaluatedRun[]>()
  for (const run of sortedRuns) {
    const list = byAgent.get(run.agent) ?? []
    list.push(run)
    byAgent.set(run.agent, list)
  }

  const matrix: AgentMatrixRow[] = Array.from(byAgent.entries())
    .map(([agent, agentRuns]) => {
      const byTask: Record<TaskType, MatrixCell> = {
        bugfix: emptyCell(),
        feature: emptyCell(),
        refactor: emptyCell(),
        ui: emptyCell(),
        review: emptyCell(),
        ops: emptyCell()
      }

      for (const taskType of ALL_TASK_TYPES) {
        const subset = agentRuns.filter((r) => r.taskType === taskType)
        if (subset.length === 0) continue
        const { pool } = pickScoringPool(subset)
        const stars = average(pool.map((r) => r.finalScore))
        const fp = Math.round((pool.filter((r) => r.firstPass).length / pool.length) * 100)
        const dur = average(pool.filter((r) => r.durationMs > 0).map((r) => r.durationMs))
        const tok = average(pool.filter((r) => r.totalTokens > 0).map((r) => r.totalTokens))
        byTask[taskType] = {
          count: subset.length,
          avgStars: stars !== null ? round1(stars) : null,
          firstPassRate: fp,
          avgDurationMs: dur !== null ? Math.round(dur) : null,
          avgTokens: tok !== null ? Math.round(tok) : null
        }
      }

      const { pool: agentPool, hasEvidence } = pickScoringPool(agentRuns)
      const agentVerified = agentRuns.filter((r) => getRunConfidence(r) === 'verified').length
      const overall = average(agentPool.map((r) => r.finalScore))
      const fpRate = Math.round(
        (agentPool.filter((r) => r.firstPass).length / agentPool.length) * 100
      )
      const avgDur = average(agentPool.filter((r) => r.durationMs > 0).map((r) => r.durationMs))
      const avgTok = average(agentPool.filter((r) => r.totalTokens > 0).map((r) => r.totalTokens))
      const testPassCount = agentRuns.filter((r) => r.testSignal === 'pass').length
      const testFailCount = agentRuns.filter((r) => r.testSignal === 'fail').length
      const reworkTotal = agentRuns.reduce((sum, r) => sum + r.reworkCount, 0)

      const bestTask = ALL_TASK_TYPES.filter(
        (t) => byTask[t].count > 0 && byTask[t].avgStars !== null
      ).sort((a, b) => (byTask[b].avgStars ?? 0) - (byTask[a].avgStars ?? 0))[0]

      const explanation = !hasEvidence
        ? `Hiện có ${agentRuns.length} phiên từ lịch sử nhưng chưa có phiên nào kiểm chứng bằng test hay DeepEval, nên điểm đang giữ ở mức tạm 3.0★. Hãy chạy DeepEval hoặc bấm Đánh giá trên 1–2 phiên để có xếp hạng thật.`
        : `${agent} đạt ${overall !== null ? round1(overall).toFixed(1) : '—'}★ dựa trên ${agentPool.length} phiên có bằng chứng (trong tổng ${agentRuns.length} phiên, ${agentVerified} phiên đã kiểm chứng). Làm đúng ngay lượt đầu ${fpRate}%, test đạt ${testPassCount} lần${testFailCount > 0 ? `, lỗi ${testFailCount} lần` : ''}${reworkTotal > 0 ? `, phải nhắc sửa ${reworkTotal} lần` : ''}.${bestTask ? ` Tốt nhất ở mảng ${TASK_TYPE_LABELS[bestTask]}.` : ''}`

      return {
        agent,
        totalRuns: agentRuns.length,
        verifiedRuns: agentVerified,
        overallStars: overall !== null ? round1(overall) : null,
        firstPassRate: fpRate,
        avgDurationMs: avgDur !== null ? Math.round(avgDur) : null,
        avgTokens: avgTok !== null ? Math.round(avgTok) : null,
        testPassCount,
        testFailCount,
        reworkTotal,
        explanation,
        byTask
      }
    })
    .sort(
      (a, b) =>
        (b.verifiedRuns > 0 ? 1 : 0) - (a.verifiedRuns > 0 ? 1 : 0) ||
        (b.overallStars ?? 0) - (a.overallStars ?? 0) ||
        b.totalRuns - a.totalRuns
    )

  const leadingRow = matrix.find((m) => m.verifiedRuns > 0) ?? matrix[0] ?? null
  const leadingAgent = leadingRow ? leadingRow.agent : null

  const recommendations = {} as Record<TaskType, AdvisorRecommendation>
  for (const taskType of ALL_TASK_TYPES) {
    const candidates = matrix
      .map((row) => ({
        agent: row.agent,
        cell: row.byTask[taskType],
        verified: row.verifiedRuns
      }))
      .filter((item) => item.cell.count > 0 && item.cell.avgStars !== null)
      .sort(
        (a, b) =>
          (b.cell.avgStars ?? 0) - (a.cell.avgStars ?? 0) ||
          b.verified - a.verified ||
          b.cell.count - a.cell.count
      )

    if (candidates.length === 0) {
      recommendations[taskType] = {
        taskType,
        recommendedAgent: null,
        avgStars: null,
        sampleCount: 0,
        firstPassRate: null,
        avgDurationMs: null,
        reason: `Chưa có dữ liệu chạy cho loại việc ${TASK_TYPE_LABELS[taskType]}.`
      }
      continue
    }

    const top = candidates[0]
    const mins =
      top.cell.avgDurationMs !== null
        ? ` · trung bình ${round1(top.cell.avgDurationMs / 60_000)} phút`
        : ''
    recommendations[taskType] = {
      taskType,
      recommendedAgent: top.agent,
      avgStars: top.cell.avgStars,
      sampleCount: top.cell.count,
      firstPassRate: top.cell.firstPassRate,
      avgDurationMs: top.cell.avgDurationMs,
      reason:
        top.verified === 0
          ? `Gợi ý tạm từ ${top.cell.count} phiên chưa kiểm chứng — hãy chạy DeepEval để xác nhận chính xác.`
          : `Đạt ${top.cell.firstPassRate ?? 0}% làm đúng ngay lượt đầu${mins} (qua ${top.cell.count} lượt).`
    }
  }

  // Skill impact aggregation (prefer evidenced runs for baseline when available)
  const noSkillAll = sortedRuns.filter((r) => r.skillsUsed.length === 0)
  const { pool: noSkillPool } = pickScoringPool(noSkillAll)
  const baselineStarsOverall = average(noSkillPool.map((r) => r.finalScore))
  const baselineTokensOverall = average(
    noSkillPool.filter((r) => r.totalTokens > 0).map((r) => r.totalTokens)
  )

  const baselineFirstPassRate =
    noSkillPool.length > 0
      ? Math.round((noSkillPool.filter((r) => r.firstPass).length / noSkillPool.length) * 100)
      : null

  const bySkill = new Map<string, EvaluatedRun[]>()
  for (const run of sortedRuns) {
    for (const skill of run.skillsUsed) {
      const list = bySkill.get(skill) ?? []
      list.push(run)
      bySkill.set(skill, list)
    }
  }

  const skills: SkillImpactRow[] = Array.from(bySkill.entries())
    .map(([skill, skillRuns]) => {
      const verifiedSkillRuns = skillRuns.filter((r) => getRunConfidence(r) === 'verified')
      const { pool: skillPool, hasEvidence } = pickScoringPool(skillRuns)
      const avgStars = round1(average(skillPool.map((r) => r.finalScore)) ?? 0)
      const avgTok = Math.round(
        average(skillPool.filter((r) => r.totalTokens > 0).map((r) => r.totalTokens)) ?? 0
      )
      const avgDurRaw = average(
        skillPool.filter((r) => r.durationMs > 0).map((r) => r.durationMs)
      )
      const avgDurationWithSkill = avgDurRaw !== null ? Math.round(avgDurRaw) : null
      const firstPassRateWithSkill =
        skillPool.length > 0
          ? Math.round((skillPool.filter((r) => r.firstPass).length / skillPool.length) * 100)
          : null
      const testPassCount = skillRuns.filter((r) => r.testSignal === 'pass').length
      const testFailCount = skillRuns.filter((r) => r.testSignal === 'fail').length

      const baseStars = baselineStarsOverall !== null ? round1(baselineStarsOverall) : null
      const baseTokens =
        baselineTokensOverall !== null ? Math.round(baselineTokensOverall) : null
      const starDelta = baseStars !== null ? round1(avgStars - baseStars) : null
      const tokenDeltaPct =
        baseTokens && avgTok > 0
          ? Math.round(((avgTok - baseTokens) / baseTokens) * 100)
          : null

      let verdict: SkillVerdict = 'neutral'
      let explanation = ''
      if (!hasEvidence) {
        explanation = `Hiện mới có ${skillRuns.length} phiên dùng Skill này nhưng chưa có phiên nào được kiểm chứng (chưa chạy test hay DeepEval). Hãy bấm "Chấm DeepEval" trên các phiên bên dưới để có số liệu thật.`
      } else if (verifiedSkillRuns.length < 2) {
        explanation = `Mới có ${verifiedSkillRuns.length}/${skillRuns.length} phiên đã kiểm chứng — cần ít nhất 2 phiên đã kiểm chứng để kết luận Skill này hiệu quả hay tốn token.`
      } else if (starDelta !== null && starDelta >= 0.2) {
        verdict = 'effective'
        explanation = `Trong ${verifiedSkillRuns.length} phiên đã kiểm chứng, dùng Skill giúp đạt ${avgStars.toFixed(1)}★ (cao hơn +${starDelta.toFixed(1)}★ so với lúc không dùng Skill).`
      } else if (
        tokenDeltaPct !== null &&
        tokenDeltaPct >= 30 &&
        (starDelta === null || starDelta <= 0)
      ) {
        verdict = 'token_heavy'
        explanation = `Dùng Skill làm lượng token tăng +${tokenDeltaPct}% nhưng điểm trung bình (${avgStars.toFixed(1)}★) không cao hơn lúc không dùng (${baseStars?.toFixed(1) ?? '—'}★).`
      } else if (baseStars === null) {
        explanation = `Đạt ${avgStars.toFixed(1)}★ qua ${verifiedSkillRuns.length} phiên đã kiểm chứng (chưa có phiên không dùng Skill để đối chiếu).`
      } else {
        explanation = `Điểm trung bình khi dùng Skill (${avgStars.toFixed(1)}★) hiện tương đương lúc không dùng Skill (${baseStars.toFixed(1)}★).`
      }

      return {
        skill,
        usageCount: skillRuns.length,
        verifiedCount: verifiedSkillRuns.length,
        firstPassRateWithSkill,
        baselineFirstPassRate,
        testPassCount,
        testFailCount,
        avgDurationWithSkill,
        avgStarsWithSkill: avgStars,
        baselineStars: baseStars,
        baselineCount: noSkillPool.length,
        starDelta,
        avgTokensWithSkill: avgTok,
        baselineTokens: baseTokens,
        tokenDeltaPct,
        verdict,
        explanation,
        sampleRuns: skillRuns.slice(0, 5).map((r) => ({
          title: r.title,
          agent: r.agent,
          stars: r.finalScore
        }))
      }
    })
    .sort((a, b) => (b.starDelta ?? 0) - (a.starDelta ?? 0) || b.usageCount - a.usageCount)

  const effectiveSkills = skills.filter((s) => s.verdict === 'effective')
  const topSkill = effectiveSkills.length > 0 ? effectiveSkills[0].skill : skills[0]?.skill ?? null

  return {
    totalRuns,
    verifiedRuns,
    firstPassRate,
    leadingAgent,
    topSkill,
    activeAgentsCount: byAgent.size,
    runs: sortedRuns.slice(0, 100),
    matrix,
    skills,
    recommendations,
    lastSyncedAt: meta.lastSyncedAt,
    lastNotice: meta.lastNotice
  }
}
