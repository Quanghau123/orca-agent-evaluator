import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  extractSkillsFromTranscript,
  extractTokensFromTranscript,
  extractVerificationSignalsFromTranscript
} from './classifier'
import type { BuildSignal, TestSignal } from './protocol'

export type LocalTranscriptTelemetry = {
  skills: string[]
  totalTokens: number
  buildSignal: BuildSignal
  testSignal: TestSignal
  commandLogs: string
}

export type GitDiffStats = {
  files: number
  insertions: number
  deletions: number
}

export type GitChangedFile = {
  status: string
  path: string
  insertions: number
  deletions: number
}

export type GitBaseline = {
  sha: string | null
  dirtyFiles: string[]
  diffStats: GitDiffStats
}

export type GitAfterSnapshot = {
  afterSha: string | null
  diffFiles: number
  diffInsertions: number
  diffDeletions: number
  changedFiles: GitChangedFile[]
  patchExcerpt: string
}

const ZERO_STATS: GitDiffStats = { files: 0, insertions: 0, deletions: 0 }
const VALID_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/
const MAX_UNTRACKED_FILE_BYTES = 64 * 1024
const MAX_FULL_TRANSCRIPT_BYTES = 25 * 1024 * 1024

const IGNORED_PATCH_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/i,
  /(?:^|\/)(?:dist|build|out|coverage|node_modules|\.orca)\//i,
  /\.(?:min\.js|min\.css|map|snap|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|pdf|zip)$/i
]

function isNoisyPatchPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/')
  return IGNORED_PATCH_PATH_PATTERNS.some((re) => re.test(norm))
}

function getPatchPathPriority(filePath: string): number {
  const norm = filePath.replace(/\\/g, '/').toLowerCase()
  if (/(?:\.test\.|\.spec\.|tests?\/|__tests__\/|_test\.go$|tests?\.cs$|tests?\.java$|test_[^/]+\.py$)/.test(norm)) {
    return 0
  }
  if (/\.(?:ts|tsx|js|jsx|py|cs|go|rs|java|kt|rb|php|vue|svelte)$/.test(norm)) {
    return 1
  }
  return 2
}

function runGit(cwd: string, args: readonly string[], timeout = 3000): Promise<string | null> {
  const cleanPath = cwd.trim()
  if (!cleanPath) return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd: cleanPath,
        encoding: 'utf8',
        timeout,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(null)
          return
        }
        resolve(stdout)
      }
    )
  })
}

/**
 * Parses `git diff --shortstat` output into numeric file, insertion, and deletion counts.
 * Formula: Extract integer tokens preceding 'file(s) changed', 'insertion(s)', and 'deletion(s)'.
 * Warning: Returns zeros on empty or unrecognized output without throwing.
 */
export function parseGitShortStat(output: string): GitDiffStats {
  const clean = output.trim()
  if (!clean) return ZERO_STATS
  const filesMatch = /(\d+)\s+files?\s+changed/i.exec(clean)
  const insMatch = /(\d+)\s+insertions?\(\+\)/i.exec(clean)
  const delMatch = /(\d+)\s+deletions?\(-\)/i.exec(clean)
  return {
    files: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insMatch ? Number(insMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0
  }
}

/**
 * Computes diff delta between baseline and after stats without phantom dirty-workspace files.
 * Formula: Return 0 files when no files or lines changed; avoid `|| after.files` fallback bug.
 * Warning: Used as fallback when only shortstat metrics are available (e.g. mocked worker deps).
 */
export function computeDiffDeltaFromStats(
  baseline: GitDiffStats,
  after: GitDiffStats
): GitDiffStats {
  const insertions = Math.max(0, after.insertions - baseline.insertions)
  const deletions = Math.max(0, after.deletions - baseline.deletions)
  const fileDelta = Math.max(0, after.files - baseline.files)
  const files = fileDelta > 0 ? fileDelta : insertions > 0 || deletions > 0 ? 1 : 0
  return { files, insertions, deletions }
}

/**
 * Parses `git status --porcelain` lines into file path, status code, and untracked flag.
 * Formula: Slice 2-char XY status and unquote/normalize rename targets (`old -> new`).
 * Warning: Preserves spaces in paths and skips blank lines cleanly.
 */
export function parseGitPorcelain(
  output: string
): { status: string; path: string; untracked: boolean }[] {
  const entries: { status: string; path: string; untracked: boolean }[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    const status = rawLine.slice(0, 2)
    let filePath = rawLine.slice(3).trim()
    if (!filePath) continue
    const arrowIdx = filePath.indexOf(' -> ')
    if (arrowIdx >= 0) {
      filePath = filePath.slice(arrowIdx + 4).trim()
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1)
    }
    entries.push({
      status: status.trim() || 'M',
      path: filePath.replace(/\\/g, '/'),
      untracked: status === '??'
    })
  }
  return entries
}

