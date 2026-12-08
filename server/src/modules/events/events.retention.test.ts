import { beforeEach, describe, expect, it } from 'vitest';
import { resetDb } from '../../test/db-reset';
import { db } from '../../db/client';
import { events as eventsTable } from '../../db/schema';
import { purgeOldEvents } from './events.retention';

const NOW = new Date('2026-12-02T12:00:00.000Z');
const DAY = 86_400_000;

async function seed(label: string, ageDays: number): Promise<void> {
  await db.insert(eventsTable).values({
    type: label,
    sessionId: `s-${label}`,
    createdAt: new Date(NOW.getTime() - ageDays * DAY),
  });
}

describe('purgeOldEvents', () => {
  beforeEach(resetDb);

  it('deletes only rows older than the retention window and returns the count', async () => {
    await seed('old-a', 40);
    await seed('old-b', 31);
    await seed('edge', 29.9);
    await seed('fresh', 1);

    const deleted = await purgeOldEvents(30, NOW);

    expect(deleted).toBe(2);
    const left = (await db.select({ type: eventsTable.type }).from(eventsTable))
      .map((r) => r.type)
      .sort();
    expect(left).toEqual(['edge', 'fresh']);
  });

  it('works through more old rows than one batch holds', async () => {
    for (let i = 0; i < 5; i += 1) await seed(`old-${i}`, 100 + i);
    await seed('fresh', 0);

    const deleted = await purgeOldEvents(30, NOW, 2);

    expect(deleted).toBe(5);
    expect(await db.select().from(eventsTable)).toHaveLength(1);
  });

  it('deletes nothing when every row is inside the window', async () => {
    await seed('fresh', 1);
    expect(await purgeOldEvents(30, NOW)).toBe(0);
    expect(await db.select().from(eventsTable)).toHaveLength(1);
  });
});
