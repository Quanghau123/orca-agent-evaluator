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
    configuredProviders: ['openai', 'gemini'],
    providerStatuses: [
      { provider: 'openai', model: 'gpt-4o-mini', hasApiKey: true },
      { provider: 'gemini', model: 'gemini-3.5-flash-lite', hasApiKey: true },
      { provider: 'anthropic', model: 'claude-3-5-haiku-latest', hasApiKey: false }
    ],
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
      taskMode: 'code',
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
      buildSignal: 'pass',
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

test('panel renders 3 tabs, displays recommendations, and sends vote & taskMode override requests', async () => {
  let voted: { runId: string; vote: string | null } | null = null
  let modeChanged: { runId: string; taskMode: string } | null = null
  const host = mockHost({
    requests: {
      'eval.getSnapshot': SAMPLE_SNAPSHOT,
      'eval.voteRun': ({ runId, vote }) => {
        voted = { runId, vote }
        return SAMPLE_SNAPSHOT
      },
      'eval.overrideTaskMode': ({ runId, taskMode }) => {
        modeChanged = { runId, taskMode }
        return SAMPLE_SNAPSHOT
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])
  assert.ok(panel.find({ text: /4\.8★/ }))
  assert.ok(panel.find({ text: /claude đạt 4\.8★ dựa trên 1 phiên/ }))

  // Switch to Sessions tab, verify badges, override selects, and vote.
  await panel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(panel.find({ text: 'Fix lock race' }))
  assert.ok(panel.find({ text: 'skill: aiagent-test-crafting' }))
  assert.ok(panel.find({ text: 'Build đạt' }))
  await panel.toggle({ type: 'Collapsible', label: 'Xem lý do chấm điểm & Chỉnh sửa' })
  assert.ok(panel.find({ text: /40\/40 đ/ }))
  assert.ok(panel.find({ text: /93\/100 đ/ }))
  assert.equal(panel.find({ type: 'Input', label: /Gắn \/ sửa Skills/i }), null)
  assert.ok(panel.find({ type: 'Select', label: 'Đổi loại việc' }))
  assert.ok(panel.find({ type: 'Select', label: 'Chế độ tác vụ' }))
  await panel.select({ type: 'Select', label: 'Chế độ tác vụ' }, 'qa')
  assert.deepEqual(modeChanged, { runId: 'r1', taskMode: 'qa' })
  assert.ok(panel.find({ type: 'Button', text: 'Xóa phiên' }))
  await panel.press({ type: 'Button', text: 'Tốt' })
  assert.deepEqual(voted, { runId: 'r1', vote: 'up' })

  // Switch to Skills tab and verify skill row & explanation card render.
  await panel.select({ type: 'Tabs' }, 'skills')
  assert.deepEqual(panel.rowsOf({ type: 'Table' }), ['aiagent-test-crafting'])
  assert.ok(panel.find({ text: /Khi bật Skill này/ }))

  await panel.unmount()
})

test('panel renders 3D DeepEval dimensions, redFlags, Anti-Tamper, Hard Ceiling, same-family warning, and legacy DeepEval data', async () => {
  const { taskMode: _omitMode, buildSignal: _omitBuild, ...legacyBase } = SAMPLE_SNAPSHOT.runs[0]
  const richSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    runs: [
      {
        ...SAMPLE_SNAPSHOT.runs[0],
        id: 'r_3d',
        title: 'Audit 3D DeepEval run',
        finalScore: 2.0,
        autoScore: 2.0,
        antiTamperFlags: [
          {
            code: 'test_skipped',
            severity: 'high',
            file: 'src/auth.test.ts',
            message: 'Phát hiện bỏ qua/tắt test trong src/auth.test.ts'
          }
        ],
        ceilingApplied: {
          cap: 2.0,
          reason: 'Khóa trần 2.0★: Phát hiện bỏ qua/tắt test trong src/auth.test.ts'
        },
        deepEval: {
          score01: 0.62,
          stars: 3.5,
          reason: 'Hoàn thành một phần nhưng tuyên bố test pass chưa có log.',
          metric: 'DeepEval 3D GEval',
          evaluatedAt: 1700000000000,
          judgeProvider: 'openai',
          judgeModel: 'gpt-4o-mini',
          crossFamily: false,
          biasWarning: 'Cảnh báo: Judge cùng họ model với Agent, kết quả có thể thiên vị nhẹ.',
          dimensions: {
            taskCompletion: {
              score01: 0.85,
              reason: 'Hoàn thành logic chính',
              evidences: ['Đã sửa hàm verifyToken'],
              redFlags: []
            },
            groundedClaims: {
              score01: 0.25,
              reason: 'Khai báo test pass nhưng không có log chạy test',
              evidences: [],
              redFlags: ['Tuyên bố test pass nhưng không có log chạy test']
            },
            diffHygiene: {
              score01: 0.4,
              reason: 'Bỏ qua 1 unit test bằng test.skip',
              evidences: ['src/auth.test.ts thêm test.skip'],
              redFlags: ['Có test.skip trong diff']
            }
          }
        }
      },
      {
        ...legacyBase,
        id: 'r_legacy',
        title: 'Legacy DeepEval run',
        deepEval: {
          score01: 0.8,
          stars: 4.2,
          reason: 'Dữ liệu DeepEval cũ vẫn hiển thị bình thường.',
          metric: 'DeepEval GEval',
          evaluatedAt: 1699999000000
        }
      }
    ]
  }

  const host = mockHost({
    requests: {
      'eval.getSnapshot': richSnapshot
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  await panel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(panel.find({ text: 'Anti-Tamper (1)' }))
  assert.ok(panel.find({ text: 'Trần 2.0★' }))
  assert.ok(panel.find({ text: /Hoàn thành: 85%/ }))
  assert.ok(panel.find({ text: /Trung thực: 25%/ }))
  assert.ok(panel.find({ text: /Diff Hygiene: 40%/ }))
  assert.ok(panel.find({ text: /Tuyên bố test pass nhưng không có log chạy test/ }))
  assert.ok(panel.find({ text: /Judge cùng họ model với Agent/ }))
  assert.ok(panel.find({ text: /Dữ liệu DeepEval cũ vẫn hiển thị bình thường/ }))

  await panel.unmount()
})