/**
 * Parses `git diff --numstat` into per-file insertion and deletion counts.
 * Formula: Split tab-separated `<ins>\t<del>\t<path>` rows; treat binary `-` markers as 0.
 * Warning: Handles rename notation cleanly without throwing on binary files.
 */
export function parseGitNumStat(output: string): Map<string, { insertions: number; deletions: number }> {
  const map = new Map<string, { insertions: number; deletions: number }>()
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const ins = parts[0] === '-' ? 0 : Number(parts[0]) || 0
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0
    const path = parts.slice(2).join('\t').trim().replace(/\\/g, '/')
    if (path) {
      map.set(path, { insertions: ins, deletions: del })
    }
  }
  return map
}

/**
 * Parses `git diff --name-status` into file status and path records.
 * Formula: Extract leading status letter (`A`, `M`, `D`, `R`) and final destination path.
 * Warning: Returns an empty array on empty output.
 */
export function parseGitNameStatus(output: string): { status: string; path: string }[] {
  const rows: { status: string; path: string }[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const status = (parts[0] ?? 'M').trim().slice(0, 1) || 'M'
    const path = (parts[parts.length - 1] ?? '').trim().replace(/\\/g, '/')
    if (path) rows.push({ status, path })
  }
  return rows
}

/**
 * Builds a bounded unified diff excerpt prioritizing source and test files while skipping lockfiles/dist.
 * Formula: Split unified diff into `diff --git` sections, filter noisy paths, prioritize code/test, truncate cleanly.
 * Warning: Keeps excerpt strictly <= maxChars for fast storage and focused DeepEval grounding.
 */
export function buildBoundedPatchExcerpt(
  rawDiff: string,
  untrackedSnippets: readonly string[],
  maxChars = 6000
): string {
  const sections: { path: string; text: string; priority: number }[] = []

  if (rawDiff.trim()) {
    const chunks = rawDiff.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0)
    for (const chunk of chunks) {
      const headerMatch = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(chunk)
      const filePath = (headerMatch?.[2] ?? '').trim()
      if (filePath && isNoisyPatchPath(filePath)) continue
      sections.push({
        path: filePath,
        text: chunk.trimEnd(),
        priority: filePath ? getPatchPathPriority(filePath) : 2
      })
    }
  }

  for (const snippet of untrackedSnippets) {
    if (!snippet.trim()) continue
    const headerMatch = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(snippet)
    const filePath = (headerMatch?.[2] ?? '').trim()
    if (filePath && isNoisyPatchPath(filePath)) continue
    sections.push({
      path: filePath,
      text: snippet.trimEnd(),
      priority: filePath ? getPatchPathPriority(filePath) : 2
    })
  }

  sections.sort((a, b) => a.priority - b.priority)

  const parts: string[] = []
  let used = 0
  for (const sec of sections) {
    if (used >= maxChars) break
    const remaining = maxChars - used
    if (sec.text.length <= remaining) {
      parts.push(sec.text)
      used += sec.text.length + 1
    } else if (remaining > 180) {
      parts.push(`${sec.text.slice(0, remaining - 28)}\n... [patch truncated]`)
      used = maxChars
    }
  }
  return parts.join('\n')
}

/**
 * Reads working-tree diff summary for a workspace path using `git diff --shortstat HEAD`.
 * Formula: Spawn git directly with 2.5s timeout and no shell; fall back to zeros on failure.
 * Warning: Safe to run on non-git folders or detached worktrees; never modifies repository state.
 */
export function readGitDiffStats(workspacePath: string): Promise<GitDiffStats> {
  const cleanPath = workspacePath.trim()
  if (!cleanPath) return Promise.resolve(ZERO_STATS)

  return runGit(cleanPath, ['diff', '--shortstat', 'HEAD'], 2500).then((stdout) =>
    stdout ? parseGitShortStat(stdout) : ZERO_STATS
  )
}

