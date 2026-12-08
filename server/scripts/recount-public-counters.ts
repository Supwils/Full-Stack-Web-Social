/**
 * Recompute the two public counters that used to count non-public posts:
 *
 * - `tags.post_count` (and, for the tags it corrects, `last_used_at`) from
 *   active PUBLIC posts carrying the tag;
 * - `posts.repost_count` from active PUBLIC echoes pointing at the post.
 *
 * Until 2026-12-02 every post moved both whatever its visibility, so a hashtag
 * used only in private or followers-only posts showed up in /tags/search,
 * /tags/trending and the explore cloud, and a private echo showed on its
 * original's echo count. The write path now counts public posts only; this
 * script brings existing rows in line once.
 *
 *   npm --prefix server run db:recount-public-counters                          # dry run
 *   npm --prefix server run db:recount-public-counters -- --yes                 # write (local)
 *   npm --prefix server run db:recount-public-counters -- --yes --i-mean-remote # write (remote)
 *
 * `feed_score` is not rewritten here: it is derived from `repost_count` by the
 * one SQL formula in `lib/feedScorer.ts`, and the API's 15-minute
 * `refreshAllFeedScores` pass re-derives every post that can still rank.
 *
 * Exit 0 done (dry run or write), 2 on a usage error, a refusal, or a
 * connection error.
 */
import 'dotenv/config';
import { Client } from 'pg';
import { describeDbTarget, isLocalDbTarget, REMOTE_OVERRIDE_FLAG } from '../src/db/target';
import type { ScriptIo } from './db-orphans';

export const USAGE = [
  'usage: npm --prefix server run db:recount-public-counters [-- --yes [--i-mean-remote]]',
  '',
  'Recomputes, from active PUBLIC posts only (private and followers-only no longer count):',
  '  tags.post_count   — public posts carrying the tag. For every tag whose count',
  '                      changes and that still has a public post, last_used_at becomes',
  '                      the latest created/edited time of those posts; a tag left with',
  '                      none keeps it (hidden from search and trending at 0 anyway).',
  '  posts.repost_count — public echoes whose echo_of is the post.',
  'feed_score follows from repost_count on the API’s next 15-minute refresh pass.',
  'Default is a dry run in a READ ONLY transaction that prints the diff.',
  '--yes writes both in one transaction holding a SHARE lock on posts (post writes',
  'wait until it commits). A non-local DATABASE_URL also needs --i-mean-remote.',
  'Target: DATABASE_URL from the environment, else server/.env (dotenv).',
  'Exit 0 done, 2 on a usage error, a refusal or a connection error.',
].join('\n');

/** Lines of per-row detail printed per counter before its summary. */
const DETAIL_LIMIT = 50;

/**
 * One row per tag whose stored count differs from its public, active posts.
 * `GREATEST` skips a NULL `edited_at`, so a never-edited post contributes its
 * `created_at`; an edit that made a post public sets `edited_at`, so that
 * moment counts as a use, which is what the write path does too.
 */
const TAG_DRIFT_SQL = `
  WITH counted AS (
    SELECT u.tag_id,
           count(DISTINCT p.id)::int AS n,
           max(GREATEST(p.created_at, p.edited_at)) AS last_used
      FROM posts p
     CROSS JOIN LATERAL unnest(p.tag_ids) AS u(tag_id)
     WHERE p.status = 'active' AND p.visibility = 'public'
     GROUP BY u.tag_id
  )
  SELECT t.id,
         t.slug AS label,
         t.post_count AS old_count,
         COALESCE(c.n, 0) AS new_count,
         COALESCE(c.last_used, t.last_used_at) AS new_last_used
    FROM tags t
    LEFT JOIN counted c ON c.tag_id = t.id
   WHERE t.post_count <> COALESCE(c.n, 0)
   ORDER BY t.slug`;

