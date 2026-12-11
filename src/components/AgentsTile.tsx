import React from 'react';
import { Text } from 'ink';
import { Tile } from './Tile.js';
import {
  KIND_SLOT, STATE_GLYPH, STATE_SLOT, agentColumns, agentsRollup, fmtTokens, scrollStart, shortId, shortModel, telemetryHint,
  type AgentSession,
} from '../lib/agents.js';
import { fit } from '../lib/project.js';
import { COLOR_THEME, resolveColor, type Theme } from '../lib/theme.js';

interface Props {
  width: number;
  height: number;
  sessions: AgentSession[];
  /** OTLP receiver port, for the setup hint */
  port: number;
  /** receiver failed to start */
  error?: string | null;
  selected?: boolean;
  /** slot number shown in the title (Ctrl+N toggles the tile) */
  num?: number;
  theme?: Theme;
  /** highlighted row (↑/↓ while the tile is selected), or -1 */
  cursor?: number;
}

/** One row per agent session: status first (Herdr's lesson), tokens second. */
export function AgentsTile({ width, height, sessions, port, error = null, selected, num, theme = COLOR_THEME, cursor = -1 }: Props) {
  const inner = width - 4;
  // fleet rollup in the title: sessions, blocked, cost (only when non-zero),
  // commits/PRs from telemetry
  const summary = agentsRollup(sessions);
  // the list scrolls: header row + border leave height - 3 session rows
  const maxRows = Math.max(1, height - 3);
  const overflow = sessions.length > maxRows;
  const at = cursor >= 0 ? cursor : 0;
  const start = scrollStart(at, maxRows, sessions.length);
  const rows = sessions.slice(start, start + maxRows);
  // position in the title when the list is longer than the tile
  const pos = overflow ? ` · ${selected && cursor >= 0 ? cursor + 1 : `${start + 1}–${start + rows.length}`}/${sessions.length}` : '';
  const title = (summary ? `Agents · ${summary}` : 'Agents') + pos;

  // empty state: "waiting for data" once the shell has the env vars,
  // otherwise show how to turn telemetry on — never a blank tile
  if (!sessions.length) {
    const configured = process.env.CLAUDE_CODE_ENABLE_TELEMETRY === '1';
    const hint = error ? [error] : telemetryHint(port, configured);
    return (
      <Tile title={title} id="agents" num={num} theme={theme} width={width} height={height} selected={selected}>
        {hint.slice(0, Math.max(1, height - 2)).map((line, i) => (
          configured && !error
            ? // waiting: the headline stands out, the detail lines stay quiet
              <Text key={i} bold={i === 0} dimColor={i > 0} wrap="truncate-end">
                {i === 0 ? <Text color={resolveColor(theme, 'muted')}>⬡ </Text> : null}{line}
              </Text>
            : <Text key={i} dimColor={i === 0 || configured} color={i === 0 || configured ? undefined : resolveColor(theme, 'muted')} wrap="truncate-end">
                {line}
              </Text>
        ))}
      </Tile>
    );
  }

  // no separate session hive: each row already leads with its own hexagon
  // marker (filled working, hollow idle), so the rows themselves are the
  // hive — a second row of lone hexagons above them just duplicated it
  // glyph(2) + kind(8) + id(9) + state(8) + tokens(7) fixed; REPO, BRANCH
  // and MODEL share the rest. REPO fits the longest repo on screen so the
  // branches line up; BRANCH collapses first, then REPO.
  const repoLen = Math.max(0, ...rows.map((s) => s.project?.repo.length ?? 1));
  const { modelW, repoW, branchW } = agentColumns(inner, repoLen);
  const header = '  ' + 'AGENT'.padEnd(8) + ' ' + 'SESSION'.padEnd(9)
    + (repoW ? 'REPO'.padEnd(repoW) + ' ' : '')
    + (branchW ? 'BRANCH'.padEnd(branchW) + ' ' : '')
    + 'MODEL'.padEnd(modelW) + ' ' + 'STATE'.padEnd(8) + 'TOKENS'.padStart(7);

  return (
    <Tile title={title} id="agents" num={num} theme={theme} width={width} height={height} selected={selected}>
      <Text dimColor wrap="truncate-end">{header}</Text>
        {rows.map((s, i) => {
          const isCursor = selected && start + i === cursor;
          // compact name first; only truly long names get an ellipsis
          const full = s.model ? shortModel(s.model) : '—';
          const model = full.length > modelW ? full.slice(0, modelW - 1) + '…' : full;
          return (
        <Text key={s.id} wrap="truncate-end" inverse={isCursor} bold={isCursor}>
          <Text color={resolveColor(theme, s.state === 'working' ? KIND_SLOT[s.kind] : STATE_SLOT[s.state])}>{STATE_GLYPH[s.state]}</Text>{' '}
          <Text color={resolveColor(theme, KIND_SLOT[s.kind])}>{s.kind.padEnd(8)}</Text>{' '}
          {shortId(s.id).padEnd(9)}
          {repoW ? fit(s.project?.repo ?? '—', repoW).padEnd(repoW) + ' ' : ''}
          {branchW ? fit(s.project?.branch ?? '—', branchW).padEnd(branchW) + ' ' : ''}
            {model.padEnd(modelW)}{' '}
          <Text color={resolveColor(theme, STATE_SLOT[s.state])}>{s.state.padEnd(8)}</Text>
          {fmtTokens(s.tokens).padStart(7)}
        </Text>
          );
        })}
    </Tile>
  );
}