/**
 * Captures HEAD SHA, already-dirty paths, and baseline shortstat before an agent run starts.
 * Formula: Record `rev-parse HEAD`, `status --porcelain -uall`, and `diff --shortstat HEAD` read-only.
 * Warning: Enables accurate diffing across in-session commits and avoids counting pre-existing dirty files.
 */
export async function captureGitBaseline(workspacePath: string): Promise<GitBaseline> {
  const cleanPath = workspacePath.trim()
  if (!cleanPath) {
    return { sha: null, dirtyFiles: [], diffStats: ZERO_STATS }
  }

  const [shaRaw, porcelainRaw, shortStatRaw] = await Promise.all([
    runGit(cleanPath, ['rev-parse', 'HEAD'], 2500),
    runGit(cleanPath, ['status', '--porcelain', '-uall'], 2500),
    runGit(cleanPath, ['diff', '--shortstat', 'HEAD'], 2500)
  ])

  const sha = shaRaw ? shaRaw.trim() || null : null
  const dirtyFiles = porcelainRaw ? parseGitPorcelain(porcelainRaw).map((e) => e.path) : []
  const diffStats = shortStatRaw ? parseGitShortStat(shortStatRaw) : ZERO_STATS
  return { sha, dirtyFiles, diffStats }
}

function readUntrackedFileSnippet(
  workspacePath: string,
  relPath: string
): { lines: number; snippet: string } {
  const fullPath = join(workspacePath, relPath)
  try {
    if (!existsSync(fullPath)) return { lines: 0, snippet: '' }
    const st = statSync(fullPath)
    if (!st.isFile() || st.size > MAX_UNTRACKED_FILE_BYTES) {
      return { lines: 0, snippet: '' }
    }
    const raw = readFileSync(fullPath, 'utf8')
    if (raw.includes('\u0000')) return { lines: 0, snippet: '' }
    const allLines = raw.split(/\r?\n/)
    const previewLines = allLines.slice(0, 60).map((l) => `+${l}`)
    const snippet = [
      `diff --git a/${relPath} b/${relPath}`,
      'new file',
      `+++ b/${relPath}`,
      ...previewLines
    ].join('\n')
    return { lines: allLines.length, snippet }
  } catch {
    return { lines: 0, snippet: '' }
  }
}

/**
 * Captures accurate post-run diff including in-session commits, new untracked files, and bounded patch excerpt.
 * Formula: Compare working tree against `baseline.sha` (capturing commits), subtract pre-existing untouched dirty files, and include new untracked files.
 * Warning: Never mutates repository state; safe on clean, dirty, or non-git workspaces.
 */
