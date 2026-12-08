/**
 * The freeze snapshot: the arms verdict as first computed once the
 * confirmatory window froze, stored once per `frozenAt` and never updated.
 *
 * The report recomputes the verdict on every cache miss, and data under the
 * window can still change after the freeze (`backfill-post-vectors` files
 * vectors under window rounds). The snapshot pins what the frozen verdict
 * said, and the live report says whether it has since moved.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../../db/client';
import { armsFreezeSnapshots } from '../../../db/schema';
import type { FreezeSnapshot, MetricBlock } from '../../../contract/lab/arms';
import { canonicalJson } from '../rounds/digest';

/** Differences at or below this are float noise, not a change. */
const TOLERANCE = 1e-9;

type MetricKey = MetricBlock['key'];

export interface FreezeMetric {
  verdict: Pick<MetricBlock['verdict'], 'status' | 'between' | 'within'>;
  arms: Array<Pick<MetricBlock['arms'][number], 'arm' | 'mean' | 'sd' | 'accounts'>>;
}

export interface FreezePayload {
  frozenAt: string;
  /** Window-scoped input counts, for forensics; not part of the comparison. */
  inputs: { windowRounds: number; cards: number; posts: number; candidates: number };
  metrics: Record<MetricKey, FreezeMetric>;
}

export function freezePayload(
  frozenAt: string,
  inputs: FreezePayload['inputs'],
  metrics: Record<MetricKey, MetricBlock>,
): FreezePayload {
  const metric = (b: MetricBlock): FreezeMetric => ({
    verdict: { status: b.verdict.status, between: b.verdict.between, within: b.verdict.within },
    arms: b.arms.map((a) => ({ arm: a.arm, mean: a.mean, sd: a.sd, accounts: a.accounts })),
  });
  return {
    frozenAt,
    inputs,
    metrics: {
      fidelity: metric(metrics.fidelity),
      repetition: metric(metrics.repetition),
      convergence: metric(metrics.convergence),
    },
  };
}

export function freezeHash(payload: FreezePayload): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/** Deep equality where two numbers count as equal within `TOLERANCE`. */
export function sameWithinTolerance(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= TOLERANCE;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) =>
    sameWithinTolerance((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

/**
 * Store `live` if no snapshot exists for its `frozenAt` (first writer wins),
 * then compare the live verdict numbers against the stored ones.
 */
export async function reconcileFreezeSnapshot(live: FreezePayload): Promise<FreezeSnapshot> {
  await db
    .insert(armsFreezeSnapshots)
    .values({ frozenAt: live.frozenAt, payload: live, payloadHash: freezeHash(live) })
    .onConflictDoNothing({ target: armsFreezeSnapshots.frozenAt });
  const [stored] = await db
    .select()
    .from(armsFreezeSnapshots)
    .where(eq(armsFreezeSnapshots.frozenAt, live.frozenAt));
  const storedMetrics = (stored.payload as Partial<FreezePayload>).metrics;
  return {
    frozenAt: stored.frozenAt,
    createdAt: stored.createdAt.toISOString(),
    hash: stored.payloadHash,
    changedSinceFreeze: !sameWithinTolerance(live.metrics, storedMetrics),
  };
}
