import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  type KeyValueItem,
  type PanelSetup
} from 'orca'
import {
  ALL_TASK_TYPES,
  TASK_TYPE_LABELS,
  type DeepEvalConfigStatus,
  type DeepEvalProvider,
  type EvalOutcome,
  type EvalSnapshot,
  type EvaluatedRun,
  type TaskType,
  type TestSignal,
  type UserVote
} from './protocol'

const snapshotAtom = atom<EvalSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyAtom = atom<boolean>(false)
const errorAtom = atom<string | null>(null)
const activeTabAtom = atom<'matrix' | 'sessions' | 'skills'>('matrix')
const advisorTaskAtom = atom<TaskType>('bugfix')
const agentFilterAtom = atom<string>('all')
const taskFilterAtom = atom<string>('all')
const projectFilterAtom = atom<string>('all')
const selectedAgentAtom = atom<string | null>(null)
const selectedSkillAtom = atom<string | null>(null)
const deepEvalProviderAtom = atom<DeepEvalProvider | null>(null)
const deepEvalModelAtom = atom<string>('')
const deepEvalKeyAtom = atom<string>('')

function formatDuration(ms: number): string {
  if (ms <= 0) return '—'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

function formatTokens(tokens: number): string {
  if (tokens <= 0) return '—'
  if (tokens >= 1000) return `${Math.round((tokens / 1000) * 10) / 10}k`
  return String(tokens)
}

function scoreTone(score: number | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (score === null) return 'neutral'
  if (score >= 4.3) return 'success'
  if (score >= 3.5) return 'warning'
  return 'danger'
}

function formatStarCell(avgStars: number | null, count: number): string {
  if (avgStars === null || count === 0) return '—'
  return `${avgStars.toFixed(1)}★ (${count})`
}

function confidenceBadge(run: EvaluatedRun): {
  label: string
  tone: 'success' | 'warning' | 'neutral'
} {
  const level = run.confidence ?? 'unverified'
  if (level === 'verified') {
    return {
      label: run.deepEval ? 'Đã chấm DeepEval' : 'Đã kiểm chứng (Test)',
      tone: 'success'
    }
  }
  if (level === 'partial') {
    return { label: 'Kiểm chứng một phần', tone: 'warning' }
  }
  return { label: 'Chưa kiểm chứng', tone: 'neutral' }
}

function formatOutcomeLabel(outcome: EvalOutcome): string {
  switch (outcome) {
    case 'success':
      return 'Hoàn thành'
    case 'failure':
      return 'Thất bại'
    case 'cancellation':
      return 'Bị hủy giữa chừng'
    case 'interruption':
      return 'Bị dừng giữa chừng'
    case 'unconfirmed':
      return 'Đồng bộ lịch sử'
    default:
      return 'Chưa rõ'
  }
}

function formatTestSignalLabel(signal: TestSignal): string {
  if (signal === 'pass') return 'Test đạt'
  if (signal === 'fail') return 'Test lỗi'
  return 'Chưa có log test'
}

function formatVoteLabel(vote: UserVote): string {
  if (vote === 'up') return '+0.5★ (Tốt)'
  if (vote === 'down') return '-0.8★ (Chưa ổn)'
  return 'Chưa đánh giá'
}

function buildDeepEvalAdjustments(run: EvaluatedRun): string {
  const parts: string[] = []
  if (run.testSignal === 'pass') parts.push('+0.2★ (Test đạt)')
  if (run.testSignal === 'fail') parts.push('-0.8★ (Test lỗi)')
  if (!run.firstPass && run.reworkCount > 0) {
    parts.push(`-${Math.min(1.0, run.reworkCount * 0.4).toFixed(1)}★ (Sửa lại ${run.reworkCount} lần)`)
  }
  if (run.loopCount > 0) {
    parts.push(`-${Math.min(0.6, run.loopCount * 0.2).toFixed(1)}★ (Lặp lệnh ${run.loopCount} lần)`)
  }
  return parts.length > 0 ? parts.join(' · ') : 'Không cộng/trừ thêm'
}

function renderScoreDetails(run: EvaluatedRun) {
  const level = run.confidence ?? 'unverified'
  const diffSummary = `+${run.diffInsertions}/-${run.diffDeletions} (${run.diffFiles} files)`

  if (run.deepEval) {
    const items: KeyValueItem[] = [
      {
        label: 'Điểm gốc DeepEval',
        value: `${run.deepEval.stars.toFixed(1)}★ (${run.deepEval.metric})`
      },
      { label: 'Điều chỉnh kỹ thuật', value: buildDeepEvalAdjustments(run) },
      { label: 'Đánh giá của bạn', value: formatVoteLabel(run.userVote) },
      {
        label: 'Điểm cuối cùng',
        value: run.userVote
          ? `${run.autoScore.toFixed(1)}★ → ${run.finalScore.toFixed(1)}★`
          : `${run.finalScore.toFixed(1)}★`,
        tone: scoreTone(run.finalScore)
      },
      { label: 'Code sửa', value: diffSummary }
    ]
    return <KeyValue label="Chi tiết lý do chấm điểm" items={items} />
  }

  if (level === 'unverified') {
    const items: KeyValueItem[] = [
      {
        label: 'Lý do giữ 3.0★',
        value: 'Chưa có log test, code sửa và chưa chấm DeepEval'
      },
      {
        label: 'Trạng thái / Test',
        value: `${formatOutcomeLabel(run.outcome)} · ${formatTestSignalLabel(run.testSignal)}`
      },
      { label: 'Code sửa', value: diffSummary },
      { label: 'Đánh giá của bạn', value: formatVoteLabel(run.userVote) }
    ]
    return (
      <Stack gap="xs">
        <Text size="xs" muted>
          Giữ mức trung tính 3.0★ để không làm lệch bảng xếp hạng. Bấm "Chấm DeepEval" hoặc
          "Tốt / Chưa ổn" ở trên để chấm chính thức.
        </Text>
        <KeyValue label="Chi tiết lý do chấm điểm" items={items} />
      </Stack>
    )
  }

  const b = run.breakdown
  const items: KeyValueItem[] = b
    ? [
        {
          label: 'Kết quả & Test',
          value: `${b.outcomePts}/40 đ (${formatOutcomeLabel(run.outcome)}, ${formatTestSignalLabel(run.testSignal)})`
        },
        {
          label: 'Gọn gàng (1-Pass)',
          value: `${b.cleanlinessPts}/25 đ (${run.firstPass ? 'Đúng lượt đầu' : `Sửa lại ${run.reworkCount} lần`}${run.loopCount > 0 ? `, lặp ${run.loopCount} lần` : ''})`
        },
        {
          label: 'Hiệu suất Token',
          value: `${b.tokenPts}/20 đ (${formatTokens(run.totalTokens)} tok · ${diffSummary})`
        },
        {
          label: 'Tốc độ & Trôi chảy',
          value: `${b.speedPts}/15 đ (${formatDuration(run.durationMs)}${run.blockedCount > 0 ? ` · kẹt ${run.blockedCount} lần` : ''})`
        },
        {
          label: 'Quy đổi tự động',
          value: `${b.total100}/100 đ → ${run.autoScore.toFixed(1)}★${level === 'partial' && run.autoScore >= 4.2 ? ' (trần 4.2★ do chưa có test/DeepEval)' : ''}`
        },
        {
          label: 'Điểm cuối cùng',
          value: `${run.finalScore.toFixed(1)}★ (${formatVoteLabel(run.userVote)})`,
          tone: scoreTone(run.finalScore)
        }
      ]
    : [
        {
          label: 'Trạng thái / Test',
          value: `${formatOutcomeLabel(run.outcome)} · ${formatTestSignalLabel(run.testSignal)}`
        },
        { label: 'Code sửa', value: diffSummary },
        {
          label: 'Điểm cuối cùng',
          value: `${run.finalScore.toFixed(1)}★ (${formatVoteLabel(run.userVote)})`,
          tone: scoreTone(run.finalScore)
        }
      ]

  return (
    <Stack gap="xs">
      <KeyValue label="Chi tiết lý do chấm điểm" items={items} />
      {run.reasons.length > 0 && (
        <Text size="xs" muted>
          Ghi chú: {run.reasons.join(' · ')}
        </Text>
      )}
    </Stack>
  )
}

async function runAction(action: () => Promise<EvalSnapshot>): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const next = await action()
    set(snapshotAtom, next)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

export const setup: PanelSetup = (ctx) => {
  const unsub = plugin.on('eval.snapshot', (snap) => {
    set(snapshotAtom, snap)
    set(loadingAtom, false)
  })
  ctx.subscriptions.push(unsub)

  void plugin
    .request('eval.getSnapshot')
    .then((snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
    })
    .catch((err) => {
      set(errorAtom, err instanceof Error ? err.message : String(err))
      set(loadingAtom, false)
    })
}

function renderMatrixTab(snap: EvalSnapshot) {
  const selectedTask = read(advisorTaskAtom)
  const selectedAgentName = read(selectedAgentAtom)
  const rec = snap.recommendations[selectedTask]

  const taskOptions = ALL_TASK_TYPES.map((t) => ({
    value: t,
    label: TASK_TYPE_LABELS[t]
  }))

  const matrixRows = snap.matrix.map((row) => ({
    key: row.agent,
    cells: {
      agent: `${row.agent} (${row.overallStars?.toFixed(1) ?? '—'}★)`,
      bugfix: formatStarCell(row.byTask.bugfix.avgStars, row.byTask.bugfix.count),
      feature: formatStarCell(row.byTask.feature.avgStars, row.byTask.feature.count),
      refactor: formatStarCell(row.byTask.refactor.avgStars, row.byTask.refactor.count),
      ui: formatStarCell(row.byTask.ui.avgStars, row.byTask.ui.count)
    }
  }))

  const selectedAgentRow =
    snap.matrix.find((m) => m.agent === selectedAgentName) ?? snap.matrix[0] ?? null

  return (
    <Stack gap="md">
      {snap.totalRuns > 0 && snap.verifiedRuns === 0 && (
        <Callout tone="warning" title="Dữ liệu hiện tại chưa được kiểm chứng">
          <Text size="xs">
            Các phiên lịch sử chưa có kết quả chạy test hoặc chấm DeepEval nên điểm đang giữ ở mức
            tạm 3.0★. Hãy chuyển sang tab Phiên chạy và bấm "Chấm sâu (DeepEval)" hoặc "Tốt / Chưa
            ổn" để có bảng xếp hạng chính xác.
          </Text>
        </Callout>
      )}

      <Callout
        tone={rec.recommendedAgent ? 'accent' : 'neutral'}
        title="Gợi ý chọn Agent cho việc sắp làm"
        icon="bot"
      >
        <Stack gap="sm">
          <Row justify="between" align="center" gap="sm" wrap>
            <Text size="sm" muted>
              Loại việc muốn giao:
            </Text>
            <Select
              label="Loại việc"
              labelHidden
              value={selectedTask}
              options={taskOptions}
              onChange={(v) => set(advisorTaskAtom, v as TaskType)}
            />
          </Row>
          {rec.recommendedAgent ? (
            <Row gap="xs" align="center" wrap>
              <Badge tone={scoreTone(rec.avgStars)}>
                {rec.recommendedAgent} · {rec.avgStars?.toFixed(1)}★
              </Badge>
              <Text size="sm">{rec.reason}</Text>
            </Row>
          ) : (
            <Text size="sm" muted>
              {rec.reason}
            </Text>
          )}
        </Stack>
      </Callout>

      <Grid columns={3} gap="sm">
        <Box border radius="md" padding="sm" background="card">
          <Stack gap="xs">
            <Text size="xs" muted>
              Đã kiểm chứng
            </Text>
            <Heading level={3}>
              {snap.verifiedRuns}/{snap.totalRuns}
            </Heading>
          </Stack>
        </Box>
        <Box border radius="md" padding="sm" background="card">
          <Stack gap="xs">
            <Text size="xs" muted>
              Làm đúng lượt đầu
            </Text>
            <Heading level={3}>
              {snap.firstPassRate !== null ? `${snap.firstPassRate}%` : '—'}
            </Heading>
          </Stack>
        </Box>
        <Box border radius="md" padding="sm" background="card">
          <Stack gap="xs">
            <Text size="xs" muted>
              Agent dẫn đầu
            </Text>
            <Heading level={3}>{snap.leadingAgent ?? '—'}</Heading>
          </Stack>
        </Box>
      </Grid>

      <Table
        label="Ma trận Agent theo loại việc"
        maxHeight="md"
        selectionMode="single"
        selected={selectedAgentRow ? [selectedAgentRow.agent] : []}
        emptyText="Chưa có dữ liệu chạy. Hãy đồng bộ lịch sử hoặc chạy 1 task agent."
        columns={[
          { key: 'agent', label: 'Agent', width: 'sm' },
          { key: 'bugfix', label: 'Bugfix', width: 'xs' },
          { key: 'feature', label: 'Feature', width: 'xs' },
          { key: 'refactor', label: 'Refactor', width: 'xs', hideBelow: 'sm' },
          { key: 'ui', label: 'UI', width: 'xs', hideBelow: 'sm' }
        ]}
        rows={matrixRows}
        onSelectionChange={({ keys }) => set(selectedAgentAtom, keys[0] ?? null)}
        onRowAction={({ key }) => set(selectedAgentAtom, key)}
      />

      {selectedAgentRow && (
        <Box border radius="md" padding="sm" background="card">
          <Stack gap="xs">
            <Row justify="between" align="center">
              <Text weight="semibold">
                {selectedAgentRow.agent} ({selectedAgentRow.overallStars?.toFixed(1) ?? '—'}★)
              </Text>
              <Badge tone={selectedAgentRow.verifiedRuns > 0 ? 'success' : 'neutral'}>
                {selectedAgentRow.verifiedRuns}/{selectedAgentRow.totalRuns} đã kiểm chứng
              </Badge>
            </Row>
            <Text size="xs">{selectedAgentRow.explanation}</Text>
            <KeyValue
              label="Số liệu thực tế"
              items={[
                { label: 'Đúng ngay lượt đầu', value: `${selectedAgentRow.firstPassRate ?? 0}%` },
                {
                  label: 'Thời gian TB',
                  value: formatDuration(selectedAgentRow.avgDurationMs ?? 0)
                },
                { label: 'Token TB', value: formatTokens(selectedAgentRow.avgTokens ?? 0) },
                {
                  label: 'Test đạt / lỗi',
                  value: `${selectedAgentRow.testPassCount} / ${selectedAgentRow.testFailCount}`
                }
              ]}
            />
          </Stack>
        </Box>
      )}
    </Stack>
  )
}

function renderDeepEvalSettings(status: DeepEvalConfigStatus | undefined, busy: boolean) {
  const provider = read(deepEvalProviderAtom) ?? status?.provider ?? 'openai'
  const model =
    read(deepEvalModelAtom) ||
    status?.model ||
    (provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini')
  const keyDraft = read(deepEvalKeyAtom)

  const title = status?.ready
    ? `DeepEval: Sẵn sàng (${status.provider} · ${status.model})`
    : 'Cài đặt DeepEval (Chấm điểm chuẩn xác bằng AI)'

  return (
    <Collapsible title={title} defaultOpen={!status?.ready}>
      <Stack gap="sm">
        <KeyValue
          label="Trạng thái môi trường"
          items={[
            {
              label: 'Python',
              value: status?.pythonAvailable ? status.pythonVersion ?? 'Đã cài' : 'Chưa tìm thấy'
            },
            {
              label: 'Thư viện deepeval',
              value: status?.deepevalInstalled ? 'Đã cài đặt' : 'Chưa cài (pip install deepeval)'
            },
            {
              label: 'API Key (OS Keyring)',
              value: status?.hasApiKey ? 'Đã lưu bảo mật' : 'Chưa nhập'
            }
          ]}
        />

        {!status?.deepevalInstalled && (
          <Stack gap="xs">
            <Text size="xs" muted>
              Bước 1: Mở Terminal và chạy lệnh sau để cài đặt DeepEval (chỉ cần làm 1 lần):
            </Text>
            <Code block>pip install deepeval</Code>
          </Stack>
        )}

        <Text size="xs" muted>
          Bước 2: Chọn nhà cung cấp &amp; dán API Key (lưu mã hóa trong Orca Keyring, không lưu ra
          file thường):
        </Text>

        <Collapsible title="Hướng dẫn lấy API Key & Tránh lỗi setup nhầm" defaultOpen={!status?.hasApiKey}>
          <Stack gap="xs">
            <Text size="xs" weight="semibold">
              Cách A — Dùng Google Gemini (khuyên dùng nếu muốn tiết kiệm):
            </Text>
            <Text size="xs" muted>
              1. Truy cập Google AI Studio (aistudio.google.com) và đăng nhập bằng tài khoản Google.
            </Text>
            <Text size="xs" muted>
              2. Chọn Get API key → Create API key → copy chuỗi key (bắt đầu bằng AIza... hoặc AQ....).
            </Text>
            <Text size="xs" muted>
              3. Chọn Provider "Google Gemini" và model "gemini-3.5-flash-lite" (tránh dùng gemini-2.5-flash vì tài khoản mới không còn được cấp).
            </Text>
            <Text size="xs" weight="semibold">
              Cách B — Dùng OpenAI:
            </Text>
            <Text size="xs" muted>
              Truy cập platform.openai.com/api-keys → Create new secret key → copy key (bắt đầu bằng sk-...) và chọn Provider "OpenAI" (gpt-4o-mini).
            </Text>
            <Text size="xs" weight="semibold">
              Lưu ý quan trọng cho người mới:
            </Text>
            <Text size="xs" muted>
              • Dán key xong nhớ bấm "Lưu cấu hình DeepEval" đến khi thấy "Đã lưu bảo mật" thì nút "Chấm DeepEval" mới bật sáng.
            </Text>
            <Text size="xs" muted>
              • Nếu lỡ để nhầm Provider, plugin vẫn tự nhận diện key AIza.../AQ.... sang Gemini và sk-... sang OpenAI khi bạn bấm Lưu.
            </Text>
          </Stack>
        </Collapsible>

        <Row gap="xs" wrap>
          <Select
            label="Provider"
            value={provider}
            options={[
              { value: 'openai', label: 'OpenAI (gpt-4o-mini)' },
              { value: 'gemini', label: 'Google Gemini (gemini-3.5-flash-lite)' }
            ]}
            disabled={busy}
            onChange={(v) => {
              const nextProv = v as DeepEvalProvider
              set(deepEvalProviderAtom, nextProv)
              set(
                deepEvalModelAtom,
                nextProv === 'gemini' ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini'
              )
            }}
          />
          <Input
            label="Model"
            value={model}
            disabled={busy}
            onChange={(v) => set(deepEvalModelAtom, v)}
          />
        </Row>

        <Input
          label="API Key"
          type="password"
          placeholder={
            status?.hasApiKey ? 'Đã có key (chỉ nhập nếu muốn đổi key mới)' : 'Dán API Key...'
          }
          value={keyDraft}
          disabled={busy}
          onChange={(v) => set(deepEvalKeyAtom, v)}
        />

        <Row justify="end">
          <Button
            size="xs"
            tone="accent"
            disabled={busy}
            onPress={() => {
              void runAction(async () => {
                const res = await plugin.request('eval.saveDeepEvalConfig', {
                  provider,
                  model,
                  apiKey: keyDraft || undefined
                })
                set(deepEvalKeyAtom, '')
                return res
              })
            }}
          >
            Lưu cấu hình DeepEval
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function renderRunCard(run: EvaluatedRun, busy: boolean, deepEvalReady: boolean) {
  const toggleVote = (target: 'up' | 'down') => {
    const nextVote: UserVote = run.userVote === target ? null : target
    void runAction(() => plugin.request('eval.voteRun', { runId: run.id, vote: nextVote }))
  }

  const conf = confidenceBadge(run)

  return (
    <Box key={run.id} border radius="md" padding="sm" background="card">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text weight="semibold" truncate>
            {run.title}
          </Text>
          <Badge tone={scoreTone(run.finalScore)}>{run.finalScore.toFixed(1)}★</Badge>
        </Row>

        <Row justify="between" align="center" gap="xs" wrap>
          <Text size="xs" muted>
            {run.agent} · {TASK_TYPE_LABELS[run.taskType]} · {formatDuration(run.durationMs)} ·{' '}
            {formatTokens(run.totalTokens)} tok
          </Text>
          <Row gap="xs">
            <Button
              size="xs"
              variant="outline"
              tone="accent"
              disabled={busy || !deepEvalReady}
              tooltip={
                deepEvalReady
                  ? 'Chấm sâu phiên này bằng DeepEval'
                  : 'Cài deepeval và nhập API Key ở trên để dùng'
              }
              onPress={() => {
                void runAction(() => plugin.request('eval.runDeepEval', { runId: run.id }))
              }}
            >
              Chấm DeepEval
            </Button>
            <Button
              size="xs"
              variant={run.userVote === 'up' ? 'solid' : 'outline'}
              tone={run.userVote === 'up' ? 'success' : 'neutral'}
              disabled={busy}
              onPress={() => toggleVote('up')}
            >
              Tốt
            </Button>
            <Button
              size="xs"
              variant={run.userVote === 'down' ? 'solid' : 'outline'}
              tone={run.userVote === 'down' ? 'danger' : 'neutral'}
              disabled={busy}
              onPress={() => toggleVote('down')}
            >
              Chưa ổn
            </Button>
          </Row>
        </Row>

        <Row gap="xs" wrap>
          <Badge tone={conf.tone}>{conf.label}</Badge>
          {run.reworkCount > 0 && (
            <Badge tone="danger">Phải sửa lại {run.reworkCount} lần</Badge>
          )}
          {run.testSignal !== 'unknown' && (
            <Badge tone={run.testSignal === 'pass' ? 'success' : 'danger'}>
              {run.testSignal === 'pass' ? 'Test đạt' : 'Test lỗi'}
            </Badge>
          )}
          {run.skillsUsed.map((sk) => (
            <Badge key={sk} tone="accent">
              skill: {sk}
            </Badge>
          ))}
        </Row>

        {run.deepEval && (
          <Callout tone="accent" title={`Nhận xét DeepEval (${run.deepEval.stars.toFixed(1)}★)`}>
            <Text size="xs">{run.deepEval.reason}</Text>
          </Callout>
        )}

        <Collapsible title="Xem lý do chấm điểm & Chỉnh sửa">
          <Stack gap="sm">
            {renderScoreDetails(run)}
            <Separator />
            <Stack gap="xs">
              <Text size="xs" weight="semibold">
                Chỉnh sửa phiên chạy
              </Text>
              <Row justify="between" align="center" gap="xs" wrap>
                <Select
                  label="Đổi loại việc"
                  value={run.taskType}
                  options={ALL_TASK_TYPES.map((t) => ({
                    value: t,
                    label: TASK_TYPE_LABELS[t]
                  }))}
                  disabled={busy}
                  onChange={(val) => {
                    void runAction(() =>
                      plugin.request('eval.overrideTaskType', {
                        runId: run.id,
                        taskType: val as TaskType
                      })
                    )
                  }}
                />
                <Button
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  disabled={busy}
                  onPress={() => {
                    void runAction(() => plugin.request('eval.deleteRun', { runId: run.id }))
                  }}
                >
                  Xóa phiên
                </Button>
              </Row>
            </Stack>
          </Stack>
        </Collapsible>
      </Stack>
    </Box>
  )
}

function renderSessionsTab(snap: EvalSnapshot, busy: boolean) {
  const agentFilter = read(agentFilterAtom)
  const taskFilter = read(taskFilterAtom)
  const projectFilter = read(projectFilterAtom)

  const uniqueAgents = Array.from(new Set(snap.runs.map((r) => r.agent))).sort()
  const uniqueProjects = Array.from(new Set(snap.runs.map((r) => r.workspaceName))).sort()
  const filtered = snap.runs.filter((r) => {
    if (projectFilter !== 'all' && r.workspaceName !== projectFilter) return false
    if (agentFilter !== 'all' && r.agent !== agentFilter) return false
    if (taskFilter !== 'all' && r.taskType !== taskFilter) return false
    return true
  })

  // Group filtered runs by project (workspaceName) for easier scanning.
  const groupedByProject = new Map<string, EvaluatedRun[]>()
  for (const run of filtered.slice(0, 60)) {
    const key = run.workspaceName || 'Workspace'
    const list = groupedByProject.get(key) ?? []
    list.push(run)
    groupedByProject.set(key, list)
  }
  const projectGroups = Array.from(groupedByProject.entries())
  const deepEvalReady = Boolean(snap.deepEvalStatus?.ready)

  return (
    <Stack gap="sm">
      {renderDeepEvalSettings(snap.deepEvalStatus, busy)}

      <Row gap="xs" wrap>
        <Select
          label="Lọc theo Project"
          labelHidden
          value={projectFilter}
          options={[
            { value: 'all', label: 'Tất cả Project' },
            ...uniqueProjects.map((p) => ({ value: p, label: p }))
          ]}
          onChange={(v) => set(projectFilterAtom, v)}
        />
        <Select
          label="Lọc theo Agent"
          labelHidden
          value={agentFilter}
          options={[
            { value: 'all', label: 'Tất cả Agent' },
            ...uniqueAgents.map((a) => ({ value: a, label: a }))
          ]}
          onChange={(v) => set(agentFilterAtom, v)}
        />
        <Select
          label="Lọc theo Loại việc"
          labelHidden
          value={taskFilter}
          options={[
            { value: 'all', label: 'Tất cả Loại việc' },
            ...ALL_TASK_TYPES.map((t) => ({ value: t, label: TASK_TYPE_LABELS[t] }))
          ]}
          onChange={(v) => set(taskFilterAtom, v)}
        />
      </Row>

      {filtered.length === 0 ? (
        <EmptyState
          title="Chưa có phiên chạy nào khớp bộ lọc"
          description="Bấm Đồng bộ lịch sử để nạp các session cũ hoặc chạy một prompt mới."
          icon="bar-chart-3"
        />
      ) : (
        <Stack gap="sm">
          {projectGroups.map(([projectName, projectRuns], idx) => {
            const verifiedInGroup = projectRuns.filter((r) => r.confidence === 'verified').length
            const groupTitle = `${projectName} (${projectRuns.length} phiên${verifiedInGroup > 0 ? ` · ${verifiedInGroup} đã kiểm chứng` : ''})`
            return (
              <Collapsible
                key={projectName}
                title={groupTitle}
                defaultOpen={idx === 0 || projectFilter !== 'all'}
              >
                <Stack gap="sm">
                  {projectRuns.map((run) => renderRunCard(run, busy, deepEvalReady))}
                </Stack>
              </Collapsible>
            )
          })}
        </Stack>
      )}
    </Stack>
  )
}

function renderSkillsTab(snap: EvalSnapshot) {
  const selectedSkillName = read(selectedSkillAtom)
  const rows = snap.skills.map((sk) => {
    const deltaText =
      sk.starDelta === null
        ? '—'
        : sk.starDelta >= 0
          ? `+${sk.starDelta.toFixed(1)}★`
          : `${sk.starDelta.toFixed(1)}★`
    const tokText =
      sk.tokenDeltaPct === null
        ? formatTokens(sk.avgTokensWithSkill)
        : sk.tokenDeltaPct >= 0
          ? `+${sk.tokenDeltaPct}%`
          : `${sk.tokenDeltaPct}%`
    const verdictText =
      sk.verdict === 'effective'
        ? 'Hiệu quả'
        : sk.verdict === 'token_heavy'
          ? 'Tốn token'
          : 'Trung tính'

    return {
      key: sk.skill,
      cells: {
        skill: sk.skill,
        count: sk.usageCount,
        stars: `${sk.avgStarsWithSkill.toFixed(1)}★`,
        delta: deltaText,
        tokens: tokText,
        verdict: verdictText
      }
    }
  })

  const selectedSkillRow =
    snap.skills.find((s) => s.skill === selectedSkillName) ?? snap.skills[0] ?? null

  return (
    <Stack gap="sm">
      <Text size="xs" muted>
        Bấm vào một dòng Skill để xem giải thích bằng ngôn ngữ dễ hiểu vì sao Skill đó được xếp
        hạng như vậy.
      </Text>
      <Table
        label="Thống kê hiệu quả Skill"
        maxHeight="md"
        selectionMode="single"
        selected={selectedSkillRow ? [selectedSkillRow.skill] : []}
        emptyText="Chưa ghi nhận lượt dùng Skill nào trong các phiên đã chấm."
        columns={[
          { key: 'skill', label: 'Skill', width: 'md' },
          { key: 'count', label: 'Lượt', width: 'xs' },
          { key: 'stars', label: 'Sao', width: 'xs' },
          { key: 'delta', label: '+/- Sao', width: 'xs', hideBelow: 'sm' },
          { key: 'tokens', label: 'Token', width: 'xs', hideBelow: 'sm' },
          { key: 'verdict', label: 'Đánh giá', width: 'sm' }
        ]}
        rows={rows}
        onSelectionChange={({ keys }) => set(selectedSkillAtom, keys[0] ?? null)}
        onRowAction={({ key }) => set(selectedSkillAtom, key)}
      />

      {selectedSkillRow && (
        <Box border radius="md" padding="sm" background="card">
          <Stack gap="xs">
            <Row justify="between" align="center" wrap>
              <Text weight="semibold">{selectedSkillRow.skill}</Text>
              <Badge
                tone={
                  selectedSkillRow.verdict === 'effective'
                    ? 'success'
                    : selectedSkillRow.verdict === 'token_heavy'
                      ? 'danger'
                      : 'neutral'
                }
              >
                {selectedSkillRow.verdict === 'effective'
                  ? 'Hiệu quả'
                  : selectedSkillRow.verdict === 'token_heavy'
                    ? 'Tốn token'
                    : 'Trung tính'}
              </Badge>
            </Row>
            <Text size="xs">{selectedSkillRow.explanation}</Text>
            <KeyValue
              label="Thông số chi tiết"
              items={[
                {
                  label: 'Phiên đã kiểm chứng',
                  value: `${selectedSkillRow.verifiedCount} / ${selectedSkillRow.usageCount} phiên (cần >= 2 để kết luận)`
                },
                {
                  label: 'Sao (Có Skill / Không Skill)',
                  value: `${selectedSkillRow.avgStarsWithSkill.toFixed(1)}★ (${selectedSkillRow.usageCount} phiên) vs ${selectedSkillRow.baselineStars !== null ? `${selectedSkillRow.baselineStars.toFixed(1)}★ (${selectedSkillRow.baselineCount} phiên)` : 'Chưa có mốc'}`
                },
                {
                  label: 'Đúng lượt đầu (1-Pass)',
                  value:
                    selectedSkillRow.firstPassRateWithSkill !== null
                      ? `${selectedSkillRow.firstPassRateWithSkill}% (không Skill: ${selectedSkillRow.baselineFirstPassRate ?? '—'}%)`
                      : '—'
                },
                {
                  label: 'Test đạt / lỗi',
                  value:
                    selectedSkillRow.testPassCount + selectedSkillRow.testFailCount > 0
                      ? `${selectedSkillRow.testPassCount} đạt · ${selectedSkillRow.testFailCount} lỗi`
                      : 'Chưa ghi nhận log test'
                },
                {
                  label: 'Thời gian TB / Token TB',
                  value: `${formatDuration(selectedSkillRow.avgDurationWithSkill ?? 0)} · ${formatTokens(selectedSkillRow.avgTokensWithSkill)} tok`
                }
              ]}
            />
            {selectedSkillRow.sampleRuns.length > 0 && (
              <Stack gap="xs">
                <Text size="xs" weight="medium">
                  Các phiên đã dùng Skill này:
                </Text>
                {selectedSkillRow.sampleRuns.map((sr, i) => (
                  <Text key={`${sr.title}_${i}`} size="xs" muted>
                    • [{sr.agent}] {sr.title} ({sr.stars.toFixed(1)}★)
                  </Text>
                ))}
              </Stack>
            )}
          </Stack>
        </Box>
      )}
    </Stack>
  )
}

export default function AgentEvaluatorPanel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const busy = read(busyAtom)
  const err = read(errorAtom)
  const activeTab = read(activeTabAtom)

  if (loading && !snap) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="Đang tải dữ liệu đánh giá Agent..." />
      </Stack>
    )
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Agent Evaluator</Heading>
          <Badge tone="accent">{snap?.totalRuns ?? 0} phiên</Badge>
        </Row>
        <Row gap="xs">
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={busy}
            onPress={() => void runAction(() => plugin.request('eval.syncSessions'))}
          >
            Đồng bộ lịch sử
          </Button>
          {(snap?.totalRuns ?? 0) > 0 && (
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              disabled={busy}
              onPress={() => void runAction(() => plugin.request('eval.clearAll'))}
            >
              Xóa hết
            </Button>
          )}
        </Row>
      </Row>

      {err && (
        <Callout tone="danger" title="Lỗi">
          <Text size="sm">{err}</Text>
        </Callout>
      )}

      {snap?.lastNotice && (
        <Text size="xs" muted>
          {snap.lastNotice}
        </Text>
      )}

      <Separator />

      {snap && (
        <Tabs
          label="Chế độ xem Agent Evaluator"
          value={activeTab}
          onChange={(v) => set(activeTabAtom, v as 'matrix' | 'sessions' | 'skills')}
        >
          <Tab value="matrix" label="Ma trận & Gợi ý" icon="bar-chart-3">
            {renderMatrixTab(snap)}
          </Tab>
          <Tab value="sessions" label="Phiên chạy" icon="activity">
            {renderSessionsTab(snap, busy)}
          </Tab>
          <Tab value="skills" label="Hiệu quả Skill" icon="zap">
            {renderSkillsTab(snap)}
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
