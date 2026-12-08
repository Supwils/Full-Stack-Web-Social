import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client';
import { agentEvents, likes, posts, users } from '../src/db/schema';
import { resetDb } from '../src/test/db-reset';
import { main, parseArgs } from './backfill-shift';

/** Against the local test database only (test/setup.ts points DATABASE_URL there). */
const url = process.env.DATABASE_URL!;
const lines: string[] = [];
const out = (line: string) => lines.push(line);

async function run(argv: string[]): Promise<number> {
  lines.length = 0;
  return main(argv, { url, out });
}

const FROM = '2026-12-08T10:00:00.000Z';
const TO = '2026-12-08T10:30:00.000Z';
const IN = new Date('2026-12-08T10:10:00.000Z');
const BEFORE = new Date('2026-12-08T09:00:00.000Z');
const SIMULATED = new Date('2026-11-26T04:10:00.000Z');
// 2026-12-08T10:00Z -> 2026-11-26T04:00Z
const SHIFT = String((Date.parse('2026-11-26T04:00:00Z') - Date.parse(FROM)) / 1000);
const window = ['--from', FROM, '--to', TO, '--shift-seconds', SHIFT];

async function user(username: string, extra: Partial<typeof users.$inferInsert> = {}) {
  const [u] = await db
    .insert(users)
    .values({
      username,
      usernameDisplay: username,
      email: `${username}@example.com`,
      displayName: username,
      ...extra,
    })
    .returning();
  return u;
}

async function seed() {
  const agent = await user('agent', { isAgent: true });
  const sealed = await user('sealed', { isAgent: true, archivedAt: BEFORE });
  const human = await user('human');
  const [inRound, earlier, humanPost, sealedPost] = await db
    .insert(posts)
    .values([
      { authorId: agent.id, text: 'in round', visibility: 'public', createdAt: IN, updatedAt: IN },
      {
        authorId: agent.id,
        text: 'earlier',
        visibility: 'public',
        createdAt: BEFORE,
        updatedAt: BEFORE,
      },
      { authorId: human.id, text: 'human', visibility: 'public', createdAt: IN, updatedAt: IN },
      { authorId: sealed.id, text: 'sealed', visibility: 'public', createdAt: IN, updatedAt: IN },
    ])
    .returning();
  await db
    .insert(likes)
    .values({ userId: agent.id, targetType: 'post', targetId: humanPost.id, createdAt: IN });
  // A card whose created_at the server stamped in the window.
  await db.insert(agentEvents).values({
    userId: agent.id,
    type: 'cycle',
    phase: 'act',
    outcome: 'success',
    summary: 'cycle_run',
    metrics: { roundId: '20261126T040000Z-r' },
    createdAt: IN,
    updatedAt: IN,
  });
  return { agent, inRound, earlier, humanPost, sealedPost };
}

async function post(id: string) {
  const [p] = await db.select().from(posts).where(eq(posts.id, id));
  return p;
}

describe('db:backfill-shift', () => {
  beforeEach(resetDb);

  it('dry run counts the rows in the window and writes nothing', async () => {
    const { inRound } = await seed();
    expect(await run(window)).toBe(0);
    expect(lines).toContain('posts [created_at, updated_at, edited_at, deleted_at]: 1');
    expect(lines).toContain('likes [created_at]: 1');
    expect(lines).toContain('agent_events [created_at, updated_at]: 1');
    expect(lines.at(-1)).toMatch(/dry run: \d+ row\(s\) in the window; nothing written$/);
    expect((await post(inRound.id)).createdAt.toISOString()).toBe(IN.toISOString());
  });

  it('--yes shifts only Era 3 rows inside the window, and a re-run is a no-op', async () => {
    const { agent, inRound, earlier, humanPost, sealedPost } = await seed();
    expect(await run([...window, '--yes'])).toBe(0);

    expect((await post(inRound.id)).createdAt.toISOString()).toBe(SIMULATED.toISOString());
    expect((await post(inRound.id)).updatedAt.toISOString()).toBe(SIMULATED.toISOString());
    expect((await post(earlier.id)).createdAt.toISOString()).toBe(BEFORE.toISOString());
    expect((await post(humanPost.id)).createdAt.toISOString()).toBe(IN.toISOString());
    expect((await post(sealedPost.id)).createdAt.toISOString()).toBe(IN.toISOString());
    const [like] = await db.select().from(likes).where(eq(likes.userId, agent.id));
    expect(like.createdAt.toISOString()).toBe(SIMULATED.toISOString());
    const [card] = await db.select().from(agentEvents).where(eq(agentEvents.userId, agent.id));
    expect(card.createdAt.toISOString()).toBe(SIMULATED.toISOString());

    expect(await run([...window, '--yes'])).toBe(0);
    expect(lines.at(-1)).toBe('db:backfill-shift — shifted 0 row(s)');
    expect((await post(inRound.id)).createdAt.toISOString()).toBe(SIMULATED.toISOString());
  });
});

describe('parseArgs', () => {
  it('accepts a backward shift', () => {
    expect(typeof parseArgs(window)).toBe('object');
  });

  it.each([
    [['--from', FROM, '--to', TO], '--shift-seconds must be an integer'],
    [
      ['--from', 'x', '--to', TO, '--shift-seconds', '-60'],
      '--from and --to must be ISO timestamps',
    ],
    [['--from', TO, '--to', FROM, '--shift-seconds', SHIFT], '--to must be after --from'],
    [
      ['--from', FROM, '--to', '2026-12-08T23:00:00Z', '--shift-seconds', SHIFT],
      'the window is longer than 12 hours',
    ],
    [
      ['--from', FROM, '--to', TO, '--shift-seconds', '-600'],
      '--shift-seconds must move the whole window to before --from',
    ],
    [
      ['--from', FROM, '--to', TO, '--shift-seconds', '3600'],
      '--shift-seconds must move the whole window to before --from',
    ],
    [['--bogus'], 'unknown argument --bogus'],
  ])('refuses %j', (argv, message) => {
    expect(parseArgs(argv)).toBe(message);
  });
});