export async function captureGitAfterSnapshot(
  workspacePath: string,
  baseline: GitBaseline,
  maxPatchChars = 6000
): Promise<GitAfterSnapshot> {
  const empty: GitAfterSnapshot = {
    afterSha: null,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    changedFiles: [],
    patchExcerpt: ''
  }
  const cleanPath = workspacePath.trim()
  if (!cleanPath) return empty

  const diffRef = baseline.sha ?? 'HEAD'
  const [afterShaRaw, nameStatusRaw, numStatRaw, porcelainRaw] = await Promise.all([
    runGit(cleanPath, ['rev-parse', 'HEAD'], 2500),
    runGit(cleanPath, ['diff', '--name-status', diffRef], 3000),
    runGit(cleanPath, ['diff', '--numstat', diffRef], 3000),
    runGit(cleanPath, ['status', '--porcelain', '-uall'], 3000)
  ])

  const afterSha = afterShaRaw ? afterShaRaw.trim() || null : null
  const committedInSession = Boolean(baseline.sha && afterSha && baseline.sha !== afterSha)
  const baselineDirtySet = new Set(baseline.dirtyFiles)

  const nameStatusList = nameStatusRaw ? parseGitNameStatus(nameStatusRaw) : []
  const numStatMap = numStatRaw ? parseGitNumStat(numStatRaw) : new Map()
  const porcelainEntries = porcelainRaw ? parseGitPorcelain(porcelainRaw) : []

  const trackedAll: GitChangedFile[] = nameStatusList.map((item) => {
    const stat = numStatMap.get(item.path) ?? { insertions: 0, deletions: 0 }
    return {
      status: item.status,
      path: item.path,
      insertions: stat.insertions,
      deletions: stat.deletions
    }
  })

  const totalTrackedIns = trackedAll.reduce((sum, f) => sum + f.insertions, 0)
  const totalTrackedDel = trackedAll.reduce((sum, f) => sum + f.deletions, 0)

  // New untracked files created during this session (not already untracked at baseline).
  const newUntrackedEntries = porcelainEntries.filter(
    (e) => e.untracked && !baselineDirtySet.has(e.path)
  )
  const untrackedChanged: GitChangedFile[] = []
  const untrackedSnippets: string[] = []
  for (const entry of newUntrackedEntries.slice(0, 30)) {
    const info = readUntrackedFileSnippet(cleanPath, entry.path)
    untrackedChanged.push({
      status: 'A',
      path: entry.path,
      insertions: info.lines,
      deletions: 0
    })
    if (info.snippet && !isNoisyPatchPath(entry.path)) {
      untrackedSnippets.push(info.snippet)
    }
  }

  let effectiveTracked: GitChangedFile[]
  let diffInsertions: number
  let diffDeletions: number

  if (committedInSession || baselineDirtySet.size === 0) {
    effectiveTracked = trackedAll
    diffInsertions = totalTrackedIns
    diffDeletions = totalTrackedDel
  } else {
    const newlyChanged = trackedAll.filter((f) => !baselineDirtySet.has(f.path))
    const deltaIns = Math.max(0, totalTrackedIns - baseline.diffStats.insertions)
    const deltaDel = Math.max(0, totalTrackedDel - baseline.diffStats.deletions)

    if (newlyChanged.length === 0 && deltaIns === 0 && deltaDel === 0) {
      effectiveTracked = []
      diffInsertions = 0
      diffDeletions = 0
    } else if (newlyChanged.length === 0) {
      // Agent edited one or more pre-existing dirty files.
      effectiveTracked = trackedAll.filter((f) => baselineDirtySet.has(f.path))
      diffInsertions = deltaIns
      diffDeletions = deltaDel
    } else {
      effectiveTracked = newlyChanged
      diffInsertions = deltaIns > 0 ? deltaIns : newlyChanged.reduce((s, f) => s + f.insertions, 0)
      diffDeletions = deltaDel > 0 ? deltaDel : newlyChanged.reduce((s, f) => s + f.deletions, 0)
    }
  }

  const untrackedIns = untrackedChanged.reduce((s, f) => s + f.insertions, 0)
  const changedFiles = [...effectiveTracked, ...untrackedChanged]
  const diffFiles = changedFiles.length
  diffInsertions += untrackedIns

  let rawPatch = ''
  const patchPaths = effectiveTracked
    .map((f) => f.path)
    .filter((p) => !isNoisyPatchPath(p))
    .slice(0, 25)
  if (patchPaths.length > 0) {
    rawPatch = (await runGit(cleanPath, ['diff', '--unified=2', diffRef, '--', ...patchPaths], 3500)) ?? ''
  }

  const patchExcerpt = buildBoundedPatchExcerpt(rawPatch, untrackedSnippets, maxPatchChars)

  return {
    afterSha,
    diffFiles,
    diffInsertions,
    diffDeletions,
    changedFiles,
    patchExcerpt
  }
}

/**
 * Locates an Antigravity session transcript file on disk by sessionId.
 * Formula: Search Orca `agy-sessions/<profile>/brain/<sessionId>/.system_generated/logs/` for `transcript_full.jsonl` (when preferFull and <= 25 MB) or `transcript.jsonl`.
 * Warning: Validates sessionId syntax to prevent path traversal.
 */
