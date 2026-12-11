/**
 * Per-agent-session state, folded from Claude Code's OpenTelemetry export.
 *
 * The pattern (after Herdr's status sidebar and the OTel dashboards):
 * state first, numbers second. Events drive working/blocked/idle/done;
 * metric deltas (cost, tokens) are the secondary line on each row.
 * Pure logic — no React/Ink, no I/O — so it stays testable.
 */
import type { EventRecord, MetricPoint } from './otlp.js';
import type { ColorSlot } from './theme.js';
import type { Project } from './project.js';

export type AgentKind = 'claude' | 'opencode' | 'docent';
export type AgentState = 'working' | 'blocked' | 'idle' | 'done';

export interface AgentSession {
  id: string;
  kind: AgentKind;
  /** last-seen model, when reported */
  model: string | null;
  state: AgentState;
  /** total tokens this session (input + output + cache), from metric deltas */
  tokens: number;
  /** total cost in USD, from metric deltas */
  cost: number;
  /** working directory: the process cwd for discovered rows, the `cwd`
   *  resource attribute for telemetry rows (null when neither is known) */
  cwd: string | null;
  /** repo + branch the agent works in, resolved from cwd (or reported) */
  project?: Project | null;
  /** first telemetry seen (ms) */
  startedAt: number;
  /** last event or metric seen (ms) */
  lastActivityAt: number;
  /** last event name, for the row's activity hint */
  lastEvent: string | null;
  /** commits created this session (claude_code.commit.count telemetry) */
  commits: number;
  /** pull requests created this session (claude_code.pull_request.count) */
  prs: number;
  /** timestamped usage read from the session's own record (Claude
   *  transcripts). When set, usage history is stored from these buckets
   *  (idempotent) instead of from tokens/cost deltas. */
  usage?: { key: string; buckets: import('./claude.js').UsageBucket[] };
}

/** no signal for this long → idle (events export every ~5s by default) */
export const IDLE_AFTER_MS = 30_000;
/** idle for this long → done (session probably ended) */
export const DONE_AFTER_MS = 10 * 60_000;
/** drop sessions with no signal for this long */
export const PRUNE_AFTER_MS = 60 * 60_000;

const sessionId = (attrs: Record<string, string>): string =>
  attrs['session.id'] || attrs['ccr.session.id'] || 'unknown';

/** Metric/event name prefixes hivemon understands; Docent mirrors Claude
 *  Code's names under its own prefix (`docent.token.usage`, …). */
const PREFIXES = ['claude_code.', 'docent.'] as const;

/** The name without its agent prefix (`token.usage`), or null when the name
 *  isn't one of ours. */
export function telemetryName(name: string): string | null {
  const prefix = PREFIXES.find((p) => name.startsWith(p));
  return prefix ? name.slice(prefix.length) : null;
}

const kindOf = (attrs: Record<string, string>): AgentKind => {
  const svc = attrs['service.name'] ?? '';
  if (svc.includes('opencode')) return 'opencode';
  if (svc.includes('docent')) return 'docent';
  return 'claude';
};

/** Fold metric deltas into the per-session totals. Cumulative sums are
 *  tracked per session+metric+attribute-set and converted to deltas. */
export function applyMetrics(
  sessions: Map<string, AgentSession>,
  points: MetricPoint[],
  cumulativeSeen: Map<string, number>,
  nowMs = Date.now()
): void {
  for (const p of points) {
    const name = telemetryName(p.name);
    if (name == null) continue;
    const id = sessionId(p.attrs);
    const s = ensure(sessions, id, p.attrs, nowMs);
    let delta = p.value;
    if (p.cumulative) {
      const key = `${id}|${p.name}|${JSON.stringify(p.attrs)}`;
      const prev = cumulativeSeen.get(key) ?? 0;
      delta = Math.max(0, p.value - prev);
      cumulativeSeen.set(key, p.value);
    }
    switch (name) {
      case 'cost.usage':
        s.cost += delta;
        break;
      case 'token.usage':
        s.tokens += delta;
        break;
      case 'commit.count':
        s.commits += delta;
        break;
      case 'pull_request.count':
        s.prs += delta;
        break;
    }
    if (p.attrs['model']) s.model = p.attrs['model'];
    s.lastActivityAt = Math.max(s.lastActivityAt, nowMs);
    if (s.state === 'idle' || s.state === 'done') s.state = 'working';
  }
}

