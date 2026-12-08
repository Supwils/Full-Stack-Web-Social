import { describe, expect, it } from 'vitest';
import {
  buildChartRows,
  describeVerdict,
  fmtNum,
  fmtPct,
  fmtRatio,
  fmtSig,
  metricFormat,
} from './format';
import { emptyReport, seededReport } from './testFixtures';

describe('era3 number formatting', () => {
  it('prints 3 decimals, percentages and ratios, and an em dash for null or non-finite', () => {
    expect(fmtNum(0.12345)).toBe('0.123');
    expect(fmtNum(-0.0121)).toBe('-0.012');
    expect(fmtNum(null)).toBe('—');
    expect(fmtNum(Number.NaN)).toBe('—');
    expect(fmtPct(0.0667)).toBe('6.7%');
    expect(fmtPct(null)).toBe('—');
    expect(fmtRatio(1.216)).toBe('1.22×');
    expect(fmtRatio(null)).toBe('—');
  });

  it('formats repetition as a share and the slope metrics to 4 significant digits', () => {
    expect(metricFormat('repetition')(0.175)).toBe('17.5%');
    expect(metricFormat('fidelity')(0.175)).toBe('0.1750');
    expect(metricFormat('fidelity')(0.0014)).toBe('0.001400');
    expect(metricFormat('convergence')(-0.00003)).toBe('-0.00003000');
    expect(metricFormat('convergence')(null)).toBe('—');
  });

  it('keeps small slopes readable with 4 significant digits and never prints negative zero', () => {
    expect(fmtSig(0.0014)).toBe('0.001400');
    expect(fmtSig(0.00012346)).toBe('0.0001235');
    expect(fmtSig(-0.0121)).toBe('-0.01210');
    expect(fmtSig(0.6123)).toBe('0.6123');
    expect(fmtSig(12.3456)).toBe('12.35');
    expect(fmtSig(-0.0004)).toBe('-0.0004000');
    expect(fmtSig(0)).toBe('0');
    expect(fmtSig(-0)).toBe('0');
    expect(fmtSig(null)).toBe('—');
    expect(fmtSig(Number.NaN)).toBe('—');
    expect(fmtSig(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('buildChartRows', () => {
  it('pivots arm series and the population line into one row per sweep ordinal', () => {
    const rows = buildChartRows(seededReport().metrics.convergence);
    expect(rows.map((r) => r.ordinal)).toEqual([1, 2, 3]);
    expect(rows[0].roundId).toBe('20261015T060000Z-r');
    expect(rows[0].openai).toBeCloseTo(0.6);
    expect(rows[1].gemini).toBeNull();
    expect(rows[2].population).toBeCloseTo(0.624);
  });

  it('returns no rows for a zero-round block', () => {
    expect(buildChartRows(emptyReport().metrics.fidelity)).toEqual([]);
  });
});

describe('describeVerdict', () => {
  const v = (
    status: 'collecting' | 'differs' | 'no-difference' | 'insufficient',
    frozen: boolean,
  ) => ({
    status,
    between: 0.02,
    within: 0.01,
    frozenAt: frozen ? '20261101T060000Z-r' : null,
  });

  it('reads every verdict as provisional until the window is frozen', () => {
    expect(describeVerdict(v('differs', false)).kind).toBe('provisional');
    expect(describeVerdict(v('insufficient', false)).kind).toBe('provisional');
  });

  it('maps frozen statuses to their own wording and tone', () => {
    expect(describeVerdict(v('differs', true))).toEqual({ kind: 'differs', tone: 'good' });
    expect(describeVerdict(v('no-difference', true))).toEqual({
      kind: 'noDifference',
      tone: 'neutral',
    });
    expect(describeVerdict(v('insufficient', true))).toEqual({
      kind: 'insufficient',
      tone: 'warn',
    });
    expect(describeVerdict(v('collecting', true))).toEqual({ kind: 'collecting', tone: 'neutral' });
  });
});
