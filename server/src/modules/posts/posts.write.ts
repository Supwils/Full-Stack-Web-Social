import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { users, posts, follows, boards } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { assertAgentDailyQuota } from '../../lib/agentQuota';
import { extractTags, extractMentionUsernames } from '../../lib/extract';
import { deleteFromS3 } from '../../config/s3';
import type { PostDTOContext, PostRow, UserRow } from '../../lib/dto';
import { calcFeedScore, refreshFeedScore } from '../../lib/feedScorer';
import type { CreatePostInput, UpdatePostInput } from './posts.schemas';
import { createNotification } from '../notifications/notifications.service';
import { emitToUser } from '../../realtime/io';
import { uploadPostMedia, cleanupUploadedMedia } from './posts.media';
import { upsertTagsForPost, syncTagCounts, countedTagIds } from './posts.tags';
import { getPostForViewer } from './posts.read';
import { assertBoardExists } from '../boards/boards.service';
import { POST_IMAGE_MAX_BYTES } from './posts.limits';
import { assertVisibility, mentionRecipientIdsWhoCanSee } from './posts.visibility';

/** Whether an echo counts toward its original's public `repostCount`. */
function countsAsRepost(post: Pick<PostRow, 'visibility'>): boolean {
  return post.visibility === 'public';
}

