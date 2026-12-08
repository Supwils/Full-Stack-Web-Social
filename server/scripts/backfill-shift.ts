/**
 * Move one backfill round's rows back to the date the round stands in for.
 *
 * A backfill round (`agent/scripts/backfill-rounds.sh`) runs today with the
 * agents' clock skewed to a missed date, so its memory lines, cards,
 * snapshots and round id already carry that date. The rows the SERVER stamped
 * (`created_at` and friends, `defaultNow()` / `new Date()`) still carry today.
 * This script shifts exactly those: every timestamp column whose value lies in
 * the real window [--from, --to], on rows an Era 3 account (first-party,
 * non-archived agent) produced, moves by --shift-seconds. Values outside the
 * window -- the agent-supplied, already-skewed `captured_at`, or any row
 * written before the round -- are left alone, so a second run is a no-op.
 *
 *   npm --prefix server run db:backfill-shift -- --from <iso> --to <iso> --shift-seconds <n>
 *   … -- --yes                    write (local)
 *   … -- --yes --i-mean-remote    write (remote)
 *
 * `feed_score` is not rewritten: the API's 15-minute `refreshAllFeedScores`
 * pass re-derives it from the shifted `created_at`.
 *
 * Exit 0 done (dry run or write), 2 on a usage error, a refusal, or a
 * connection error.
 */
import 'dotenv/config';
import { Client } from 'pg';
import { describeDbTarget, isLocalDbTarget, REMOTE_OVERRIDE_FLAG } from '../src/db/target';
import type { ScriptIo } from './db-orphans';

export const USAGE = [
  'usage: npm --prefix server run db:backfill-shift -- --from <iso> --to <iso> --shift-seconds <n> [--yes [--i-mean-remote]]',
  '',
  'Shifts every timestamp in [--from, --to] on rows produced by Era 3 accounts',
  '(is_agent, no owner, not archived) by --shift-seconds (negative: into the past).',
  'The window may be at most 12 hours and the shift must land before --from.',
  'Default is a dry run in a READ ONLY transaction that prints the row count per table.',
  '--yes writes everything in one transaction. A non-local DATABASE_URL also needs',
  '--i-mean-remote. Target: DATABASE_URL from the environment, else server/.env.',
  'Exit 0 done, 2 on a usage error, a refusal or a connection error.',
].join('\n');

const MAX_WINDOW_MS = 12 * 3_600_000;

/** Era 3 accounts: the same rule as `lab/era.ts` `eraCondition(3)`. */
const ROSTER = `SELECT id FROM users WHERE is_agent AND owner_id IS NULL AND archived_at IS NULL`;

interface Target {
  table: string;
  columns: readonly string[];
  /** Restricts the table to rows the roster produced; `$4` is never used. */
  where: string;
}

/**
 * Every table a round writes to, with the columns the server stamps and the
 * column that names who caused the row. Tables with no actor column (tags,
 * population metrics, observer notes) are only ever written by the round
 * inside its window; nobody else posts on this platform in it.
 */
const TARGETS: readonly Target[] = [
  {
    table: 'posts',
    columns: ['created_at', 'updated_at', 'edited_at', 'deleted_at'],
    where: `author_id IN (${ROSTER})`,
  },
  {
    table: 'comments',
    columns: ['created_at', 'updated_at', 'edited_at', 'deleted_at'],
    where: `author_id IN (${ROSTER})`,
  },
  { table: 'likes', columns: ['created_at'], where: `user_id IN (${ROSTER})` },
  { table: 'follows', columns: ['created_at'], where: `follower_id IN (${ROSTER})` },
  { table: 'bookmarks', columns: ['created_at'], where: `user_id IN (${ROSTER})` },
  { table: 'messages', columns: ['created_at'], where: `sender_id IN (${ROSTER})` },
  {
    table: 'conversations',
    columns: ['created_at', 'updated_at', 'last_message_at'],
    where: `id IN (SELECT conversation_id FROM messages WHERE sender_id IN (${ROSTER}))`,
  },
  {
    table: 'notifications',
    columns: ['created_at', 'updated_at'],
    where: `actor_id IN (${ROSTER})`,
  },
  { table: 'notifications', columns: ['read_at'], where: `recipient_id IN (${ROSTER})` },
  {
    table: 'agent_events',
    columns: ['created_at', 'updated_at'],
    where: `user_id IN (${ROSTER})`,
  },
  {
    table: 'personality_snapshots',
    columns: ['created_at', 'updated_at', 'captured_at'],
    where: `user_id IN (${ROSTER})`,
  },
  {
    table: 'behavior_snapshots',
    columns: ['created_at', 'updated_at', 'captured_at'],
    where: `user_id IN (${ROSTER})`,
  },
  { table: 'post_vectors', columns: ['created_at', 'updated_at'], where: `user_id IN (${ROSTER})` },
  { table: 'events', columns: ['created_at', 'updated_at'], where: `user_id IN (${ROSTER})` },
  { table: 'users', columns: ['last_seen_at', 'updated_at'], where: `id IN (${ROSTER})` },
  {
    table: 'population_metrics',
    columns: ['created_at', 'updated_at', 'captured_at'],
    where: 'era = 3',
  },
  { table: 'tags', columns: ['created_at', 'last_used_at'], where: 'TRUE' },
  { table: 'round_observations', columns: ['created_at', 'updated_at'], where: 'TRUE' },
];

