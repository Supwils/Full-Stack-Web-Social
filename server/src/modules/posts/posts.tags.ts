import { inArray, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { tags } from '../../db/schema';
import type { PostRow, TagRow } from '../../lib/dto';

export async function upsertTagsForPost(
  tagList: Array<{ slug: string; display: string }>,
): Promise<TagRow[]> {
  if (tagList.length === 0) return [];
  // Insert-if-absent by slug (mirrors the old $setOnInsert upsert): existing
  // tags keep their current display/counters untouched.
  await db
    .insert(tags)
    .values(tagList.map((t) => ({ slug: t.slug, display: t.display })))
    .onConflictDoNothing({ target: tags.slug });
  const slugs = tagList.map((t) => t.slug);
  return db.select().from(tags).where(inArray(tags.slug, slugs));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The tag ids a post contributes to the public `tags.postCount` / `lastUsedAt`.
 * Only a public post counts: those two columns feed /tags/search, /tags/trending
 * and the explore cloud, which anyone can read, so a private or followers-only
 * post counted there leaks that it was written (and what it was about). The
 * tag row itself is still created for every post — hydration renders the
 * author's own tags from it — it just stays at 0 until a public post uses it.
 */
export function countedTagIds(post: Pick<PostRow, 'visibility' | 'tagIds'>): string[] {
  return post.visibility === 'public' ? post.tagIds : [];
}

/**
 * Move tag counters from one counted set to the next (see `countedTagIds`):
 * +1 and a fresh `lastUsedAt` for every added id, -1 for every removed one.
 * Pass the caller's transaction so the counters commit with the post row.
 */
export async function syncTagCounts(
  previousTagIds: string[],
  nextTagIds: string[],
  executor: typeof db | Tx = db,
): Promise<void> {
  const previous = new Set(previousTagIds);
  const next = new Set(nextTagIds);

  const added = nextTagIds.filter((id) => !previous.has(id));
  const removed = previousTagIds.filter((id) => !next.has(id));

  if (added.length) {
    await executor
      .update(tags)
      .set({ postCount: sql`${tags.postCount} + 1`, lastUsedAt: new Date() })
      .where(inArray(tags.id, added));
  }
  if (removed.length) {
    await executor
      .update(tags)
      .set({ postCount: sql`${tags.postCount} - 1` })
      .where(inArray(tags.id, removed));
  }
}
