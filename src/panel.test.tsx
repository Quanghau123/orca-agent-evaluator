import { assert, mockHost, mount, test } from 'orca/testing'
import type { EvalSnapshot } from './protocol'
import * as panelModule from './panel'

const SAMPLE_SNAPSHOT: EvalSnapshot = {
  totalRuns: 2,
  verifiedRuns: 1,
  firstPassRate: 100,
  leadingAgent: 'claude',
  topSkill: 'aiagent-test-crafting',
  activeAgentsCount: 2,
  deepEvalStatus: {
    pythonAvailable: true,
    pythonVersion: 'Python 3.14.4',
    deepevalInstalled: true,
    provider: 'openai',
    model: 'gpt-4o-mini',
    hasApiKey: true,
    ready: true
  },
  lastSyncedAt: 1700000000000,
  lastNotice: null,
  runs: [
    {
      id: 'r1',
      sessionId: 's1',
      terminalId: 't1',
      agent: 'claude',
      workspaceId: 'w1',
      workspaceName: 'Repo',
      title: 'Fix lock race',
      taskType: 'bugfix',
      skillsUsed: ['aiagent-test-crafting'],
      outcome: 'success',
      firstPass: true,
      reworkCount: 0,
      blockedCount: 0,
      toolCallCount: 4,
      loopCount: 0,
      durationMs: 120_000,
      totalTokens: 10_000,
      diffFiles: 1,
      diffInsertions: 20,
      diffDeletions: 5,
      testSignal: 'pass',
      autoScore: 4.8,
      finalScore: 4.8,
      confidence: 'verified',
      userVote: null,
      breakdown: {
        outcomePts: 40,
        cleanlinessPts: 23,
        tokenPts: 15,
        speedPts: 15,
        total100: 93,
        voteDelta: 0
      },
      reasons: ['Agent hoàn thành phiên chạy', 'Test chạy đạt 100%'],
      startedAt: 1000,
      finishedAt: 121_000
    }
  ],
  matrix: [
    {
      agent: 'claude',
      totalRuns: 1,
      verifiedRuns: 1,
      overallStars: 4.8,
      firstPassRate: 100,
      avgDurationMs: 120_000,
      avgTokens: 10_000,
      testPassCount: 1,
      testFailCount: 0,
      reworkTotal: 0,
      explanation: 'claude đạt 4.8★ dựa trên 1 phiên có bằng chứng.',
      byTask: {
        bugfix: { count: 1, avgStars: 4.8, firstPassRate: 100, avgDurationMs: 120_000, avgTokens: 10_000 },
        feature: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        refactor: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        ui: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        review: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        ops: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null }
      }
    }
  ],
  skills: [
    {
      skill: 'aiagent-test-crafting',
      usageCount: 1,
      verifiedCount: 1,
      firstPassRateWithSkill: 100,
      baselineFirstPassRate: 80,
      testPassCount: 1,
      testFailCount: 0,
      avgDurationWithSkill: 120_000,
      avgStarsWithSkill: 4.8,
      baselineStars: 4.0,
      baselineCount: 1,
      starDelta: 0.8,
      avgTokensWithSkill: 10_000,
      baselineTokens: 9_000,
      tokenDeltaPct: 10,
      verdict: 'effective',
      explanation: 'Khi bật Skill này, kết quả cao hơn trung bình +0.8★ so với lúc không dùng Skill.',
      sampleRuns: [{ title: 'Fix lock race', agent: 'claude', stars: 4.8 }]
    }
  ],
  recommendations: {
    bugfix: {
      taskType: 'bugfix',
      recommendedAgent: 'claude',
      avgStars: 4.8,
      sampleCount: 1,
      firstPassRate: 100,
      avgDurationMs: 120_000,
      reason: '100% 1-pass · TB 2 phút (1 lượt)'
    },
    feature: { taskType: 'feature', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    refactor: { taskType: 'refactor', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    ui: { taskType: 'ui', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    review: { taskType: 'review', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    ops: { taskType: 'ops', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' }
  }
}

test('panel renders 3 tabs, displays recommendations, and sends vote requests', async () => {
  let voted: { runId: string; vote: string | null } | null = null
  const host = mockHost({
    requests: {
      'eval.getSnapshot': SAMPLE_SNAPSHOT,
      'eval.voteRun': ({ runId, vote }) => {
        voted = { runId, vote }
        return SAMPLE_SNAPSHOT
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])
  assert.ok(panel.find({ text: /4\.8★/ }))
  assert.ok(panel.find({ text: /claude đạt 4\.8★ dựa trên 1 phiên/ }))

  // Switch to Sessions tab, verify auto-detected skill badge, no manual skills input, and vote.
  await panel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(panel.find({ text: 'Fix lock race' }))
  assert.ok(panel.find({ text: 'skill: aiagent-test-crafting' }))
  await panel.toggle({ type: 'Collapsible', label: 'Xem lý do chấm điểm & Chỉnh sửa' })
  assert.ok(panel.find({ text: /40\/40 đ/ }))
  assert.ok(panel.find({ text: /93\/100 đ/ }))
  assert.equal(panel.find({ type: 'Input', label: /Gắn \/ sửa Skills/i }), null)
  assert.ok(panel.find({ type: 'Select', label: 'Đổi loại việc' }))
  assert.ok(panel.find({ type: 'Button', text: 'Xóa phiên' }))
  await panel.press({ type: 'Button', text: 'Tốt' })
  assert.deepEqual(voted, { runId: 'r1', vote: 'up' })

  // Switch to Skills tab and verify skill row & explanation card render.
  await panel.select({ type: 'Tabs' }, 'skills')
  assert.deepEqual(panel.rowsOf({ type: 'Table' }), ['aiagent-test-crafting'])
  assert.ok(panel.find({ text: /Khi bật Skill này/ }))

  await panel.unmount()
})