const inWindow = (c: string) => `(${c} BETWEEN $1 AND $2)`;

/** `$1` from, `$2` to, `$3` shift in seconds. */
function updateSql(t: Target): string {
  const sets = t.columns
    .map(
      (c) => `${c} = CASE WHEN ${inWindow(c)} THEN ${c} + make_interval(secs => $3) ELSE ${c} END`,
    )
    .join(', ');
  return `UPDATE ${t.table} SET ${sets} WHERE (${t.columns.map(inWindow).join(' OR ')}) AND ${t.where}`;
}

function countSql(t: Target): string {
  return `SELECT count(*)::int AS n FROM ${t.table} WHERE (${t.columns.map(inWindow).join(' OR ')}) AND ${t.where}`;
}

interface Args {
  from: Date;
  to: Date;
  shiftSeconds: number;
  write: boolean;
  remote: boolean;
}

/** The parsed arguments, or a message saying why they are refused. */
export function parseArgs(argv: readonly string[]): Args | string {
  const flags = new Map<string, string>();
  let write = false;
  let remote = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--yes') write = true;
    else if (a === REMOTE_OVERRIDE_FLAG) remote = true;
    else if (a === '--from' || a === '--to' || a === '--shift-seconds') {
      const v = argv[i + 1];
      if (v === undefined) return `${a} needs a value`;
      flags.set(a, v);
      i += 1;
    } else return `unknown argument ${a}`;
  }
  const from = new Date(flags.get('--from') ?? '');
  const to = new Date(flags.get('--to') ?? '');
  const raw = flags.get('--shift-seconds') ?? '';
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return '--from and --to must be ISO timestamps';
  }
  if (!/^-?\d+$/.test(raw)) return '--shift-seconds must be an integer';
  const shiftSeconds = Number(raw);
  if (to.getTime() <= from.getTime()) return '--to must be after --from';
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) return 'the window is longer than 12 hours';
  // Shifted rows must land in the past and must not overlap the window they
  // came from, or a second run would move them again.
  if (to.getTime() + shiftSeconds * 1000 >= from.getTime()) {
    return '--shift-seconds must move the whole window to before --from';
  }
  return { from, to, shiftSeconds, write, remote };
}

const stdout = (line: string) => process.stdout.write(`${line}\n`);

export async function main(argv: readonly string[], io: ScriptIo = {}): Promise<number> {
  const out = io.out ?? stdout;
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE);
    return 0;
  }
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    out(args);
    out(USAGE);
    return 2;
  }
  const url = io.url ?? process.env.DATABASE_URL;
  if (!url) {
    out('DATABASE_URL is not set');
    return 2;
  }
  out(`target database: ${describeDbTarget(url)}`);
  if (args.write && !isLocalDbTarget(url) && !args.remote) {
    out(
      `refusing: ${describeDbTarget(url)} is not a local database. ` +
        `Run the dry run first, then pass --yes ${REMOTE_OVERRIDE_FLAG} if you mean it.`,
    );
    return 2;
  }
  const window = `${args.from.toISOString()} .. ${args.to.toISOString()}`;
  const landing = new Date(args.from.getTime() + args.shiftSeconds * 1000).toISOString();
  out(`window ${window}, shift ${args.shiftSeconds}s (window starts at ${landing} after)`);

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(args.write ? 'BEGIN' : 'BEGIN READ ONLY');
    const params = [args.from, args.to, args.shiftSeconds];
    let total = 0;
    for (const t of TARGETS) {
      const n = args.write
        ? ((await client.query(updateSql(t), params)).rowCount ?? 0)
        : (await client.query<{ n: number }>(countSql(t), params.slice(0, 2))).rows[0].n;
      total += n;
      out(`${t.table} [${t.columns.join(', ')}]: ${n}`);
    }
    if (!args.write) {
      await client.query('ROLLBACK');
      out(`db:backfill-shift — dry run: ${total} row(s) in the window; nothing written`);
      return 0;
    }
    await client.query('COMMIT');
    out(`db:backfill-shift — shifted ${total} row(s)`);
    return 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

// Run only as a script, never on import from a test.
if (/backfill-shift\.[jt]s$/.test(process.argv[1] ?? '')) {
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