export function findAntigravityTranscriptFile(
  sessionId: string,
  options?: { preferFull?: boolean }
): string | null {
  if (!VALID_SESSION_ID_PATTERN.test(sessionId)) return null

  const roots: string[] = []
  const appData = process.env.APPDATA
  if (appData) roots.push(join(appData, 'orca', 'agy-sessions'))
  const home = homedir()
  if (home) {
    roots.push(join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'))
    roots.push(join(home, '.config', 'orca', 'agy-sessions'))
  }

  for (const base of roots) {
    if (!existsSync(base)) continue
    try {
      for (const profile of readdirSync(base)) {
        const logsDir = join(base, profile, 'brain', sessionId, '.system_generated', 'logs')
        if (options?.preferFull) {
          const fullPath = join(logsDir, 'transcript_full.jsonl')
          if (existsSync(fullPath)) {
            try {
              if (statSync(fullPath).size <= MAX_FULL_TRANSCRIPT_BYTES) return fullPath
            } catch {
              // Fall back to compact transcript.
            }
          }
        }
        const transcriptPath = join(logsDir, 'transcript.jsonl')
        if (existsSync(transcriptPath)) return transcriptPath
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return null
}

/**
 * Locates a Codex rollout JSONL file under `~/.codex/sessions` or `~/.codex/archived_sessions` matching sessionId.
 * Formula: Breadth-first scan of active and archived Codex session directories for `.jsonl` filenames containing sessionId.
 * Warning: Validates sessionId syntax and ignores unreadable subdirectories.
 */
export function findCodexRolloutFile(sessionId: string): string | null {
  if (!VALID_SESSION_ID_PATTERN.test(sessionId)) return null
  const home = homedir()
  if (!home) return null

  const roots = [join(home, '.codex', 'sessions'), join(home, '.codex', 'archived_sessions')]
  for (const codexRoot of roots) {
    if (!existsSync(codexRoot)) continue
    const queue: string[] = [codexRoot]
    while (queue.length > 0) {
      const dir = queue.pop()!
      try {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry)
          if (entry.endsWith('.jsonl')) {
            if (entry.includes(sessionId)) return full
          } else if (!entry.includes('.')) {
            queue.push(full)
          }
        }
      } catch {
        // Ignore unreadable directories.
      }
    }
  }
  return null
}

/**
 * Locates a Claude Code transcript JSONL file under `~/.claude/projects` matching sessionId.
 * Formula: Scan `~/.claude/projects` subdirectories for `<sessionId>.jsonl` or matching `.jsonl` files.
 * Warning: Validates sessionId syntax and ignores unreadable subdirectories.
 */
export function findClaudeTranscriptFile(sessionId: string): string | null {
  if (!VALID_SESSION_ID_PATTERN.test(sessionId)) return null
  const home = homedir()
  if (!home) return null
  const claudeRoot = join(home, '.claude', 'projects')
  if (!existsSync(claudeRoot)) return null

  const queue: string[] = [claudeRoot]
  while (queue.length > 0) {
    const dir = queue.pop()!
    try {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (entry.endsWith('.jsonl')) {
          if (entry.includes(sessionId)) return full
        } else if (!entry.startsWith('.')) {
          try {
            if (statSync(full).isDirectory()) queue.push(full)
          } catch {
            // Ignore unreadable entry.
          }
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return null
}

/**
 * Reads structured telemetry (skills, totalTokens, buildSignal, testSignal, commandLogs) from a local transcript in one pass.
 * Formula: Locate Antigravity (preferring transcript_full.jsonl <= 25 MB), Codex, or Claude JSONL and extract all telemetry fields.
 * Warning: Returns null when no local transcript exists on disk; never mutates session files.
 */
export function readLocalTranscriptTelemetry(sessionId: string): LocalTranscriptTelemetry | null {
  const path =
    findAntigravityTranscriptFile(sessionId, { preferFull: true }) ??
    findCodexRolloutFile(sessionId) ??
    findClaudeTranscriptFile(sessionId)
  if (!path) return null
  try {
    const raw = readFileSync(path, 'utf8')
    const verification = extractVerificationSignalsFromTranscript(raw)
    return {
      skills: extractSkillsFromTranscript(raw),
      totalTokens: extractTokensFromTranscript(raw),
      buildSignal: verification.buildSignal,
      testSignal: verification.testSignal,
      commandLogs: verification.commandLogs
    }
  } catch {
    return null
  }
}

/**
 * Extracts skill names from local Orca/Antigravity, Codex, or Claude session transcript if present on disk.
 * Formula: Locate transcript JSONL across all 3 agent directories and extract genuinely read/invoked skills.
 * Warning: Never stores or returns conversation text; only returns deduplicated skill identifiers.
 */
export function readSkillsFromLocalSessionTranscript(sessionId: string): string[] {
  return readLocalTranscriptTelemetry(sessionId)?.skills ?? []
}

/**
 * Extracts total token usage from local Antigravity, Codex, or Claude session transcript if present on disk.
 * Formula: Delegate to readLocalTranscriptTelemetry and return totalTokens (0 when unavailable).
 * Warning: Read-only fallback when host `agent.listSessions` reports totalTokens = 0.
 */
export function readTokensFromLocalSessionTranscript(sessionId: string): number {
  return readLocalTranscriptTelemetry(sessionId)?.totalTokens ?? 0
}

/**
 * Extracts build/test verification signals and bounded command logs from a local session transcript.
 * Formula: Delegate to readLocalTranscriptTelemetry and return buildSignal, testSignal, and commandLogs.
 * Warning: Returns unknown signals cleanly when transcript is missing or ran no build/test commands.
 */
export function readVerificationSignalsFromLocalSessionTranscript(sessionId: string): {
  buildSignal: BuildSignal
  testSignal: TestSignal
  commandLogs: string
} {
  const tel = readLocalTranscriptTelemetry(sessionId)
  if (!tel) return { buildSignal: 'unknown', testSignal: 'unknown', commandLogs: '' }
  return {
    buildSignal: tel.buildSignal,
    testSignal: tel.testSignal,
    commandLogs: tel.commandLogs
  }
}

function unwrapCarryOverPrompt(text: string): string {
  let body = text.replace(/<\/?USER_REQUEST>/gi, '').trim()
  const taskMarkerIdx = body.lastIndexOf('=== TASK ===')
  if (taskMarkerIdx >= 0) {
    body = body.slice(taskMarkerIdx + '=== TASK ==='.length).trim()
  }
  const markers = [
    'Respond to the user’s message below.]',
    "Respond to the user's message below.]"
  ]
  let idx = -1
  for (const m of markers) {
    const pos = body.lastIndexOf(m)
    if (pos >= 0) {
      idx = Math.max(idx, pos + m.length)
    }
  }
  const clean = (idx >= 0 ? body.slice(idx) : body).replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > 72 ? `${clean.slice(0, 69)}...` : clean
}

function readAntigravityRealTitle(sessionId: string): string | null {
  const transcriptPath = findAntigravityTranscriptFile(sessionId)
  if (!transcriptPath) return null
  try {
    const raw = readFileSync(transcriptPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      const entry = JSON.parse(line) as {
        type?: string
        role?: string
        text?: string
        content?: string
        message?: { role?: string; content?: unknown }
      }
      const isAgyUser = entry.type === 'USER_INPUT'
      const role = entry.role ?? entry.message?.role ?? ''
      if (!isAgyUser && role !== 'user') continue
      const text =
        typeof entry.text === 'string'
          ? entry.text
          : typeof entry.content === 'string'
            ? entry.content
            : typeof entry.message?.content === 'string'
              ? entry.message.content
              : ''
      const unwrapped = unwrapCarryOverPrompt(text)
      if (unwrapped && !unwrapped.startsWith('[Conversation context carried over')) {
        return unwrapped
      }
    }
  } catch {
    // Ignore unreadable transcripts.
  }
  return null
}

/**
 * Extracts the real user prompt title from local Codex rollout or Antigravity transcript files.
 * Formula: Check Codex rollout JSONL first, then Antigravity transcript JSONL, unwrapping carry-over headers.
 * Warning: Returns null cleanly if no local transcript exists on disk.
 */
export function readCodexRealTitle(sessionId: string): string | null {
  const filePath = findCodexRolloutFile(sessionId)
  if (filePath) {
    try {
      const raw = readFileSync(filePath, 'utf8')
      const lines = raw.split(/\r?\n/)
      for (const line of lines) {
        if (!line.trim()) continue
        const parsed = JSON.parse(line) as {
          type?: string
          payload?: { role?: string; content?: { text?: string }[] }
        }
        if (parsed.type !== 'response_item' || parsed.payload?.role !== 'user') continue
        const text = (parsed.payload.content ?? [])
          .map((c) => (typeof c.text === 'string' ? c.text : ''))
          .join('\n')
          .trim()
        if (
          !text ||
          text.startsWith('<environment_context>') ||
          text.startsWith('# AGENTS.md instructions')
        ) {
          continue
        }
        const realPrompt = unwrapCarryOverPrompt(text)
        if (realPrompt) return realPrompt
      }
    } catch {
      // Ignore parse errors.
    }
  }
  return readAntigravityRealTitle(sessionId)
}
