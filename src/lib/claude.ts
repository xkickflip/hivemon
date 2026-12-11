/**
 * Live status for claude sessions, from Claude Code's own JSONL transcripts.
 *
 * Claude Code appends every session to
 * ~/.claude/projects/<munged-cwd>/<session-id>.jsonl as it streams:
 * `user` entries are prompts/tool results, `assistant` entries wrap the raw
 * API message (model, stop_reason, usage tokens). No telemetry needed —
 * we tail the transcript of each discovered claude process into its `pid:`
 * row. Parsing is pure; the I/O helpers are small and best-effort.
 */
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readdir, readlink, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { IDLE_AFTER_MS, type AgentSession, type AgentState } from './agents.js';

const execFileAsync = promisify(execFile);

export interface ClaudeSnapshot {
  state: AgentState;
  tokens: number;
  cost: number;
  model: string | null;
  lastEvent: string | null;
  /** timestamp of the last transcript entry (ms), for staleness */
  lastActivityAt: number;
  /** per-minute usage from the transcript's own timestamps, for history */
  buckets: UsageBucket[];
  /** stable id for this transcript (`claude:<session-id>`), set by
   *  fetchClaudeSnapshot — keys the usage history across restarts */
  key?: string;
}

/** Tokens and cost one model used in one minute (bucket = minute start, ms). */
export interface UsageBucket {
  bucket: number;
  model: string | null;
  tokens: number;
  cost: number;
}

export const MINUTE_MS = 60_000;

const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

/** Fold a transcript into one row snapshot. A turn that ended (`end_turn`)
 *  or a long-quiet file is idle; a prompt, tool result or mid-turn assistant
 *  entry within the idle window is working. Tokens sum each API message's
 *  usage once (cache included): Claude Code writes one line per content
 *  block, every line repeating the same message id and usage, so lines are
 *  deduplicated by message id (last line wins). Cost only when the file
 *  carries costUSD. Fed one line at a time, so large transcripts can be
 *  streamed instead of read into memory whole. */
export class TranscriptFolder {
  private model: string | null = null;
  private lastTs = 0;
  private last: 'prompt' | 'tool_result' | 'tool_use' | 'streaming' | 'turn_end' | null = null;
  /** message key → its usage, so repeated lines of one message count once */
  private usage = new Map<string, { ts: number; model: string | null; tokens: number; cost: number }>();
  private anon = 0;

  add(line: string): void {
    if (!line.trim()) return;
    let e: Record<string, any>;
    try { e = JSON.parse(line); } catch { return; }
    if (!e || typeof e !== 'object') return;
    const ts = Date.parse(e.timestamp ?? '');
    if (Number.isFinite(ts)) this.lastTs = Math.max(this.lastTs, ts);
    if (e.type === 'user') {
      const c = e.message?.content;
      const toolResult = Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result');
      this.last = toolResult ? 'tool_result' : 'prompt';
    } else if (e.type === 'assistant') {
      const m = e.message ?? {};
      if (typeof m.model === 'string') this.model = m.model;
      const u = m.usage ?? {};
      const t = num(u.input_tokens) + num(u.output_tokens)
        + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
      const c = num(e.costUSD);
      if (t > 0 || c > 0) {
        const key = typeof m.id === 'string' ? `${m.id}|${e.requestId ?? ''}` : `#${this.anon++}`;
        const prev = this.usage.get(key);
        this.usage.set(key, {
          ts: prev?.ts ?? (Number.isFinite(ts) ? ts : this.lastTs),
          model: typeof m.model === 'string' ? m.model : this.model,
          tokens: t,
          cost: c,
        });
      }
      const sr = m.stop_reason;
      this.last = sr === 'end_turn' || sr === 'stop_sequence' ? 'turn_end'
        : sr === 'tool_use' ? 'tool_use' : 'streaming';
    }
  }

  finish(nowMs = Date.now()): ClaudeSnapshot | null {
    if (!this.last) return null;
    let tokens = 0;
    let cost = 0;
    const byMinute = new Map<string, UsageBucket>();
    for (const u of this.usage.values()) {
      tokens += u.tokens;
      cost += u.cost;
      if (!(u.ts > 0)) continue;
      const bucket = Math.floor(u.ts / MINUTE_MS) * MINUTE_MS;
      const k = `${bucket}|${u.model ?? ''}`;
      const b = byMinute.get(k);
      if (b) { b.tokens += u.tokens; b.cost += u.cost; }
      else byMinute.set(k, { bucket, model: u.model, tokens: u.tokens, cost: u.cost });
    }
    const busy = this.last !== 'turn_end' && nowMs - this.lastTs <= IDLE_AFTER_MS;
    return {
      state: busy ? 'working' : 'idle',
      tokens,
      cost,
      model: this.model,
      lastEvent: busy ? (this.last === 'prompt' ? 'user_prompt' : this.last) : null,
      lastActivityAt: this.lastTs,
      buckets: [...byMinute.values()],
    };
  }
}