/** Fold events into state transitions (working / blocked) and identity. */
export function applyEvents(sessions: Map<string, AgentSession>, events: EventRecord[]): void {
  for (const e of events) {
    const name = telemetryName(e.name);
    if (name == null) continue;
    const id = sessionId(e.attrs);
    const s = ensure(sessions, id, e.attrs, e.timeMs);
    s.lastActivityAt = Math.max(s.lastActivityAt, e.timeMs);
    s.lastEvent = name;
    if (e.attrs['model']) s.model = e.attrs['model'];
    switch (name) {
      case 'user_prompt':
      case 'api_request':
      case 'tool_result':
        s.state = 'working';
        break;
      case 'api_error':
        // an errored turn is waiting on the user to retry
        s.state = 'blocked';
        break;
      case 'tool_decision':
        if (e.attrs['decision'] === 'reject' || e.attrs['source'] === 'user_reject') s.state = 'blocked';
        break;
    }
  }
}

function ensure(
  sessions: Map<string, AgentSession>,
  id: string,
  attrs: Record<string, string>,
  nowMs: number
): AgentSession {
  let s = sessions.get(id);
  if (!s) {
    s = {
      id,
      kind: kindOf(attrs),
      model: attrs['model'] ?? null,
      state: 'working',
      tokens: 0,
      cost: 0,
      cwd: attrs['cwd'] ?? null,
      // OTEL_RESOURCE_ATTRIBUTES may name the repo outright; a cwd gets
      // resolved from the .git files by the scan instead
      project: attrs['vcs.repository.name']
        ? { repo: attrs['vcs.repository.name'], branch: attrs['vcs.ref.head.name'] ?? null }
        : null,
      startedAt: nowMs,
      lastActivityAt: nowMs,
      lastEvent: null,
      commits: 0,
      prs: 0,
    };
    sessions.set(id, s);
  }
  return s;
}

/** Apply staleness timeouts and drop long-gone sessions (call ~1/s). */
export function tickStates(sessions: Map<string, AgentSession>, nowMs = Date.now()): void {
  for (const [id, s] of sessions) {
    const quiet = nowMs - s.lastActivityAt;
    if (quiet > PRUNE_AFTER_MS) {
      sessions.delete(id);
      continue;
    }
    if (s.state === 'working' && quiet > IDLE_AFTER_MS) s.state = 'idle';
    if (s.state === 'idle' && quiet > DONE_AFTER_MS) s.state = 'done';
  }
}

/** A local process, as reported by systeminformation. */
export interface AgentProc {
  pid: number;
  name: string;
  command?: string;
  /** arguments — si truncates `command` on macOS, the flags live here */
  params?: string;
  parentPid?: number;
  /** process exports telemetry: its telemetry row represents it, not a pid row */
  exportsTelemetry?: boolean;
}

/** Which agent a process is, or null. Helper processes are not sessions:
 *  Claude's browser bridge, docent's serve daemon and module workers. */
export const procKind = (p: AgentProc): AgentKind | null => {
  const cmd = `${p.command ?? ''} ${p.params ?? ''}`.toLowerCase();
  if (cmd.includes('--chrome-native-host')) return null;
  if (cmd.includes('__agent-serve') || /-m\s+smartloop\./.test(cmd)) return null;
  const name = p.name.toLowerCase();
  for (const kind of ['claude', 'docent', 'opencode'] as const) {
    if (name === kind || new RegExp(`(^|[\\s/])${kind}(\\s|$)`).test(cmd)) return kind;
  }
  return null;
};

/** Proactively list running agent processes, even when they export no
 *  telemetry or sit idle between turns. Discovered rows use `pid:<pid>`
 *  ids so they never collide with telemetry session ids; they stay idle
 *  while the process lives and disappear when it exits. */
export function discoverAgents(
  sessions: Map<string, AgentSession>,
  procs: AgentProc[],
  nowMs = Date.now()
): void {
  const kinds = new Map<number, AgentKind>();
  const parents = new Map<number, number>();
  for (const p of procs) {
    parents.set(p.pid, p.parentPid ?? 0);
    const k = procKind(p);
    if (k) kinds.set(p.pid, k);
  }
  // an agent process nested under another agent of the same kind is a
  // wrapper/worker of that session, not a session of its own
  const nested = (pid: number, kind: AgentKind): boolean => {
    const seen = new Set<number>();
    let cur = parents.get(pid) ?? 0;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (kinds.get(cur) === kind) return true;
      cur = parents.get(cur) ?? 0;
    }
    return false;
  };
  const alive = new Set<string>();
  for (const p of procs) {
    const kind = kinds.get(p.pid);
    if (!kind) continue;
    if (p.exportsTelemetry) continue; // its telemetry row represents it
    if (nested(p.pid, kind)) continue;
    const id = `pid:${p.pid}`;
    alive.add(id);
    const s = sessions.get(id);
    if (s) {
      s.lastActivityAt = nowMs; // still running: keep it listed, never "done"
    } else {
      sessions.set(id, {
        id,
        kind,
        model: null,
        state: 'idle',
        tokens: 0,
        cost: 0,
        cwd: null,
        startedAt: nowMs,
        lastActivityAt: nowMs,
        lastEvent: null,
        commits: 0,
        prs: 0,
      });
    }
  }
  for (const id of sessions.keys()) {
    if (id.startsWith('pid:') && !alive.has(id)) sessions.delete(id);
  }
}

