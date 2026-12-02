import { evaluateDarvas } from './darvas.js';
import {
  evaluate52wHigh,
  evaluateCanSlim,
  evaluateEarningsReaction,
  evaluateMomentum,
  evaluatePullback,
  evaluateRelativeStrength,
  evaluateStage,
  evaluateVcp,
} from './others.js';
import type { SetupResult, StrategyInput } from './types.js';

export const STRATEGY_IDS = ['darvas', 'momentum', 'high52w', 'relative_strength', 'vcp_proxy', 'canslim_proxy', 'stage_proxy', 'earnings_reaction_proxy', 'pullback'] as const;

/** Run all independent modules. Results are NOT averaged; conflicting stops stay separate. */
export function evaluateAll(inp: StrategyInput, sectorRs126: number | null): SetupResult[] {
  return [
    evaluateDarvas(inp),
    evaluateMomentum(inp),
    evaluate52wHigh(inp),
    evaluateRelativeStrength(inp, sectorRs126),
    evaluateVcp(inp),
    evaluateCanSlim(inp),
    evaluateStage(inp),
    evaluateEarningsReaction(inp),
    evaluatePullback(inp),
  ];
}

/** Per-ticker summary: strongest status, conflicts, and why there may be no entry. */
export function summarizeSetups(results: SetupResult[]): { summary: string; best: SetupResult | null; conflicts: string[] } {
  const order = ['TRIGGERED', 'READY', 'FORMING', 'EXTENDED', 'WAIT', 'FAILED', 'INVALID', 'INSUFFICIENT_DATA'];
  const priceModules = results.filter((r) => ['darvas', 'high52w', 'vcp_proxy', 'pullback'].includes(r.strategy_id));
  const sorted = [...priceModules].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const best = sorted[0] && ['TRIGGERED', 'READY'].includes(sorted[0].status) ? sorted[0] : null;
  const conflicts: string[] = [];
  const stage = results.find((r) => r.strategy_id === 'stage_proxy');
  if (best && stage?.status === 'INVALID') conflicts.push(`${best.strategy_id} ${best.status} but weekly stage is ${stage.evidence.stage}`);
  const failed = results.filter((r) => r.status === 'FAILED');
  if (best && failed.length) conflicts.push(`failed signals: ${failed.map((f) => f.strategy_id).join(',')}`);
  const extended = results.filter((r) => r.status === 'EXTENDED');
  let summary: string;
  if (best) summary = `${best.strategy_id}:${best.status}`;
  else if (extended.length) summary = 'EXTENDED: wait for new base/pullback';
  else if (results.every((r) => r.status === 'INSUFFICIENT_DATA')) summary = 'INSUFFICIENT_DATA';
  else summary = 'NO_ENTRY_SETUP: WAIT';
  return { summary, best, conflicts };
}