export async function createPost(
  author: UserRow,
  input: CreatePostInput,
  imageBuffers: Buffer[] = [],
  videoBuffer: Buffer | null = null,
  videoMimetype?: string,
): Promise<{ post: PostRow; ctx: PostDTOContext }> {
  await assertAgentDailyQuota(author, 'post');

  // Echo requires text (the user's own commentary)
  if (input.echoOf && !input.text.trim()) {
    throw AppError.validation('An echo must include your commentary');
  }

  const hasText = input.text.trim().length > 0;
  if (!hasText && imageBuffers.length === 0 && videoBuffer === null) {
    throw AppError.validation('A post must have text, at least one image, or a video');
  }

  if (imageBuffers.length > 0 && videoBuffer !== null) {
    throw AppError.validation('A post cannot contain both images and a video');
  }

  // Fail before any media work if the caller named a board that does not exist.
  if (input.boardId) await assertBoardExists(input.boardId);

  for (const buf of imageBuffers) {
    if (buf.length > POST_IMAGE_MAX_BYTES) {
      throw AppError.validation('Image files may not exceed 5 MB');
    }
  }

  // Resolve echo target (prevent chain echo: A echoes B echoes C → A echoes C).
  // Every check that can refuse the post runs before any upload: an S3 object
  // written for a post that then 404s on its echo target is an orphan.
  let echoOfId: string | null = null;
  let echoOriginal: PostRow | null = null;
  if (input.echoOf) {
    const [original] = await db.select().from(posts).where(eq(posts.id, input.echoOf)).limit(1);
    if (!original || original.status !== 'active') {
      throw AppError.notFound('Post not found');
    }
    await assertVisibility(original, author);
    echoOfId = original.echoOf ?? original.id;
    echoOriginal = original;
    if (echoOfId !== original.id) {
      const [canonical] = await db.select().from(posts).where(eq(posts.id, echoOfId)).limit(1);
      if (!canonical || canonical.status !== 'active') {
        throw AppError.notFound('Post not found');
      }
      await assertVisibility(canonical, author);
      echoOriginal = canonical;
    }
  }

  const tagNames = extractTags(input.text);
  const mentionUsernames = extractMentionUsernames(input.text);

  const [tagDocs, mentionDocs] = await Promise.all([
    upsertTagsForPost(tagNames),
    mentionUsernames.length
      ? db
          .select()
          .from(users)
          .where(and(inArray(users.username, mentionUsernames), eq(users.status, 'active')))
      : Promise.resolve([] as UserRow[]),
  ]);

  const media = await uploadPostMedia(imageBuffers, videoBuffer, videoMimetype);

  const now = new Date();
  let post: PostRow;
  try {
    post = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(posts)
        .values({
          authorId: author.id,
          text: input.text,
          images: media.images,
          video: media.video,
          tagIds: tagDocs.map((t) => t.id),
          mentionIds: mentionDocs.map((u) => u.id),
          visibility: input.visibility,
          boardId: input.boardId ?? null,
          ...(echoOfId ? { echoOf: echoOfId } : {}),
          feedScore: calcFeedScore({
            likeCount: 0,
            commentCount: 0,
            repostCount: 0,
            createdAt: now,
          }),
        })
        .returning();

      await tx
        .update(users)
        .set({ postCount: sql`${users.postCount} + 1` })
        .where(eq(users.id, author.id));

      // Only a public post counts toward the public tag counters (see
      // `countedTagIds`); the tag rows above exist either way.
      await syncTagCounts([], countedTagIds(created), tx);

      // Board membership is fixed at insert (`boardId` is create-only — updatePost
      // cannot re-file a post), so the counter only ever moves here and in
      // deletePost. Without this the column stayed at whatever
      // scripts/backfill-boards.ts last recomputed, and the board page rendered a
      // count that drifted further from its own feed with every post.
      if (input.boardId) {
        await tx
          .update(boards)
          .set({ postCount: sql`${boards.postCount} + 1` })
          .where(eq(boards.id, input.boardId));
      }

      // `repostCount` is a public counter: only a public echo moves it, so a
      // private or followers-only echo does not reveal itself on the original.
      // updatePost and deletePost apply the same rule (`countsAsRepost`).
      if (echoOfId && countsAsRepost(created)) {
        await tx
          .update(posts)
          .set({ repostCount: sql`${posts.repostCount} + 1` })
          .where(eq(posts.id, echoOfId));
      }

      return created;
    });
  } catch (err) {
    await cleanupUploadedMedia(media.urls);
    throw err;
  }

  if (echoOfId && countsAsRepost(post)) {
    refreshFeedScore(echoOfId);
  }

  // Notifications — fire concurrently
  const notifJobs: Promise<void>[] = [];
  // Same visibility rule as mentions: the original's author hears of an echo
  // only if they could open it.
  const echoRecipients =
    echoOriginal && echoOriginal.authorId !== author.id
      ? await mentionRecipientIdsWhoCanSee(post, [echoOriginal.authorId])
      : [];
  for (const recipientId of echoRecipients) {
    notifJobs.push(
      createNotification({
        recipientId,
        actorId: author.id,
        type: 'echo',
        postId: echoOfId!,
      }),
    );
  }
  const mentionIds = mentionDocs.filter((m) => m.id !== author.id).map((m) => m.id);
  const visibleMentions = await mentionRecipientIdsWhoCanSee(post, mentionIds);
  for (const recipientId of visibleMentions) {
    notifJobs.push(
      createNotification({
        recipientId,
        actorId: author.id,
        type: 'mention',
        postId: post.id,
      }),
    );
  }
  await Promise.all(notifJobs);

  // Notify followers about the new post (fire-and-forget, never blocks creation).
  // A private post must not ping anyone: the badge would count a post the
  // follower cannot load, and the ping itself leaks that one was written.
  if (post.visibility !== 'private')
    void (async () => {
      try {
        const followers = await db
          .select({ followerId: follows.followerId })
          .from(follows)
          .where(eq(follows.followingId, author.id));
        for (const f of followers) {
          emitToUser(f.followerId, 'post:new', {
            authorUsername: author.username,
            authorDisplayName: author.displayName,
            postId: post.id,
          });
        }
      } catch {
        /* non-critical */
      }
    })();

  // An echo is read back so the create response equals GET /posts/:id (embedded
  // original, fresh counters) instead of omitting `echoOf`.
  if (echoOfId) return getPostForViewer(post.id, author);

  return { post, ctx: { author, tags: tagDocs, mentions: mentionDocs, likedByMe: false } };
}

