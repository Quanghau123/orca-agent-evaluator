import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { extractSkillsFromTranscript } from './classifier'

export type GitDiffStats = {
  files: number
  insertions: number
  deletions: number
}

const ZERO_STATS: GitDiffStats = { files: 0, insertions: 0, deletions: 0 }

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
 * Reads working-tree diff summary for a workspace path using `git diff --shortstat HEAD`.
 * Formula: Spawn git directly with 2.5s timeout and no shell; fall back to zeros on failure.
 * Warning: Safe to run on non-git folders or detached worktrees; never modifies repository state.
 */
export function readGitDiffStats(workspacePath: string): Promise<GitDiffStats> {
  const cleanPath = workspacePath.trim()
  if (!cleanPath) return Promise.resolve(ZERO_STATS)

  return new Promise((resolve) => {
    execFile(
      'git',
      ['diff', '--shortstat', 'HEAD'],
      { cwd: cleanPath, encoding: 'utf8', timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(ZERO_STATS)
          return
        }
        resolve(parseGitShortStat(stdout))
      }
    )
  })
}

const VALID_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

/**
 * Extracts skill names from local Orca/Antigravity session transcript if present on disk.
 * Formula: Locate `agy-sessions/<profile>/brain/<sessionId>/.system_generated/logs/transcript.jsonl` and scan SKILL.md paths.
 * Warning: Never stores or returns conversation text; only returns deduplicated skill identifiers.
 */
export function readSkillsFromLocalSessionTranscript(sessionId: string): string[] {
  if (!VALID_SESSION_ID_PATTERN.test(sessionId)) return []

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
        const transcriptPath = join(
          base,
          profile,
          'brain',
          sessionId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        if (!existsSync(transcriptPath)) continue
        const raw = readFileSync(transcriptPath, 'utf8')
        return extractSkillsFromTranscript(raw)
      }
    } catch {
      // Ignore unreadable directories or transcripts.
    }
  }
  return []
}

function findCodexRolloutFile(sessionId: string): string | null {
  if (!VALID_SESSION_ID_PATTERN.test(sessionId)) return null
  const home = homedir()
  if (!home) return null
  const codexRoot = join(home, '.codex', 'sessions')
  if (!existsSync(codexRoot)) return null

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
  return null
}

function unwrapCarryOverPrompt(text: string): string {
  const markers = [
    'Respond to the user’s message below.]',
    "Respond to the user's message below.]"
  ]
  let idx = -1
  for (const m of markers) {
    const pos = text.lastIndexOf(m)
    if (pos >= 0) {
      idx = Math.max(idx, pos + m.length)
    }
  }
  const clean = (idx >= 0 ? text.slice(idx) : text).replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > 72 ? `${clean.slice(0, 69)}...` : clean
}

function readAntigravityRealTitle(sessionId: string): string | null {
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
        const transcriptPath = join(
          base,
          profile,
          'brain',
          sessionId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        if (!existsSync(transcriptPath)) continue
        const raw = readFileSync(transcriptPath, 'utf8')
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue
          const entry = JSON.parse(line) as {
            role?: string
            text?: string
            content?: string
            message?: { role?: string; content?: unknown }
          }
          const role = entry.role ?? entry.message?.role ?? ''
          if (role !== 'user') continue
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
      }
    } catch {
      // Ignore unreadable transcripts.
    }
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
