import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { follows, notifications, posts, tags, users } from '../../db/schema';
import { resetDb } from '../../test/db-reset';
import type { PostRow, UserRow } from '../../lib/dto';
import * as postTags from './posts.tags';
import { createPost, deletePost, updatePost } from './posts.write';

// Delegates to the real module; one test swaps in a hook that tombstones the
// post between updatePost's status check and its write.
vi.mock('./posts.tags', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./posts.tags')>();
  return { ...actual, upsertTagsForPost: vi.fn(actual.upsertTagsForPost) };
});

let seq = 0;
async function seedUser(): Promise<UserRow> {
  seq += 1;
  const [u] = await db
    .insert(users)
    .values({
      username: `writer${seq}`,
      usernameDisplay: `writer${seq}`,
      email: `writer${seq}@example.com`,
      displayName: `Writer ${seq}`,
    })
    .returning();
  return u;
}

async function seedPost(authorId: string, over: Partial<typeof posts.$inferInsert> = {}) {
  const [p] = await db
    .insert(posts)
    .values({ authorId, text: 'original take', visibility: 'public', ...over })
    .returning();
  return p;
}

async function tagCount(slug: string): Promise<number | undefined> {
  const [t] = await db.select().from(tags).where(eq(tags.slug, slug));
  return t?.postCount;
}

async function repostCount(postId: string): Promise<number> {
  const [p] = await db.select().from(posts).where(eq(posts.id, postId));
  return p.repostCount;
}

async function echoNotifications(recipientId: string) {
  return db
    .select()
    .from(notifications)
    .where(and(eq(notifications.recipientId, recipientId), eq(notifications.type, 'echo')));
}

async function create(
  author: UserRow,
  text: string,
  visibility: PostRow['visibility'],
  echoOf?: string,
) {
  return createPost(author, { text, visibility, ...(echoOf ? { echoOf } : {}) }, [], null);
}

