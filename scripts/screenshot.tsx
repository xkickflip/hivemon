import React from 'react';
import { Writable, PassThrough } from 'node:stream';
import { mkdirSync, writeFileSync } from 'node:fs';
import { render } from 'ink';
import { Dashboard } from '../src/App.js';
import { getMeta, collect, type Sample } from '../src/lib/stats.js';
import type { AgentSession } from '../src/lib/agents.js';
import { QUARTERS, dayStart, type DayQuarters } from '../src/lib/usage-db.js';
import type { History } from '../src/hooks/useStats.js';
import { monoThemeFor } from '../src/lib/theme.js';
import { ansiToSvg } from './ansi-svg.js';

const COLS = 110;
const ROWS = 34;
const SAMPLES = 48;

// One screenshot, one look: the dark sepia auto mode, same as the site.
const theme = monoThemeFor('dark');
const OUT = 'docs/screenshot.svg';

class Capture extends Writable {
  frames: string[] = [];
  columns = COLS;
  rows = ROWS;
  isTTY = true;
  override _write(chunk: unknown, _enc: unknown, cb: () => void) {
    this.frames.push(String(chunk));
    cb();
  }
}

/** Ink also emits control-only frames (e.g. cursor hide/show) — skip those. */
const hasVisibleText = (frame: string): boolean =>
  frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim().length > 0;

async function main() {
  const meta = await getMeta();
  const hist: History = { cpu: [], gpu: [], rx: [], tx: [] };
  let sample: Sample | null = null;

  process.stderr.write(`collecting ${SAMPLES} samples…\n`);
  for (let i = 0; i < SAMPLES; i++) {
    sample = await collect(meta);
    hist.cpu.push(sample.cpu.currentLoad);
    if (sample.gpu.util != null) hist.gpu.push(sample.gpu.util);
    hist.rx.push(sample.net?.rx_sec ?? 0);
    hist.tx.push(sample.net?.tx_sec ?? 0);
  }

  // representative agent sessions so the Agents tile shows its hive and
  // hex-marker rows instead of the empty-state telemetry hint
  const now = Date.now();
  const agents: AgentSession[] = [
    {
      id: 'f3a9c2d1-84be', kind: 'claude', model: 'claude-opus-5-5',
      state: 'working', tokens: 482_300, cost: 1.84, cwd: process.cwd(), project: { repo: 'hivemon', branch: 'main' },
      startedAt: now - 42 * 60_000, lastActivityAt: now - 2_000, lastEvent: 'tool_result',
      commits: 2, prs: 1,
    },
    {
      id: '9d07e5b2-1c4a', kind: 'docent', model: 'claude-sonnet-5-5',
      state: 'idle', tokens: 96_100, cost: 0.62, cwd: process.cwd(), project: { repo: 'smartloop', branch: 'docent-support' },
      startedAt: now - 65 * 60_000, lastActivityAt: now - 90_000, lastEvent: 'api_request',
      commits: 0, prs: 0,
    },
    {
      id: '5c1e88a0-7f2d', kind: 'claude', model: 'claude-fable-5-2',
      state: 'working', tokens: 1_204_800, cost: 0, cwd: process.cwd(), project: { repo: 'hivemon', branch: 'project-column' },
      startedAt: now - 120 * 60_000, lastActivityAt: now - 1_000, lastEvent: 'tool_result',
      commits: 0, prs: 0,
    },
    {
      id: 'b47d03e9-2a61', kind: 'opencode', model: 'claude-haiku-5-5',
      state: 'blocked', tokens: 38_900, cost: 0, cwd: process.cwd(), project: { repo: 'webapp', branch: 'fix-login' },
      startedAt: now - 15 * 60_000, lastActivityAt: now - 30_000, lastEvent: 'permission',
      commits: 0, prs: 0,
    },
    {
      id: 'e0f6a4c3-9b18', kind: 'claude', model: 'claude-sonnet-5-5',
      state: 'done', tokens: 657_200, cost: 0, cwd: process.cwd(), project: { repo: 'hivemon', branch: 'release-0.9' },
      startedAt: now - 300 * 60_000, lastActivityAt: now - 25 * 60_000, lastEvent: 'api_request',
      commits: 0, prs: 0,
    },
  ];

  // Agent activity: a representative week (not anyone's real usage) —
  // working hours with a lunch dip, some evenings, quieter weekend
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const today = dayStart(now);
  const nowQ = Math.floor((now - today) / (15 * 60_000));
  const activity: DayQuarters[] = Array.from({ length: 7 }, (_, i) => {
    const start = dayStart(today - (6 - i) * 86_400_000 + 3_600_000);
    const weekend = [0, 6].includes(new Date(start).getDay());
    const evening = rand() < 0.5;
    const q = Array.from({ length: QUARTERS }, (_, k) => {
      if (i === 6 && k > nowQ) return 0;
      const h = k / 4;
      const work = (h >= 9 && h < 12.5) || (h >= 13.5 && h < 18.5);
      const late = evening && h >= 20.5 && h < 23;
      const p = weekend ? (h >= 10 && h < 16 ? 0.25 : 0.02) : work ? 0.85 : late ? 0.6 : 0.03;
      return rand() < p ? Math.round(200_000 + rand() * 2_400_000) : 0;
    });
    return { start, q };
  });

  const stdout = new Capture();
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void };
  stdin.isTTY = false;
  stdin.setRawMode = () => {};

  const app = render(
    <Dashboard sample={sample!} meta={meta} hist={hist} paused={false} columns={COLS} rows={ROWS} theme={theme} agents={agents} activity={activity} historyEnabled />,
    // debug: write each full frame verbatim, no cursor/erase sequences
    { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false }
  );
  await new Promise((r) => setTimeout(r, 500));
  const frame = ([...stdout.frames].reverse().find(hasVisibleText) ?? '').replace(/\n$/, '');
  app.unmount();

  if (!frame) throw new Error('no frame captured');
  mkdirSync('docs', { recursive: true });
    writeFileSync(OUT, ansiToSvg(frame, { columns: COLS, rows: ROWS, title: 'hivemon', surface: 'dark' }));
  process.stderr.write(`wrote ${OUT}\n`);
}

void main();
