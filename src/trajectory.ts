import { isWriteToolName } from './classifier'
import type { TrajectorySummary } from './protocol'

export type ToolEventKind = 'read' | 'write' | 'verify' | 'other'

export type ToolEvent = {
  tool: string
  targetHash: string
  targetPath: string | null
  kind: ToolEventKind
  isEditExisting: boolean
  ok: boolean
  errorSignature: string | null
  ts: number
}

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'read',
  'grep',
  'glob',
  'ls',
  'cat',
  'search'
])

const EDIT_EXISTING_TOOL_NAMES = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'edit',
  'str_replace',
  'str_replace_editor',
  'notebookedit'
])

const SHELL_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'exec_command',
  'terminal',
  'command',
  'powershell',
  'pwsh'
])

const VERIFY_CMD_PATTERN =
  /\b(?:test|pytest|vitest|jest|mocha|tsc|typecheck|build|lint|eslint|check|validate|cargo\s+(?:test|check|build)|go\s+(?:test|vet|build)|dotnet\s+(?:test|build)|orca\s+plugin\s+(?:test|check|validate))\b/i

const TOOL_ERROR_PATTERN =
  /(?:\berror\s+TS\d{4}:|\berror\s+CS\d{4}:|\berror\[E\d{4}\]:|\bERR_ASSERTION\b|\bTraceback\s+\(most\s+recent|\bCommand\s+exited\s+with\s+code\s+[1-9]|\bExit\s+code:\s*[1-9]|\bSyntaxError:|\bTypeError:|\bReferenceError:|\bAssertionError\b|ℹ\s+fail\s+[1-9]\d*|\bBuild\s+FAILED\.|\bFAILED\b)/i

function unquoteJsonString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

function extractTargetPath(input: unknown): string | null {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{')) {
      try {
        return extractTargetPath(JSON.parse(trimmed))
      } catch {
        return null
      }
    }
    return null
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const rec = input as Record<string, unknown>
  const raw = rec.Path ?? rec.path ?? rec.file_path ?? rec.TargetFile ?? rec.target_file
  if (typeof raw !== 'string' || !raw.trim()) return null
  const clean = unquoteJsonString(raw)
  return clean ? clean.replace(/\\/g, '/').toLowerCase() : null
}

function extractCommandString(input: unknown): string | null {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{')) {
      try {
        return extractCommandString(JSON.parse(trimmed))
      } catch {
        return trimmed
      }
    }
    return trimmed || null
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const rec = input as Record<string, unknown>
  const raw = rec.CommandLine ?? rec.command ?? rec.cmd
  if (typeof raw !== 'string' || !raw.trim()) return null
  const clean = unquoteJsonString(raw)
  return clean || null
}

function stringifyOutput(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        if (typeof item === 'string') return item
        if (typeof item === 'object' && item !== null) {
          const rec = item as { text?: unknown; content?: unknown }
          if (typeof rec.text === 'string') return rec.text
          if (typeof rec.content === 'string') return rec.content
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (typeof output === 'object' && output !== null) {
    const rec = output as Record<string, unknown>
    if (typeof rec.error === 'string') return rec.error
    if (typeof rec.stderr === 'string' && rec.stderr.trim()) return rec.stderr
    if (typeof rec.output === 'string') return rec.output
    try {
      return JSON.stringify(rec)
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Extracts a normalized error signature from tool output so repeated identical errors are grouped.
 * Formula: Find first line matching failure patterns, strip volatile numbers/timestamps, bound to 90 chars.
 * Warning: Returns null when output shows no recognizable error signal.
 */
export function extractErrorSignature(outputText: string, explicitError = false): string | null {
  const clean = outputText.trim()
  if (!clean && !explicitError) return null

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (TOOL_ERROR_PATTERN.test(line)) {
      return line
        .replace(/\b\d{2,}ms\b/g, '<ms>')
        .replace(/:\d+:\d+/g, ':<line>')
        .replace(/\s+/g, ' ')
        .slice(0, 90)
        .toLowerCase()
    }
  }

  if (explicitError) {
    const first = clean.split(/\r?\n/).find((l) => l.trim().length > 0) ?? 'tool_error'
    return first.replace(/\s+/g, ' ').slice(0, 90).toLowerCase()
  }
  return null
}

/**
 * Classifies one observed tool call and its output into a compact ToolEvent for Trajectory Analysis.
 * Formula: Determine kind (read/write/verify/other), canonical targetHash, and ok/errorSignature status.
 * Warning: Pure function; safe on arbitrary JSON tool inputs and outputs.
 */
export function classifyToolEvent(params: {
  tool: string
  input?: unknown
  output?: unknown
  isError?: boolean
  ts?: number
}): ToolEvent {
  const toolNorm = (params.tool || 'unknown').trim().toLowerCase()
  const targetPath = extractTargetPath(params.input)
  const command = extractCommandString(params.input)

  let kind: ToolEventKind = 'other'
  if (isWriteToolName(toolNorm)) {
    kind = 'write'
  } else if (READ_TOOL_NAMES.has(toolNorm)) {
    kind = 'read'
  } else if (SHELL_TOOL_NAMES.has(toolNorm) && command && VERIFY_CMD_PATTERN.test(command)) {
    kind = 'verify'
  }

  const isEditExisting = EDIT_EXISTING_TOOL_NAMES.has(toolNorm)
  const targetKey = targetPath
    ? targetPath
    : command
      ? command.replace(/\s+/g, ' ').slice(0, 90).toLowerCase()
      : (() => {
          try {
            return JSON.stringify(params.input ?? {}).slice(0, 90)
          } catch {
            return ''
          }
        })()
  const targetHash = `${toolNorm}:${targetKey}`

  const outputText = stringifyOutput(params.output)
  const outputObj =
    typeof params.output === 'object' && params.output !== null && !Array.isArray(params.output)
      ? (params.output as Record<string, unknown>)
      : null
  const exitCodeFail =
    outputObj && typeof outputObj.exitCode === 'number' && outputObj.exitCode !== 0
  const explicitError = Boolean(params.isError || exitCodeFail || outputObj?.error)
  const errorSignature = extractErrorSignature(outputText, explicitError)
  const ok = !explicitError && errorSignature === null

  return {
    tool: toolNorm,
    targetHash,
    targetPath,
    kind,
    isEditExisting,
    ok,
    errorSignature,
    ts: params.ts ?? 0
  }
}

/**
 * Analyzes an ordered sequence of ToolEvents for error loops, oscillation cycles, tool correctness, and edit-verify order.
 * Formula: Detect A->A->A, A->B->A->B oscillations, repeated errorSignatures, edit-without-read, and edit-after-last-verify.
 * Warning: Never penalizes successful reads of distinct targets.
 */
export function analyzeTrajectory(events: readonly ToolEvent[]): TrajectorySummary {
  const totalToolCalls = events.length
  if (totalToolCalls === 0) {
    return {
      totalToolCalls: 0,
      successfulToolCalls: 0,
      failedToolCalls: 0,
      toolSuccessRate: null,
      errorLoopCount: 0,
      oscillationLoopCount: 0,
      repeatedErrorCount: 0,
      editedWithoutReadCount: 0,
      editedAfterLastVerify: false
    }
  }

  let failedToolCalls = 0
  let consecutiveLoops = 0
  let oscillationLoopCount = 0
  let repeatedErrorCount = 0
  let editedWithoutReadCount = 0

  const seenPaths = new Set<string>()
  const errorFreq = new Map<string, number>()

  let lastHash: string | null = null
  let consecutiveCount = 0
  let lastOscillationEndIdx = -1
  let lastWriteIdx = -1
  let lastVerifyIdx = -1

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev.ok) failedToolCalls += 1

    // 1. Track read/write/verify order for tool-correctness anti-patterns.
    if (ev.kind === 'read' && ev.targetPath) {
      seenPaths.add(ev.targetPath)
    } else if (ev.kind === 'write') {
      lastWriteIdx = i
      if (ev.isEditExisting && ev.targetPath && !seenPaths.has(ev.targetPath)) {
        editedWithoutReadCount += 1
      }
      if (ev.targetPath) seenPaths.add(ev.targetPath)
    } else if (ev.kind === 'verify') {
      lastVerifyIdx = i
    }

    // 2. Consecutive identical calls (A -> A -> A), skipping valid distinct reads.
    if (ev.targetHash === lastHash) {
      consecutiveCount += 1
      if (consecutiveCount >= 3 && (!ev.ok || ev.kind !== 'read')) {
        consecutiveLoops += 1
      }
    } else {
      lastHash = ev.targetHash
      consecutiveCount = 1
    }

    // 3. Oscillation loop detection (A -> B -> A -> B) where at least one step fails or retries write/verify.
    if (i >= 3 && i - 3 >= lastOscillationEndIdx) {
      const a1 = events[i - 3]
      const b1 = events[i - 2]
      const a2 = events[i - 1]
      const b2 = events[i]
      const isAlternating =
        a1.targetHash === a2.targetHash &&
        b1.targetHash === b2.targetHash &&
        a1.targetHash !== b1.targetHash
      const involvesFailureOrRetry =
        !a1.ok || !b1.ok || !a2.ok || !b2.ok || (a1.kind === 'write' && b1.kind === 'verify')
      if (isAlternating && involvesFailureOrRetry) {
        oscillationLoopCount += 1
        lastOscillationEndIdx = i
      }
    }

    // 4. Repeated identical errorSignature (>= 2 occurrences of same failure).
    if (!ev.ok && ev.errorSignature) {
      const count = (errorFreq.get(ev.errorSignature) ?? 0) + 1
      errorFreq.set(ev.errorSignature, count)
      if (count >= 2) {
        repeatedErrorCount += 1
      }
    }
  }

  const successfulToolCalls = totalToolCalls - failedToolCalls
  const toolSuccessRate = Math.round((successfulToolCalls / totalToolCalls) * 100) / 100
  const errorLoopCount = Math.max(consecutiveLoops + oscillationLoopCount, repeatedErrorCount)
  const editedAfterLastVerify = lastWriteIdx >= 0 && lastVerifyIdx >= 0 && lastWriteIdx > lastVerifyIdx

  return {
    totalToolCalls,
    successfulToolCalls,
    failedToolCalls,
    toolSuccessRate,
    errorLoopCount,
    oscillationLoopCount,
    repeatedErrorCount,
    editedWithoutReadCount,
    editedAfterLastVerify
  }
}

/**
 * Extracts and analyzes tool-call trajectory offline from Antigravity, Codex, or Claude JSONL transcripts.
 * Formula: Pair sequential tool calls with their subsequent tool_result/function_call_output and run analyzeTrajectory.
 * Warning: Safe on malformed JSONL lines; returns zeroed summary if no tool calls appear.
 */
export function extractTrajectoryFromTranscript(rawJsonl: string): TrajectorySummary {
  const events: ToolEvent[] = []
  const pendingCalls: { tool: string; input?: unknown; ts: number }[] = []
  let stepTs = 0

  const flushOne = (output?: unknown, isError?: boolean) => {
    const call = pendingCalls.shift()
    if (!call) return
    events.push(
      classifyToolEvent({
        tool: call.tool,
        input: call.input,
        output,
        isError,
        ts: call.ts
      })
    )
  }

  const flushAll = () => {
    while (pendingCalls.length > 0) {
      flushOne()
    }
  }

  for (const rawLine of rawJsonl.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    stepTs += 1
    try {
      const entry = JSON.parse(rawLine) as {
        type?: string
        status?: string
        exit_code?: number
        tool?: string
        name?: string
        input?: unknown
        arguments?: unknown
        output?: unknown
        result?: unknown
        error?: unknown
        is_error?: boolean
        content?: unknown
        tool_calls?: { name?: string; args?: unknown; arguments?: unknown; input?: unknown }[]
        message?: { content?: unknown }
        payload?: {
          type?: string
          name?: string
          arguments?: unknown
          input?: unknown
          output?: unknown
          content?: unknown
        }
      }

      // Antigravity structured transcript entries (`PLANNER_RESPONSE`, `GENERIC`, `USER_INPUT`, `SYSTEM_MESSAGE`)
      if (entry.type === 'USER_INPUT' || entry.type === 'SYSTEM_MESSAGE') {
        continue
      }
      if (entry.type === 'PLANNER_RESPONSE') {
        flushAll()
        if (Array.isArray(entry.tool_calls)) {
          for (const tc of entry.tool_calls) {
            if (!tc || typeof tc !== 'object') continue
            pendingCalls.push({
              tool: String(tc.name ?? 'tool'),
              input: tc.args ?? tc.arguments ?? tc.input,
              ts: stepTs
            })
          }
        }
        continue
      }
      if (entry.type === 'GENERIC') {
        const isErr =
          (typeof entry.exit_code === 'number' && entry.exit_code !== 0) ||
          entry.status === 'ERROR' ||
          entry.status === 'FAILED'
        flushOne(entry.content, isErr)
        continue
      }

      // Codex rollout entries
      if (entry.type === 'response_item' && entry.payload) {
        const p = entry.payload
        if (p.type === 'function_call' || p.type === 'custom_tool_call') {
          flushAll()
          pendingCalls.push({ tool: String(p.name ?? 'tool'), input: p.arguments ?? p.input, ts: stepTs })
          continue
        }
        if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
          flushOne(p.output, false)
          continue
        }
      }

      // Claude Code / structured content blocks
      const blocks = Array.isArray(entry.message?.content)
        ? entry.message.content
        : Array.isArray(entry.content)
          ? entry.content
          : null

      if (blocks) {
        for (const rawBlock of blocks) {
          if (typeof rawBlock !== 'object' || rawBlock === null) continue
          const block = rawBlock as {
            type?: unknown
            name?: unknown
            input?: unknown
            arguments?: unknown
            content?: unknown
            output?: unknown
            is_error?: unknown
          }
          if (block.type === 'tool_use' || block.type === 'function_call') {
            pendingCalls.push({
              tool: String(block.name ?? 'tool'),
              input: block.input ?? block.arguments,
              ts: stepTs
            })
          } else if (block.type === 'tool_result' || block.type === 'function_call_output') {
            flushOne(block.content ?? block.output, Boolean(block.is_error))
          }
        }
        continue
      }

      // Antigravity flat tool entries (legacy / custom)
      if (entry.tool || entry.name) {
        flushAll()
        const hasImmediateResult =
          entry.output !== undefined || entry.result !== undefined || entry.error !== undefined
        if (hasImmediateResult) {
          events.push(
            classifyToolEvent({
              tool: String(entry.tool ?? entry.name),
              input: entry.input ?? entry.arguments,
              output: entry.error ?? entry.output ?? entry.result,
              isError: Boolean(entry.is_error || entry.error),
              ts: stepTs
            })
          )
        } else {
          pendingCalls.push({
            tool: String(entry.tool ?? entry.name),
            input: entry.input ?? entry.arguments,
            ts: stepTs
          })
        }
      } else if (
        entry.output !== undefined ||
        entry.result !== undefined ||
        entry.error !== undefined
      ) {
        flushOne(entry.error ?? entry.output ?? entry.result, Boolean(entry.is_error || entry.error))
      }
    } catch {
      // Skip malformed line.
    }
  }

  flushAll()
  return analyzeTrajectory(events)
}
