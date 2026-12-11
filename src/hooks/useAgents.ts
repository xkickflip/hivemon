import { useEffect, useRef, useState } from 'react';
import si from 'systeminformation';
import {
  applyEvents, applyMetrics, discoverAgents, procKind, sortSessions, tickStates,
  type AgentSession,
} from '../lib/agents.js';
import { agentExportsTelemetry } from '../lib/agent-env.js';
import {
  applyClaudeSnapshot, fetchClaudeSnapshot, processCwd, type TranscriptCacheEntry,
} from '../lib/claude.js';
import { resolveProject, type GitLocation } from '../lib/project.js';
import {
  applyOpencodeStatus, fetchOpencodeStatus, opencodePort,
} from '../lib/opencode.js';
import { DEFAULT_OTLP_PORT, startOtlpServer } from '../lib/otlp-server.js';
import { otlpPort } from '../lib/config.js';

export interface AgentsData {
  sessions: AgentSession[];
  /** port the OTLP receiver is listening on (for the setup hint) */
  port: number;
  /** receiver failed to start (e.g. port taken by a real collector) */
  error: string | null;
}

/** Own the OTLP receiver and re-derive session states every second, so
 *  idle/done timeouts fire even between the agent's export batches. */
export function useAgents(paused = false): AgentsData {
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [port, setPort] = useState(DEFAULT_OTLP_PORT);
  const [error, setError] = useState<string | null>(null);
  const store = useRef(new Map<string, AgentSession>());
  const cumulative = useRef(new Map<string, number>());
  const claudeCache = useRef(new Map<number, TranscriptCacheEntry>());
  // a process's cwd doesn't move, and neither does a cwd's .git
  const cwdCache = useRef(new Map<number, string | null>());
  const gitCache = useRef(new Map<string, GitLocation>());
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    let server: Awaited<ReturnType<typeof startOtlpServer>> | null = null;
    let stopped = false;
    const wanted = otlpPort();

    void startOtlpServer(
      {
        onMetrics: (points) => {
          if (pausedRef.current) return;
          applyMetrics(store.current, points, cumulative.current);
          setSessions(sortSessions(store.current));
        },
        onEvents: (events) => {
          if (pausedRef.current) return;
          applyEvents(store.current, events);
          setSessions(sortSessions(store.current));
        },
      },
      wanted
    ).then((s) => {
      if (stopped) { s.close(); return; }
      server = s;
      setPort(s.port);
    }).catch((e: Error) => {
      if (!stopped) setError(`OTLP receiver off (${e.message}) — port ${wanted} in use?`);
    });

    const id = setInterval(() => {
      if (pausedRef.current) return;
      tickStates(store.current);
      setSessions(sortSessions(store.current));
    }, 1000);

    // proactively find running agents, even idle ones with no telemetry;
    // ones that do export are left to their telemetry row (no duplicate)
    const scan = async () => {
      try {
        const data = await si.processes();
        if (stopped || pausedRef.current) return;
        const procs = data.list.map((p) => ({
          pid: p.pid, parentPid: p.parentPid,
          name: p.name, command: p.command, params: p.params,
          exportsTelemetry: false,
        }));
        // only telemetry that reaches our receiver gets its own row; with the
        // receiver down, every agent keeps its discovered pid row
        const receiverPort = server?.port;
        await Promise.all(procs.map(async (p) => {
          const kind = procKind(p);
          if (kind && receiverPort != null) {
            p.exportsTelemetry = await agentExportsTelemetry(p.pid, receiverPort, kind);
          }
        }));
        if (stopped || pausedRef.current) return;
        discoverAgents(store.current, procs);
        // every discovered agent's cwd (lsof / /proc), looked up once per pid
        await Promise.all(procs.map(async (p) => {
          const s = store.current.get(`pid:${p.pid}`);
          if (!s) return;
          if (!cwdCache.current.has(p.pid)) cwdCache.current.set(p.pid, await processCwd(p.pid));
          s.cwd = cwdCache.current.get(p.pid) ?? null;
        }));
        for (const pid of cwdCache.current.keys()) {
          if (!store.current.has(`pid:${pid}`)) cwdCache.current.delete(pid);
        }
        // repo · branch from the .git files under each cwd (no git process);
        // HEAD is re-read each scan so a branch switch shows up
        await Promise.all([...store.current.values()].map(async (s) => {
          if (s.cwd && s.cwd.startsWith('/')) s.project = await resolveProject(s.cwd, gitCache.current);
        }));
        // opencode reports its own busy/idle over HTTP — poll it so its
        // rows show real activity, not just "process exists". Auth-gated
        // or unreachable servers fall back to idle-only discovery.
        const now = Date.now();
        await Promise.all(procs.map(async (p) => {
          if (procKind(p) !== 'opencode') return;
          if (!store.current.has(`pid:${p.pid}`)) return; // helper / telemetry row / gone
          const port = opencodePort(`${p.command ?? ''} ${p.params ?? ''}`);
          const status = await fetchOpencodeStatus(port);
          if (status && !stopped && !pausedRef.current) {
            applyOpencodeStatus(store.current, p.pid, status, now);
          }
        }));
        // claude has no status server, but it appends every session to a
        // JSONL transcript — read each live claude's transcript for real
        // state, tokens and model. No telemetry env vars needed.
        await Promise.all(procs.map(async (p) => {
          if (procKind(p) !== 'claude') return;
          if (!store.current.has(`pid:${p.pid}`)) return; // helper / telemetry row / gone
          const snap = await fetchClaudeSnapshot(p.pid, claudeCache.current, Date.now(), store.current.get(`pid:${p.pid}`)?.cwd);
          if (snap && !stopped && !pausedRef.current) {
            applyClaudeSnapshot(store.current, p.pid, snap);
          }
        }));
        for (const pid of claudeCache.current.keys()) {
          if (!store.current.has(`pid:${pid}`)) claudeCache.current.delete(pid);
        }
        if (stopped || pausedRef.current) return;
        setSessions(sortSessions(store.current));
      } catch { /* scan is best-effort */ }
    };
    scan();
    const scanId = setInterval(scan, 5000);

    return () => {
      stopped = true;
      clearInterval(id);
      clearInterval(scanId);
      server?.close();
    };
  }, []);

  return { sessions, port, error };
}
