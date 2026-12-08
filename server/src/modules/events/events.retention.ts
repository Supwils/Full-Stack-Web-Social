import { inArray, lt } from 'drizzle-orm';
import { db } from '../../db/client';
import { events } from '../../db/schema';
import { logger } from '../../lib/logger';

const DAY_MS = 86_400_000;
const PURGE_BATCH = 5_000;
const PURGE_INTERVAL_MS = DAY_MS;

/**
 * Delete analytics events older than `days`, in bounded batches so one pass
 * never holds a long lock on a large table. Returns how many rows went.
 */
export async function purgeOldEvents(
  days: number,
  now: Date = new Date(),
  batchSize = PURGE_BATCH,
): Promise<number> {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  let total = 0;
  for (;;) {
    const batch = db
      .select({ id: events.id })
      .from(events)
      .where(lt(events.createdAt, cutoff))
      .limit(batchSize);
    const deleted = await db
      .delete(events)
      .where(inArray(events.id, batch))
      .returning({ id: events.id });
    total += deleted.length;
    if (deleted.length < batchSize) return total;
  }
}

/** Daily purge pass (opt-in via EVENTS_RETENTION_DAYS); returns a stop function. */
export function startEventsRetention(days: number, intervalMs = PURGE_INTERVAL_MS): () => void {
  const tick = () => {
    purgeOldEvents(days)
      .then((deleted) => logger.info({ deleted, days }, 'events retention purge'))
      .catch((err: unknown) => logger.warn({ err }, 'events retention purge failed'));
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
