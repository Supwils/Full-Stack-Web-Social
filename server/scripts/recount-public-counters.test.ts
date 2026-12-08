import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client';
import { posts, tags, users } from '../src/db/schema';
import { describeDbTarget } from '../src/db/target';
import { resetDb } from '../src/test/db-reset';
import { USAGE, main } from './recount-public-counters';

/** Against the local test database only (test/setup.ts points DATABASE_URL there). */
const url = process.env.DATABASE_URL!;
const lines: string[] = [];
const out = (line: string) => lines.push(line);

async function run(argv: string[] = [], target = url): Promise<number> {
  lines.length = 0;
  return main(argv, { url: target, out });
}

const OLD = new Date('2026-01-01T00:00:00Z');
const PUBLIC_AT = new Date('2026-03-01T00:00:00Z');
const PRIVATE_AT = new Date('2026-06-01T00:00:00Z');

/**
 * `mixed` was inflated by a private post (stored 2, public 1, lastUsedAt set
 * by the private post); `secret` only ever had a private and a deleted post;
 * `clean` is already right.
 */
async function seedDrift() {
  const [author] = await db
    .insert(users)
    .values({
      username: 'recount',
      usernameDisplay: 'recount',
      email: 'recount@example.com',
      displayName: 'Recount',
    })
    .returning();
  const [mixed, secret, clean] = await db
    .insert(tags)
    .values([
      { slug: 'mixed', display: 'mixed', postCount: 2, lastUsedAt: PRIVATE_AT },
      { slug: 'secret', display: 'secret', postCount: 1, lastUsedAt: PRIVATE_AT },
      { slug: 'clean', display: 'clean', postCount: 1, lastUsedAt: OLD },
    ])
    .returning();
  await db.insert(posts).values([
    {
      authorId: author.id,
      text: '#mixed #clean',
      visibility: 'public',
      tagIds: [mixed.id, clean.id],
      createdAt: PUBLIC_AT,
    },
    {
      authorId: author.id,
      text: '#mixed #secret',
      visibility: 'private',
      tagIds: [mixed.id, secret.id],
      createdAt: PRIVATE_AT,
    },
    {
      authorId: author.id,
      text: '#secret',
      visibility: 'public',
      tagIds: [secret.id],
      status: 'deleted',
      createdAt: PUBLIC_AT,
    },
  ]);
  // Echo counts: `echoed` stored 3 (one public, one private, one followers-only
  // echo, plus a deleted public one that was already given back); `quiet` is
  // already right at 0. The echoes themselves carry no echoes.
  const [echoed, quiet] = await db
    .insert(posts)
    .values([
      { authorId: author.id, text: 'echoed', visibility: 'public', repostCount: 3 },
      { authorId: author.id, text: 'quiet', visibility: 'public' },
    ])
    .returning();
  await db.insert(posts).values([
    { authorId: author.id, text: 'pub', visibility: 'public', echoOf: echoed.id },
    { authorId: author.id, text: 'priv', visibility: 'private', echoOf: echoed.id },
    { authorId: author.id, text: 'fol', visibility: 'followers', echoOf: echoed.id },
    {
      authorId: author.id,
      text: 'gone',
      visibility: 'public',
      echoOf: echoed.id,
      status: 'deleted',
    },
  ]);
  return { mixed, secret, clean, echoed, quiet };
}

async function repostCount(id: string) {
  const [p] = await db.select().from(posts).where(eq(posts.id, id));
  return p.repostCount;
}

async function tagRow(id: string) {
  const [t] = await db.select().from(tags).where(eq(tags.id, id));
  return t;
}

describe('db:recount-public-counters', () => {
  beforeEach(resetDb);

  it('dry run prints the target and the drift, and writes nothing', async () => {
    const { mixed, secret, echoed } = await seedDrift();
    expect(await run()).toBe(0);
    expect(lines[0]).toBe(`target database: ${describeDbTarget(url)}`);
    expect(lines).toContain('tag mixed: 2 -> 1');
    expect(lines).toContain('tag secret: 1 -> 0');
    expect(lines).toContain(`post ${echoed.id}: 3 -> 1`);
    expect(lines).not.toContainEqual(expect.stringMatching(/^tag clean:/));
    expect(lines.at(-1)).toBe(
      'db:recount-public-counters — dry run: 2 tag(s) drifted, total change -2; ' +
        '1 post(s) drifted, total change -2; nothing written (re-run with --yes)',
    );
    expect((await tagRow(mixed.id)).postCount).toBe(2);
    expect((await tagRow(secret.id)).postCount).toBe(1);
    expect(await repostCount(echoed.id)).toBe(3);
  });

  it('--yes recounts from public active posts only', async () => {
    const { mixed, secret, clean, echoed, quiet } = await seedDrift();
    expect(await run(['--yes'])).toBe(0);
    expect(lines.at(-1)).toBe(
      'db:recount-public-counters — wrote: 2 tag(s) drifted, total change -2; ' +
        '1 post(s) drifted, total change -2',
    );

    // Only the public, active echo counts.
    expect(await repostCount(echoed.id)).toBe(1);
    expect(await repostCount(quiet.id)).toBe(0);

    const m = await tagRow(mixed.id);
    expect(m.postCount).toBe(1);
    // The private post's timestamp is gone; the public post's is what's left.
    expect(m.lastUsedAt.toISOString()).toBe(PUBLIC_AT.toISOString());

    const s = await tagRow(secret.id);
    expect(s.postCount).toBe(0);
    expect(s.lastUsedAt.toISOString()).toBe(PRIVATE_AT.toISOString()); // left as is

    const c = await tagRow(clean.id);
    expect(c.postCount).toBe(1);
    expect(c.lastUsedAt.toISOString()).toBe(OLD.toISOString()); // untouched

    // Idempotent: a second run finds nothing.
    expect(await run(['--yes'])).toBe(0);
    expect(lines.at(-1)).toBe(
      'db:recount-public-counters — wrote: 0 tag(s) drifted, total change 0; ' +
        '0 post(s) drifted, total change 0',
    );
  });

  it('refuses to write a non-local database without --i-mean-remote, before connecting', async () => {
    const remote = 'postgresql://u:pw@db.example.com:5432/prod';
    expect(await run(['--yes'], remote)).toBe(2);
    expect(lines[0]).toBe('target database: db.example.com:5432/prod');
    expect(lines[1]).toMatch(/^refusing: .*--i-mean-remote/);
  });

  it('prints usage for --help (exit 0) and for an unknown flag (exit 2)', async () => {
    expect(await run(['--help'])).toBe(0);
    expect(lines).toEqual([USAGE]);
    expect(USAGE).toMatch(/PUBLIC/);
    expect(await run(['--force'])).toBe(2);
  });

  it('exits 2 without a DATABASE_URL', async () => {
    expect(await run([], '')).toBe(2);
    expect(lines).toEqual(['DATABASE_URL is not set']);
  });
});