/** Sessions ordered for display: needs-you first, then working, then quiet. */
export function sortSessions(sessions: Map<string, AgentSession>): AgentSession[] {
  const rank: Record<AgentState, number> = { blocked: 0, working: 1, idle: 2, done: 3 };
  return [...sessions.values()].sort(
    (a, b) => rank[a.state] - rank[b.state] || b.lastActivityAt - a.lastActivityAt
  );
}

/** Status glyph per state — hive markers, so the rows speak the same
 *  language as the session hive above them: filled working, hollow idle. */
export const STATE_GLYPH: Record<AgentState, string> = {
  working: '⬢',
  idle: '⬡',
  done: '✓',
  blocked: '!',
};

/** Semantic colour slot per state (mono themes collapse them like everything else). */
export const STATE_SLOT: Record<AgentState, ColorSlot> = {
  working: 'ok',
  idle: 'muted',
  done: 'accent',
  blocked: 'warn',
};

/** Semantic colour slot per agent kind: every known tool gets its own colour
 *  (mono themes collapse them like everything else). */
export const KIND_SLOT: Record<AgentKind, ColorSlot> = {
  claude: 'claude',
  docent: 'docent',
  opencode: 'opencode',
};

/** One hive node per session: working agents light up filled in their kind
 *  colour, blocked ones in warn; quiet sessions stay hollow and muted.
 *  Ordered like the rows (sortSessions), so node N is row N. */
export interface AgentHiveCell {
  kind: AgentKind;
  state: AgentState;
  glyph: string;
  slot: ColorSlot;
}

export function sessionHive(sessions: Map<string, AgentSession>): AgentHiveCell[] {
  return sortSessions(sessions).map((s) => {
    const lit = s.state === 'working' || s.state === 'blocked';
    return {
      kind: s.kind,
      state: s.state,
      glyph: lit ? '⬢' : '⬡',
      slot: s.state === 'working' ? KIND_SLOT[s.kind] : s.state === 'blocked' ? 'warn' : 'muted',
    };
  });
}

/** Column widths for the Agents tile rows. glyph(2) + kind(8) + id(9) +
 *  state(8) + tokens(7) plus separators take 36 of the inner width; MODEL,
 *  REPO and BRANCH share the rest. MODEL is short and stays 12 while the
 *  others show. REPO is sized to the longest repo on screen (`repoLen`,
 *  4–16). BRANCH takes what's left, up to 30. As the tile narrows BRANCH
 *  shrinks, then hides; then REPO hides and MODEL gets the room back. */
export const BRANCH_MIN_W = 8;
export const REPO_MIN_W = 6;
export function agentColumns(inner: number, repoLen: number): { modelW: number; repoW: number; branchW: number } {
  const avail = inner - 36;
  const modelW = 12;
  const rest = avail - modelW - 1; // room for REPO (+ BRANCH), with their separators
  const repoW = Math.max(4, Math.min(16, repoLen));
  const branchW = Math.min(30, rest - repoW - 2);
  if (branchW >= BRANCH_MIN_W) return { modelW, repoW, branchW };
  if (rest - 1 >= REPO_MIN_W) return { modelW, repoW: Math.min(repoW, rest - 1), branchW: 0 };
  return { modelW: Math.max(6, Math.min(32, avail)), repoW: 0, branchW: 0 };
}

/** Compact token count: 1234 → 1.2k, 2_500_000 → 2.5M */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) n = 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

/** Agent kinds that report a cost. Docent keeps pricing inside its framework
 *  and opencode sends none, so their usage has no cost to show. */
export const PRICED_KINDS: readonly AgentKind[] = ['claude'];

export function fmtCost(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) usd = 0;
  return `$${usd.toFixed(2)}`;
}

/** A session id cut to the 8-wide SESSION column, keeping the part that tells
 *  sessions apart: a UUID's random head (claude), a pid row's whole pid, or
 *  the tail of an id whose head is shared. Docent's `cli-<nanos>-<pid>` ids
 *  all start `cli-1796…` for days at a time, so their pid tail is shown. */
export function shortId(id: string): string {
  if (id.startsWith('pid:')) {
    const pid = id.slice(4);
    return pid.length <= 6 ? `p:${pid}` : pid.slice(-8);
  }
  if (id.length <= 8) return id;
  if (/^[0-9a-f]{8}/i.test(id)) return id.slice(0, 8);
  const tail = id.slice(id.lastIndexOf('-') + 1);
  return '…' + tail.slice(-7);
}