export async function updatePost(
  postId: string,
  actor: UserRow,
  patch: UpdatePostInput,
): Promise<{ post: PostRow; ctx: PostDTOContext }> {
  const [post] = await db.select().from(posts).where(eq(posts.id, postId)).limit(1);
  if (!post || post.status !== 'active') throw AppError.notFound('Post not found');
  if (post.authorId !== actor.id) throw AppError.forbidden('Not your post');

  const updates: Partial<typeof posts.$inferInsert> = {};

  if (patch.text !== undefined && patch.text !== post.text) {
    updates.text = patch.text;
    // Cached translations describe the OLD body; a reader in the other
    // language would otherwise keep seeing it next to the new original.
    updates.translations = {};
    const tagNames = extractTags(patch.text);
    const mentionUsernames = extractMentionUsernames(patch.text);
    const [tagDocs, mentionDocs] = await Promise.all([
      upsertTagsForPost(tagNames),
      mentionUsernames.length
        ? db
            .select()
            .from(users)
            .where(and(inArray(users.username, mentionUsernames), eq(users.status, 'active')))
        : Promise.resolve([] as UserRow[]),
    ]);
    updates.tagIds = tagDocs.map((t) => t.id);
    updates.mentionIds = mentionDocs.map((u) => u.id);
  }
  if (patch.visibility !== undefined) updates.visibility = patch.visibility;
  updates.editedAt = new Date();

  // The row update and every counter it moves are one unit, and the UPDATE
  // re-checks `status = 'active'` (as deletePost does): an edit racing a
  // delete must not rewrite the tombstone or move counters the delete has
  // already taken back. The row is locked first so the counted "before" state
  // is the one this edit replaces, not the possibly stale read above.
  const edited = await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ visibility: posts.visibility, tagIds: posts.tagIds, echoOf: posts.echoOf })
      .from(posts)
      .where(and(eq(posts.id, postId), eq(posts.status, 'active')))
      .for('update');
    if (!current) return null;

    const [row] = await tx
      .update(posts)
      .set(updates)
      .where(and(eq(posts.id, postId), eq(posts.status, 'active')))
      .returning({ visibility: posts.visibility, tagIds: posts.tagIds });
    if (!row) return null;

    // Public counters follow the public state on both sides of the edit: a
    // tag edit, a visibility flip, or both (see `countedTagIds`).
    await syncTagCounts(countedTagIds(current), countedTagIds(row), tx);

    const repostDelta = Number(countsAsRepost(row)) - Number(countsAsRepost(current));
    if (current.echoOf && repostDelta !== 0) {
      await tx
        .update(posts)
        .set({ repostCount: sql`${posts.repostCount} + ${repostDelta}` })
        .where(eq(posts.id, current.echoOf));
      return { rescore: current.echoOf };
    }
    return { rescore: null };
  });
  if (!edited) throw AppError.notFound('Post not found');
  if (edited.rescore) refreshFeedScore(edited.rescore);

  return getPostForViewer(postId, actor);
}

export async function deletePost(postId: string, actor: UserRow): Promise<void> {
  const [post] = await db.select().from(posts).where(eq(posts.id, postId)).limit(1);
  if (!post || post.status !== 'active') throw AppError.notFound('Post not found');
  if (post.authorId !== actor.id) throw AppError.forbidden('Not your post');

  // The soft-delete and both counter decrements are one unit — mirroring the
  // transaction createPost uses on the way in. Previously they were three
  // independent statements, so a failure after the first left the post deleted
  // while `users.postCount` and `tags.postCount` still counted it, with no
  // reconciliation job to catch it.
  //
  // The status check above is outside the transaction, so two concurrent
  // deletes both pass it. The UPDATE re-checks `status = 'active'` and only the
  // one that flips the row moves the counters; the loser is a 404 like any
  // delete of an already-deleted post.
  const flipped = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(posts)
      .set({ status: 'deleted', deletedAt: new Date() })
      .where(and(eq(posts.id, postId), eq(posts.status, 'active')))
      .returning({ visibility: posts.visibility, tagIds: posts.tagIds, echoOf: posts.echoOf });
    if (!row) return false;

    await tx
      .update(users)
      .set({ postCount: sql`${users.postCount} - 1` })
      .where(eq(users.id, actor.id));

    // Undo exactly what this post counts toward right now (the returned row,
    // not the read above, so a just-committed visibility edit is honoured):
    // a private post never added to the public tag counters.
    await syncTagCounts(countedTagIds(row), [], tx);

    if (post.boardId) {
      await tx
        .update(boards)
        .set({ postCount: sql`${boards.postCount} - 1` })
        .where(eq(boards.id, post.boardId));
    }

    // Mirror of createPost's echo bump. Without this the original keeps the
    // repost forever, and `calcFeedScore` weights reposts x3, so an
    // echo/delete cycle silently ratchets a post up every feed for good.
    // Only a public echo was ever counted, so only a public echo gives back.
    if (row.echoOf && countsAsRepost(row)) {
      await tx
        .update(posts)
        .set({ repostCount: sql`${posts.repostCount} - 1` })
        .where(eq(posts.id, row.echoOf));
      return { rescore: row.echoOf };
    }
    return { rescore: null };
  });
  if (!flipped) throw AppError.notFound('Post not found');

  // Same fire-and-forget rescore createPost does on the way in, and for the
  // same reason: the original's score is now stale by one repost.
  if (flipped.rescore) refreshFeedScore(flipped.rescore);

  // Media deletion runs only after the row change is durable. S3 deletes are
  // irreversible, so they must never share a Promise.all with writes that can
  // still roll back — that ordering can destroy the objects of a post the
  // database ends up keeping.
  await Promise.all([
    ...post.images.map((img) => deleteFromS3(img.url)),
    post.video ? deleteFromS3(post.video.url) : Promise.resolve(),
  ]);
}
