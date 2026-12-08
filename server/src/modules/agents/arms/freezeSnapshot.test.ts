import { describe, expect, it } from 'vitest';
import { sameWithinTolerance } from './freezeSnapshot';

describe('sameWithinTolerance', () => {
  const base = { verdict: { status: 'differs', between: 0.25, within: 0.1 }, arms: [{ mean: 1 }] };

  it('treats float noise at or under 1e-9 as unchanged', () => {
    const noisy = { ...base, verdict: { ...base.verdict, between: 0.25 + 1e-12 } };
    expect(sameWithinTolerance(base, noisy)).toBe(true);
  });

  it('reports a real numeric move, a status change, a null flip and a shape change', () => {
    expect(
      sameWithinTolerance(base, { ...base, verdict: { ...base.verdict, between: 0.25 + 1e-6 } }),
    ).toBe(false);
    expect(
      sameWithinTolerance(base, { ...base, verdict: { ...base.verdict, status: 'no-difference' } }),
    ).toBe(false);
    expect(sameWithinTolerance(base, { ...base, verdict: { ...base.verdict, within: null } })).toBe(
      false,
    );
    expect(sameWithinTolerance(base, { ...base, arms: [] })).toBe(false);
    expect(sameWithinTolerance(base, undefined)).toBe(false);
  });
});