/**
 * One row per post whose stored repost count differs from the active public
 * echoes naming it. createPost stores `echo_of` already collapsed to the
 * canonical original (an echo of an echo points at the first post) and moves
 * the counter of exactly that row, so counting by `echo_of` is the same rule.
 */
const REPOST_DRIFT_SQL = `
  WITH counted AS (
    SELECT e.echo_of AS post_id, count(*)::int AS n
      FROM posts e
     WHERE e.echo_of IS NOT NULL AND e.status = 'active' AND e.visibility = 'public'
     GROUP BY e.echo_of
  )
  SELECT p.id,
         p.id AS label,
         p.repost_count AS old_count,
         COALESCE(c.n, 0) AS new_count
    FROM posts p
    LEFT JOIN counted c ON c.post_id = p.id
   WHERE p.repost_count <> COALESCE(c.n, 0)
   ORDER BY p.id`;

interface DriftRow {
  id: string;
  label: string;
  old_count: number;
  new_count: number;
}

const stdout = (line: string) => process.stdout.write(`${line}\n`);

function report(out: (line: string) => void, what: string, rows: DriftRow[]): string {
  for (const r of rows.slice(0, DETAIL_LIMIT)) {
    out(`${what} ${r.label}: ${r.old_count} -> ${r.new_count}`);
  }
  if (rows.length > DETAIL_LIMIT) out(`${what} … and ${rows.length - DETAIL_LIMIT} more`);
  const delta = rows.reduce((n, r) => n + (r.new_count - r.old_count), 0);
  return `${rows.length} ${what}(s) drifted, total change ${delta}`;
}

export async function main(argv: readonly string[], io: ScriptIo = {}): Promise<number> {
  const out = io.out ?? stdout;
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE);
    return 0;
  }
  if (argv.some((a) => a !== '--yes' && a !== REMOTE_OVERRIDE_FLAG)) {
    out(USAGE);
    return 2;
  }
  const write = argv.includes('--yes');
  const url = io.url ?? process.env.DATABASE_URL;
  if (!url) {
    out('DATABASE_URL is not set');
    return 2;
  }
  out(`target database: ${describeDbTarget(url)}`);
  if (write && !isLocalDbTarget(url) && !argv.includes(REMOTE_OVERRIDE_FLAG)) {
    out(
      `refusing: ${describeDbTarget(url)} is not a local database. ` +
        `Run the dry run first, then pass --yes ${REMOTE_OVERRIDE_FLAG} if you mean it.`,
    );
    return 2;
  }

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(write ? 'BEGIN' : 'BEGIN READ ONLY');
    // Without the lock a post or echo created between the count and the
    // UPDATE would have its +1 overwritten. SHARE blocks post inserts/updates/
    // deletes (every counter move happens in the same transaction as one) and
    // nothing else.
    if (write) await client.query('LOCK TABLE posts IN SHARE MODE');
    const tagRows = (await client.query<DriftRow>(TAG_DRIFT_SQL)).rows;
    const repostRows = (await client.query<DriftRow>(REPOST_DRIFT_SQL)).rows;
    const summary = [report(out, 'tag', tagRows), report(out, 'post', repostRows)].join('; ');

    if (!write) {
      await client.query('ROLLBACK');
      out(`db:recount-public-counters — dry run: ${summary}; nothing written (re-run with --yes)`);
      return 0;
    }
    if (tagRows.length > 0) {
      await client.query(
        `UPDATE tags SET post_count = d.new_count, last_used_at = d.new_last_used
           FROM (${TAG_DRIFT_SQL}) d
          WHERE tags.id = d.id`,
      );
    }
    if (repostRows.length > 0) {
      await client.query(
        `UPDATE posts SET repost_count = d.new_count
           FROM (${REPOST_DRIFT_SQL}) d
          WHERE posts.id = d.id`,
      );
    }
    await client.query('COMMIT');
    out(`db:recount-public-counters — wrote: ${summary}`);
    return 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

// Run only as a script, never on import from a test.
if (/recount-public-counters\.[jt]s$/.test(process.argv[1] ?? '')) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