/** Parse a whole transcript held in memory (tests, small files). */
export function parseTranscript(text: string, nowMs = Date.now()): ClaudeSnapshot | null {
  const f = new TranscriptFolder();
  for (const line of text.split('\n')) f.add(line);
  return f.finish(nowMs);
}

/** Parse a transcript file line by line, never holding it whole — some
 *  transcripts run to 100 MB+. Null when unreadable or empty. */
export async function readTranscript(file: string, nowMs = Date.now()): Promise<ClaudeSnapshot | null> {
  const f = new TranscriptFolder();
  try {
    const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) f.add(line);
  } catch {
    return null;
  }
  return f.finish(nowMs);
}

/** Claude's projects dir (honours CLAUDE_CONFIG_DIR like claude itself). */
export const projectsDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'projects');

/** Project-dir names claude uses for a cwd: slashes → dashes (older) or
 *  every non-alphanumeric → dashes (newer). Try both. */
export const mungedDirs = (cwd: string): string[] =>
  [...new Set([cwd.replace(/\//g, '-'), cwd.replace(/[^a-zA-Z0-9]/g, '-')])];

/** Working directory of a live process: lsof on macOS, /proc on Linux. */
export async function processCwd(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
      const line = stdout.split('\n').find((l) => l.startsWith('n'));
      return line ? line.slice(1) : null;
    }
    return await readlink(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

/** Newest .jsonl transcript in the project dirs for this cwd, or null. */
export async function findTranscript(cwd: string, dir = projectsDir()): Promise<string | null> {
  let best: { file: string; mtimeMs: number } | null = null;
  for (const name of mungedDirs(cwd)) {
    let entries: string[];
    try { entries = await readdir(path.join(dir, name)); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(dir, name, f);
      try {
        const st = await stat(file);
        if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs };
      } catch { /* raced away */ }
    }
  }
  return best?.file ?? null;
}

export interface TranscriptCacheEntry {
  file: string;
  mtimeMs: number;
  size: number;
  snapshot: ClaudeSnapshot;
}

/** Snapshot for one claude process, re-parsing only when its transcript
 *  changed. Unreadable cwd/file → null (row keeps discovery state). */
export async function fetchClaudeSnapshot(
  pid: number,
  cache: Map<number, TranscriptCacheEntry>,
  nowMs = Date.now(),
  /** already looked up by the caller; saves a second lsof */
  knownCwd?: string | null
): Promise<ClaudeSnapshot | null> {
  const cwd = knownCwd ?? await processCwd(pid);
  if (!cwd) return null;
  const file = await findTranscript(cwd);
  if (!file) return null;
  const st = await stat(file).catch(() => null);
  if (!st) return null;
  const hit = cache.get(pid);
  let snapshot: ClaudeSnapshot;
  if (hit && hit.file === file && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    snapshot = hit.snapshot;
  } else {
    const parsed = await readTranscript(file, nowMs);
    if (!parsed) return null;
    snapshot = { ...parsed, key: `claude:${path.basename(file, '.jsonl')}` };
    cache.set(pid, { file, mtimeMs: st.mtimeMs, size: st.size, snapshot });
  }
  // a cached "working" goes stale between writes, same rule as telemetry
  if (snapshot.state === 'working' && nowMs - snapshot.lastActivityAt > IDLE_AFTER_MS) {
    return { ...snapshot, state: 'idle', lastEvent: null };
  }
  return snapshot;
}

/** Apply a transcript snapshot to the process-discovered row for this pid.
 *  Telemetry rows and other kinds are never touched. */
export function applyClaudeSnapshot(
  sessions: Map<string, AgentSession>,
  pid: number,
  snap: ClaudeSnapshot,
  nowMs = Date.now()
): void {
  const s = sessions.get(`pid:${pid}`);
  if (!s || s.kind !== 'claude') return;
  s.state = snap.state;
  s.tokens = snap.tokens;
  s.cost = snap.cost;
  if (snap.model) s.model = snap.model;
  s.lastEvent = snap.lastEvent;
  s.lastActivityAt = nowMs;
  if (snap.key) s.usage = { key: snap.key, buckets: snap.buckets };
}