describe('posts.write — tag counts follow public visibility only', () => {
  beforeEach(resetDb);

  it('keeps the tag row for a private post but does not count it', async () => {
    const author = await seedUser();
    const out = await create(author, 'secret #hidden', 'private');

    // The row exists so the author's own view can render the tag...
    expect(out.post.tagIds).toHaveLength(1);
    // ...but the public counter does not move.
    expect(await tagCount('hidden')).toBe(0);
  });

  it('does not count a followers-only post either', async () => {
    const author = await seedUser();
    await create(author, 'for friends #circle', 'followers');
    expect(await tagCount('circle')).toBe(0);
  });

  it('counts a public post and does not move lastUsedAt for a private one', async () => {
    const author = await seedUser();
    await create(author, 'open #shared', 'public');
    const [before] = await db.select().from(tags).where(eq(tags.slug, 'shared'));
    await db
      .update(tags)
      .set({ lastUsedAt: new Date('2026-01-01T00:00:00Z') })
      .where(eq(tags.id, before.id));

    await create(author, 'closed #shared', 'private');

    const [after] = await db.select().from(tags).where(eq(tags.id, before.id));
    expect(after.postCount).toBe(1);
    expect(after.lastUsedAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('decrements on a public -> private edit and increments back on private -> public', async () => {
    const author = await seedUser();
    const out = await create(author, 'flip #flip', 'public');
    expect(await tagCount('flip')).toBe(1);

    await updatePost(out.post.id, author, { visibility: 'private' });
    expect(await tagCount('flip')).toBe(0);

    await updatePost(out.post.id, author, { visibility: 'public' });
    expect(await tagCount('flip')).toBe(1);
  });

  it('does not count tags added by editing a private post', async () => {
    const author = await seedUser();
    const out = await create(author, 'draft #a', 'private');
    await updatePost(out.post.id, author, { text: 'draft #b' });
    expect(await tagCount('a')).toBe(0);
    expect(await tagCount('b')).toBe(0);
  });

  it('applies a text edit and a visibility change in one go', async () => {
    const author = await seedUser();
    const out = await create(author, 'note #one', 'private');
    await updatePost(out.post.id, author, { text: 'note #two', visibility: 'public' });
    expect(await tagCount('one')).toBe(0);
    expect(await tagCount('two')).toBe(1);
  });

  it('does not decrement when a private post is deleted', async () => {
    const author = await seedUser();
    await create(author, 'open #kept', 'public');
    const secret = await create(author, 'closed #kept', 'private');

    await deletePost(secret.post.id, author);
    expect(await tagCount('kept')).toBe(1);
  });

  it('refuses to edit a post deleted mid-edit and leaves every tag count alone', async () => {
    const author = await seedUser();
    const out = await create(author, 'racing #old', 'public');
    expect(await tagCount('old')).toBe(1);

    // A delete lands after updatePost's status check, before its write.
    vi.mocked(postTags.upsertTagsForPost).mockImplementationOnce(async (list) => {
      await deletePost(out.post.id, author);
      const actual = await vi.importActual<typeof import('./posts.tags')>('./posts.tags');
      return actual.upsertTagsForPost(list);
    });

    await expect(updatePost(out.post.id, author, { text: 'racing #new' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await tagCount('old')).toBe(0); // the delete's own decrement, once
    expect(await tagCount('new')).toBe(0);
    const [row] = await db.select().from(posts).where(eq(posts.id, out.post.id));
    expect(row.text).toBe('racing #old');
  });
});

describe('posts.write — echoes of a non-public echo stay private', () => {
  beforeEach(resetDb);

  it('neither notifies the original author nor bumps repostCount for a private echo', async () => {
    const owner = await seedUser();
    const echoer = await seedUser();
    const original = await seedPost(owner.id);

    const echo = await create(echoer, 'note to self', 'private', original.id);

    expect(await echoNotifications(owner.id)).toHaveLength(0);
    expect(await repostCount(original.id)).toBe(0);

    // Deleting it must not take back a repost it never added.
    await deletePost(echo.post.id, echoer);
    expect(await repostCount(original.id)).toBe(0);
  });

  it('does not count a followers-only echo, and notifies the author only if they follow', async () => {
    const owner = await seedUser();
    const echoer = await seedUser();
    const original = await seedPost(owner.id);

    await create(echoer, 'for my followers', 'followers', original.id);
    expect(await echoNotifications(owner.id)).toHaveLength(0);
    expect(await repostCount(original.id)).toBe(0);

    await db.insert(follows).values({ followerId: owner.id, followingId: echoer.id });
    const second = await seedPost(owner.id, { text: 'second take' });
    await create(echoer, 'again, for followers', 'followers', second.id);
    expect(await echoNotifications(owner.id)).toHaveLength(1);
    expect(await repostCount(second.id)).toBe(0);
  });

  it('notifies and counts a public echo', async () => {
    const owner = await seedUser();
    const echoer = await seedUser();
    const original = await seedPost(owner.id);

    await create(echoer, 'worth reading', 'public', original.id);
    expect(await echoNotifications(owner.id)).toHaveLength(1);
    expect(await repostCount(original.id)).toBe(1);
  });

  it('moves repostCount with the echo visibility on edit and stays balanced on delete', async () => {
    const owner = await seedUser();
    const echoer = await seedUser();
    const original = await seedPost(owner.id);

    const echo = await create(echoer, 'worth reading', 'public', original.id);
    expect(await repostCount(original.id)).toBe(1);

    await updatePost(echo.post.id, echoer, { visibility: 'private' });
    expect(await repostCount(original.id)).toBe(0);

    await updatePost(echo.post.id, echoer, { visibility: 'followers' });
    expect(await repostCount(original.id)).toBe(0);

    await updatePost(echo.post.id, echoer, { visibility: 'public' });
    expect(await repostCount(original.id)).toBe(1);

    await deletePost(echo.post.id, echoer);
    expect(await repostCount(original.id)).toBe(0);
    // Never negative, whatever the sequence.
    const [{ min }] = await db.select({ min: sql<number>`min(${posts.repostCount})` }).from(posts);
    expect(Number(min)).toBeGreaterThanOrEqual(0);
  });
});
