import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {},
  populated: {
    storage: {
      'eval.runs.v1': [
        {
          id: 'run_demo_1',
          sessionId: 'sess_1',
          terminalId: 'term_1',
          agent: 'claude',
          workspaceId: 'ws_1',
          workspaceName: 'orca-vps-manager',
          title: 'Fix race condition in Redis lock',
          taskType: 'bugfix',
          skillsUsed: ['aiagent-test-crafting'],
          outcome: 'success',
          firstPass: true,
          reworkCount: 0,
          blockedCount: 0,
          toolCallCount: 8,
          loopCount: 0,
          durationMs: 210_000,
          totalTokens: 14_200,
          diffFiles: 2,
          diffInsertions: 42,
          diffDeletions: 18,
          testSignal: 'pass',
          autoScore: 4.8,
          finalScore: 4.8,
          userVote: 'up',
          reasons: ['Hoàn thành', 'Test pass', '0 loop'],
          startedAt: 1700000000000,
          finishedAt: 1700000210000
        },
        {
          id: 'run_demo_2',
          sessionId: 'sess_2',
          terminalId: 'term_2',
          agent: 'codex',
          workspaceId: 'ws_1',
          workspaceName: 'orca-vps-manager',
          title: 'Refactor worker storage helpers',
          taskType: 'refactor',
          skillsUsed: [],
          outcome: 'success',
          firstPass: true,
          reworkCount: 0,
          blockedCount: 0,
          toolCallCount: 5,
          loopCount: 0,
          durationMs: 165_000,
          totalTokens: 9_800,
          diffFiles: 3,
          diffInsertions: 85,
          diffDeletions: 92,
          testSignal: 'pass',
          autoScore: 4.6,
          finalScore: 4.6,
          userVote: null,
          reasons: ['Hoàn thành', 'Test pass', '0 loop'],
          startedAt: 1700001000000,
          finishedAt: 1700001165000
        }
      ]
    }
  }
})