/** Compact model name for the row: strip provider prefix, the claude- brand
 *  and snapshot dates, compact versions. claude-sonnet-4-5-20250929 →
 *  sonnet-4.5, claude-3-5-haiku-20241022 → haiku-3.5,
 *  anthropic/claude-opus-4-5 → opus-4.5. Non-claude names keep their shape
 *  (gpt-5.1-codex stays gpt-5.1-codex). */
export function shortModel(model: string): string {
  let m = model.trim();
  if (!m) return m;
  // provider prefix (opencode-style ids): anthropic/claude-… → claude-…
  const slash = m.lastIndexOf('/');
  if (slash >= 0) m = m.slice(slash + 1);
  // snapshot suffixes: -20251101, @20250929, -2025-11-01, -latest
  m = m
    .replace(/[-@]20\d{6}$/, '')
    .replace(/-20\d{2}-\d{2}-\d{2}$/, '')
    .replace(/-latest$/, '');
  m = m.replace(/^claude[-_]/, '');
  // older naming puts the version first: 3-5-haiku → haiku-3-5
  const pre = m.match(/^(\d+(?:-\d+)*)-(opus|sonnet|haiku)(.*)$/);
  if (pre) m = `${pre[2]}-${pre[1]}${pre[3]}`;
  // numeric version parts join with dots: sonnet-4-5 → sonnet-4.5
  return m.replace(/(\d)-(?=\d)/g, '$1.');
}

/** One-line fleet rollup for the Agents tile title: session count, how
 *  many need you, total cost and commits/PRs created. Cost is omitted
 *  while the total rounds to $0.00 — most sessions (subscription plans,
 *  unpriced models) report no cost, and a "$0.00" would just pad the title.
 *  Empty string when there are no sessions. */
export function agentsRollup(sessions: AgentSession[]): string {
  if (sessions.length === 0) return '';
  const parts = [`${sessions.length} session${sessions.length === 1 ? '' : 's'}`];
  const blocked = sessions.filter((s) => s.state === 'blocked').length;
  if (blocked > 0) parts.push(`${blocked} blocked`);
  const cost = sessions.reduce((a, s) => a + s.cost, 0);
  if (cost >= 0.005) parts.push(fmtCost(cost));
  const commits = sessions.reduce((a, s) => a + s.commits, 0);
  const prs = sessions.reduce((a, s) => a + s.prs, 0);
  if (commits > 0) parts.push(`${commits} commit${commits === 1 ? '' : 's'}`);
  if (prs > 0) parts.push(`${prs} PR${prs === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/** Empty-state text. When the shell already exports the telemetry vars
 *  (e.g. from ~/.zshrc), everything is set up and hivemon is just waiting
 *  for the first data, like a fresh analytics property; otherwise show the
 *  setup snippet — graceful degradation. */
export function telemetryHint(
  port: number,
  configured = process.env.CLAUDE_CODE_ENABLE_TELEMETRY === '1'
): string[] {
  if (configured) {
    return [
      'no telemetry data yet',
      'waiting for the first agent — start claude, opencode or docent',
      `listening on 127.0.0.1:${port}`,
    ];
  }
  return [
    'no telemetry data yet — run `hivemon setup`, or in the shell you run claude from:',
    'export CLAUDE_CODE_ENABLE_TELEMETRY=1',
    'export DOCENT_ENABLE_TELEMETRY=1',
    'export OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp',
    'export OTEL_EXPORTER_OTLP_PROTOCOL=http/json',
    `export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${port}`,
    'export OTEL_METRIC_EXPORT_INTERVAL=10000',
  ];
}

/** Row of the agent cursor: the session with `id`, else the first row. */
export function agentCursorIndex(sessions: AgentSession[], id: string | null): number {
  if (!sessions.length) return -1;
  const i = id == null ? 0 : sessions.findIndex((s) => s.id === id);
  return i === -1 ? 0 : i;
}

/** Move the agent cursor by `delta` rows, clamped; returns the session id to
 *  track next, so the pick survives the list re-sorting. */
export function stepAgentCursor(sessions: AgentSession[], id: string | null, delta: number): string | null {
  if (!sessions.length) return null;
  const next = Math.min(sessions.length - 1, Math.max(0, agentCursorIndex(sessions, id) + delta));
  return sessions[next].id;
}

/** First row shown so `cursor` stays inside a window of `rows` rows. */
export function scrollStart(cursor: number, rows: number, total: number): number {
  if (rows <= 0 || total <= rows) return 0;
  return Math.min(total - rows, Math.max(0, cursor - rows + 1));
}
