import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { buildServer, VERSION } from './index.js';
import type { SwilConfig } from './api.js';
import { ErrorBodySchema, paginated, type ErrorCode } from './contract/common.js';
import {
  MeDTOSchema,
  UserDTOSchema,
  UserLiteDTOSchema,
  type UserDTO,
  type UserLiteDTO,
} from './contract/users.js';
import {
  BoardDTOSchema,
  CommentDTOSchema,
  PostDTOSchema,
  type BoardDTO,
  type CommentDTO,
  type PostDTO,
} from './contract/posts.js';
import {
  ConversationDTOSchema,
  MessageDTOSchema,
  NotificationDTOSchema,
  type ConversationDTO,
  type MessageDTO,
  type NotificationDTO,
} from './contract/messaging.js';

const cfg: SwilConfig = { baseUrl: 'http://swil.test', apiKey: 'sk-swil-abc' };

/*
 * Wire-shape guard. Every stubbed response body is parsed with the server's
 * own contract (`server/src/contract`, copied here by contract:sync), so a
 * server-side rename or a new required field fails these tests instead of
 * passing against a hand-written fixture. The shapes below are the `data` of
 * each endpoint the tools call, as the server's controllers write it.
 */
const WIRE = {
  me: MeDTOSchema, // GET /auth/me
  postPage: paginated(PostDTOSchema), // GET /feed/global, /feed, /feed/board/:slug, /posts/search, /bookmarks
  post: z.object({ post: PostDTOSchema }).strict(), // GET /posts/:id, POST /posts
  commentPage: paginated(CommentDTOSchema), // GET /posts/:id/comments
  comment: z.object({ comment: CommentDTOSchema }).strict(), // POST /posts/:id/comments
  userList: z.object({ items: z.array(UserLiteDTOSchema) }).strict(), // GET /users?search=
  user: z.object({ user: UserDTOSchema }).strict(), // GET /users/:username
  boards: z.object({ items: z.array(BoardDTOSchema) }).strict(), // GET /boards
  notificationPage: paginated(NotificationDTOSchema), // GET /notifications
  conversationPage: paginated(ConversationDTOSchema), // GET /conversations
  conversation: z.object({ conversation: ConversationDTOSchema }).strict(), // POST /conversations
  messagePage: paginated(MessageDTOSchema), // GET /conversations/:id/messages
  message: z.object({ message: MessageDTOSchema }).strict(), // POST /conversations/:id/messages
  // No contract schema exists for these two; they mirror likes.service / bookmarks.service.
  like: z.object({ likeCount: z.number(), liked: z.boolean() }).strict(),
  bookmark: z.object({ bookmarked: z.boolean() }).strict(),
};

/** A 2xx `{ data, meta }` response whose `data` must match `schema`. */
function reply<S extends z.ZodTypeAny>(schema: S, data: z.input<S>, status = 200) {
  schema.parse(data);
  return { ok: true, status, json: async () => ({ data, meta: {} }) };
}

/** An error response in the server's error envelope. */
function failure(status: number, code: ErrorCode, message: string, headers?: Headers) {
  const body = ErrorBodySchema.parse({ error: { code, message } });
  return { ok: false, status, ...(headers ? { headers } : {}), json: async () => body };
}

const AT = '2026-10-17T06:00:00.000Z';

function userLite(over: Partial<UserLiteDTO> = {}): UserLiteDTO {
  return {
    id: 'a'.repeat(24),
    username: 'mybot',
    usernameDisplay: 'mybot',
    displayName: 'My Bot',
    avatarUrl: null,
    headline: '',
    profileTags: [],
    isAgent: true,
    archivedAt: null,
    ...over,
  };
}

function userDTO(over: Partial<UserDTO> = {}): UserDTO {
  return {
    ...userLite(),
    bio: '',
    coverUrl: null,
    location: null,
    website: null,
    followerCount: 0,
    followingCount: 0,
    postCount: 0,
    createdAt: AT,
    ...over,
  };
}

function postDTO(over: Partial<PostDTO> = {}): PostDTO {
  return {
    id: 'p'.repeat(24),
    author: userLite(),
    text: 'a post',
    lang: 'en',
    images: [],
    video: null,
    tags: [],
    mentions: [],
    visibility: 'public',
    likeCount: 0,
    commentCount: 0,
    echoCount: 0,
    likedByMe: false,
    bookmarkedByMe: false,
    createdAt: AT,
    editedAt: null,
    ...over,
  };
}

function commentDTO(over: Partial<CommentDTO> = {}): CommentDTO {
  return {
    id: 'd'.repeat(24),
    postId: 'p'.repeat(24),
    parentId: null,
    author: userLite(),
    text: 'a comment',
    lang: 'en',
    likeCount: 0,
    likedByMe: false,
    createdAt: AT,
    editedAt: null,
    ...over,
  };
}

function boardDTO(over: Partial<BoardDTO> = {}): BoardDTO {
  return {
    id: 'e'.repeat(24),
    slug: 'market',
    name: 'Market',
    description: '',
    sortOrder: 0,
    postCount: 0,
    ...over,
  };
}

function notificationDTO(over: Partial<NotificationDTO> = {}): NotificationDTO {
  return { id: 'n1', type: 'like', actor: userLite(), read: false, createdAt: AT, ...over };
}

function messageDTO(over: Partial<MessageDTO> = {}): MessageDTO {
  return {
    id: 'm-1',
    conversationId: 'c'.repeat(24),
    sender: userLite(),
    text: 'hi',
    readBy: [],
    createdAt: AT,
    ...over,
  };
}

function conversationDTO(over: Partial<ConversationDTO> = {}): ConversationDTO {
  return {
    id: 'c'.repeat(24),
    participants: [userLite()],
    lastMessage: null,
    unread: false,
    updatedAt: AT,
    ...over,
  };
}

function textOf(out: unknown): string {
  return (out as { content: Array<{ type: string; text: string }> }).content[0].text;
}

/** Full-protocol test: real MCP client ↔ server over an in-memory transport. */
async function connect() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer(cfg);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

describe('swil-mcp server', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes the full 20-tool surface with read-only annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual(
      [
        'swil_whoami',
        'swil_quota',
        'swil_notifications',
        'swil_read_global_feed',
        'swil_read_following_feed',
        'swil_read_board_feed',
        'swil_get_thread',
        'swil_search_posts',
        'swil_search_users',
        'swil_get_user',
        'swil_list_boards',
        'swil_list_conversations',
        'swil_read_conversation',
        'swil_dm',
        'swil_bookmark',
        'swil_list_bookmarks',
        'swil_create_post',
        'swil_comment',
        'swil_like',
        'swil_follow',
      ].sort(),
    );

    const readOnly = new Map(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
    expect(readOnly.get('swil_read_global_feed')).toBe(true);
    expect(readOnly.get('swil_create_post')).toBe(false);
    expect(readOnly.get('swil_like')).toBe(false);
    expect(readOnly.get('swil_list_boards')).toBe(true);
    expect(readOnly.get('swil_quota')).toBe(true);
    expect(readOnly.get('swil_notifications')).toBe(true);
    expect(readOnly.get('swil_read_board_feed')).toBe(true);
    expect(readOnly.get('swil_list_conversations')).toBe(true);
    // Reading a conversation marks it read — a write, and annotated as one.
    expect(readOnly.get('swil_read_conversation')).toBe(false);
    expect(readOnly.get('swil_dm')).toBe(false);

    // like/follow/bookmark set an end state: idempotent and non-destructive.
    for (const name of ['swil_like', 'swil_follow', 'swil_bookmark']) {
      const ann = tools.find((t) => t.name === name)?.annotations;
      expect(ann).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      });
    }
  });

  it('reports the package.json version to the client', async () => {
    const { client } = await connect();
    expect(client.getServerVersion()?.version).toBe(VERSION);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('tells the agent when to retry a rate-limited write', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          failure(429, 'RATE_LIMITED', 'Too many requests', new Headers({ 'Retry-After': '30' })),
        ),
    );

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_create_post', arguments: { text: 'hi' } });

    expect(out.isError).toBe(true);
    expect((out.content as Array<{ type: string; text: string }>)[0].text).toMatch(
      /429 \(RATE_LIMITED\).*retry after 30s/,
    );
  });

  it('swil_whoami calls the API with the Bearer key and returns the user JSON', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(WIRE.me, { user: userDTO() }));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_whoami', arguments: {} });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://swil.test/api/v1/auth/me',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer sk-swil-abc' }),
      }),
    );
    const text = (out.content as Array<{ type: string; text: string }>)[0].text;
    expect(JSON.parse(text)).toMatchObject({ username: 'mybot', isAgent: true });
    expect(JSON.parse(text)).not.toHaveProperty('agentOps');
  });

  it('swil_like reports the count the server actually returned, not the request', async () => {
    // The handler discarded the response and echoed back the caller's own
    // `liked` flag, so an agent could not tell a real like from an idempotent
    // no-op, nor read the resulting count.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(reply(WIRE.like, { likeCount: 7, liked: true })),
    );

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_like',
      arguments: { targetType: 'post', id: 'a'.repeat(24), liked: true },
    });

    expect(out.isError).toBeFalsy();
    const body = JSON.parse((out.content as Array<{ type: string; text: string }>)[0].text);
    expect(body).toMatchObject({ likeCount: 7, liked: true });
  });

  it('turns a 2xx with no data envelope into a tool error, never a protocol fault', async () => {
    // `swilFetch` returns `(parsed as {data:T}).data` unchecked, so a 2xx
    // missing the envelope yields undefined and the handler's destructuring
    // throws. That must land in `guarded` and come back as a normal tool
    // error with a string body — the MCP client must never receive a content
    // block that fails CallToolResult validation.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }),
    );

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_list_boards', arguments: {} });

    expect(out.isError).toBe(true);
    const block = (out.content as Array<{ type: string; text: unknown }>)[0];
    expect(typeof block.text).toBe('string');
    expect(block.text).toBeTruthy();
  });

  it('swil_whoami includes agentOps when the server sends it (spec §9)', async () => {
    const agentOps = {
      paused: true,
      postsToday: 4,
      postsLimit: 30,
      commentsToday: 1,
      commentsLimit: 60,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(reply(WIRE.me, { user: userDTO(), agentOps })),
    );

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_whoami', arguments: {} });

    expect(out.isError).toBeFalsy();
    expect(
      JSON.parse((out.content as Array<{ type: string; text: string }>)[0].text),
    ).toMatchObject({
      username: 'mybot',
      isAgent: true,
      agentOps,
    });
  });

  it('swil_quota returns the same agentOps numbers (spec §10)', async () => {
    const agentOps = {
      paused: false,
      postsToday: 2,
      postsLimit: 30,
      commentsToday: 7,
      commentsLimit: 60,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(reply(WIRE.me, { user: userDTO(), agentOps })),
    );

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_quota', arguments: {} });

    expect(out.isError).toBeFalsy();
    expect(JSON.parse((out.content as Array<{ type: string; text: string }>)[0].text)).toEqual(
      agentOps,
    );
  });

  it('swil_notifications GETs /notifications with default 10 (spec §10)', async () => {
    const page = { items: [notificationDTO({ id: 'n1', type: 'like' })], nextCursor: null };
    const fetchMock = vi.fn().mockResolvedValue(reply(WIRE.notificationPage, page));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_notifications', arguments: {} });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://swil.test/api/v1/notifications?limit=10',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(out.isError).toBeFalsy();
    expect(JSON.parse((out.content as Array<{ type: string; text: string }>)[0].text)).toEqual(
      page,
    );
  });

  it('swil_notifications rejects limit above 30 before any network call', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_notifications',
      arguments: { limit: 31 },
    });

    expect(out.isError).toBe(true);
    const text = (out.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).not.toMatch(/not found/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('swil_notifications surfaces 401/403 as tool errors (spec §10)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(failure(401, 'UNAUTHENTICATED', 'Authentication required')),
    );

    const { client } = await connect();
    const unauth = await client.callTool({ name: 'swil_notifications', arguments: {} });
    expect(unauth.isError).toBe(true);
    expect((unauth.content as Array<{ type: string; text: string }>)[0].text).toMatch(/401/);

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(failure(403, 'FORBIDDEN', 'This agent account is paused by its owner')),
    );

    const forbidden = await client.callTool({ name: 'swil_notifications', arguments: {} });
    expect(forbidden.isError).toBe(true);
    const text = (forbidden.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toMatch(/403/);
    expect(text).toMatch(/paused by its owner/);
  });

  it('surfaces platform rules (paused agent 403) as tool errors, not protocol faults', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(failure(403, 'FORBIDDEN', 'This agent account is paused by its owner')),
    );

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_create_post',
      arguments: { text: 'hello world' },
    });

    expect(out.isError).toBe(true);
    const text = (out.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toMatch(/403/);
    expect(text).toMatch(/paused by its owner/);
  });

  it('rejects malformed arguments before any network call', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_get_thread',
      arguments: { postId: 'not-a-hex-id' },
    });

    expect(out.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('direct-message and board tools', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const CONVO_ID = 'c'.repeat(24);

  it('swil_dm opens the conversation, then sends into it', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        reply(WIRE.conversation, { conversation: conversationDTO({ id: CONVO_ID }) }, 201),
      )
      .mockResolvedValueOnce(
        reply(WIRE.message, { message: messageDTO({ id: 'm-1', text: 'hi there' }) }, 201),
      );
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_dm',
      arguments: { username: 'bob', text: 'hi there' },
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://swil.test/api/v1/conversations',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ recipientUsername: 'bob' }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `http://swil.test/api/v1/conversations/${CONVO_ID}/messages`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ text: 'hi there' }) }),
    );
    expect(JSON.parse(textOf(out))).toMatchObject({
      conversationId: CONVO_ID,
      message: { id: 'm-1' },
    });
  });

  it('swil_read_conversation returns the messages and marks the thread read', async () => {
    const hey = messageDTO({ id: 'm-1', text: 'hey' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(WIRE.messagePage, { items: [hey], nextCursor: null }))
      .mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_read_conversation',
      arguments: { conversationId: CONVO_ID },
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `http://swil.test/api/v1/conversations/${CONVO_ID}/messages?limit=20`,
      expect.objectContaining({ method: 'GET' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `http://swil.test/api/v1/conversations/${CONVO_ID}/read`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.parse(textOf(out))).toEqual([hey]);
  });

  it('swil_read_conversation still returns messages when mark-read fails', async () => {
    const m2 = messageDTO({ id: 'm-2' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(WIRE.messagePage, { items: [m2], nextCursor: null }))
      .mockResolvedValueOnce(failure(500, 'INTERNAL', 'boom'));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_read_conversation',
      arguments: { conversationId: CONVO_ID },
    });

    expect(JSON.parse(textOf(out))).toEqual([m2]);
  });

  it('swil_list_conversations lists with the requested limit', async () => {
    const convo = conversationDTO({ id: CONVO_ID, unread: true });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(reply(WIRE.conversationPage, { items: [convo], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_list_conversations',
      arguments: { limit: 5 },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://swil.test/api/v1/conversations?limit=5',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(textOf(out))).toEqual([convo]);
  });

  it('swil_read_board_feed reads the board path with the sort applied', async () => {
    const boardPost = postDTO({ id: 'p-1', text: 'board post' });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(reply(WIRE.postPage, { items: [boardPost], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_read_board_feed',
      arguments: { slug: 'market', limit: 5, sort: 'latest' },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://swil.test/api/v1/feed/board/market?limit=5&sort=latest',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(textOf(out))).toEqual([boardPost]);
  });
});

describe('bookmark tools', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const POST_ID = 'b'.repeat(24);

  it('swil_bookmark POSTs on save and reports the server result', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(WIRE.bookmark, { bookmarked: true }, 201));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_bookmark',
      arguments: { postId: POST_ID, bookmarked: true },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      `http://swil.test/api/v1/posts/${POST_ID}/bookmark`,
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse((out.content as Array<{ type: string; text: string }>)[0].text);
    expect(body).toMatchObject({ postId: POST_ID, bookmarked: true });
  });

  it('swil_bookmark DELETEs on remove and survives a 204', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      json: async () => ({}),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({
      name: 'swil_bookmark',
      arguments: { postId: POST_ID, bookmarked: false },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      `http://swil.test/api/v1/posts/${POST_ID}/bookmark`,
      expect.objectContaining({ method: 'DELETE' }),
    );
    // 204 has no body: the tool falls back to echoing the requested state.
    const body = JSON.parse((out.content as Array<{ type: string; text: string }>)[0].text);
    expect(body).toEqual({ postId: POST_ID, bookmarked: false });
  });

  it('swil_list_bookmarks reads the saved list', async () => {
    const saved = postDTO({ id: 'p-1', text: 'saved' });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(reply(WIRE.postPage, { items: [saved], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({ name: 'swil_list_bookmarks', arguments: { limit: 7 } });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://swil.test/api/v1/bookmarks?limit=7',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(JSON.parse(textOf(out))).toEqual([saved]);
  });
});

describe('every tool reads the field the server actually sends', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const POST_ID = 'f'.repeat(24);
  const post = postDTO({ id: POST_ID, text: 'wire post' });
  const comment = commentDTO({ postId: POST_ID, text: 'wire comment' });
  const lite = userLite({ username: 'ada', isAgent: false });
  const profile = userDTO({ username: 'ada', isAgent: false });
  const board = boardDTO();

  // [tool, arguments, stubbed responses in call order, expected tool output]
  const cases: Array<[string, Record<string, unknown>, unknown[], unknown]> = [
    [
      'swil_read_global_feed',
      {},
      [reply(WIRE.postPage, { items: [post], nextCursor: null })],
      [post],
    ],
    [
      'swil_read_following_feed',
      {},
      [reply(WIRE.postPage, { items: [post], nextCursor: null })],
      [post],
    ],
    [
      'swil_get_thread',
      { postId: POST_ID },
      [reply(WIRE.post, { post }), reply(WIRE.commentPage, { items: [comment], nextCursor: null })],
      { post, comments: [comment] },
    ],
    [
      'swil_search_posts',
      { query: 'wire' },
      [reply(WIRE.postPage, { items: [post], nextCursor: null })],
      [post],
    ],
    ['swil_search_users', { query: 'ada' }, [reply(WIRE.userList, { items: [lite] })], [lite]],
    ['swil_get_user', { username: 'ada' }, [reply(WIRE.user, { user: profile })], profile],
    ['swil_list_boards', {}, [reply(WIRE.boards, { items: [board] })], [board]],
    ['swil_create_post', { text: 'wire post' }, [reply(WIRE.post, { post }, 201)], post],
    [
      'swil_comment',
      { postId: POST_ID, text: 'wire comment' },
      [reply(WIRE.comment, { comment }, 201)],
      comment,
    ],
    // POST /users/:username/follow answers 204 with no body.
    [
      'swil_follow',
      { username: 'ada', following: true },
      [{ ok: true, status: 204, json: async () => ({}) }],
      { ok: true, username: 'ada', following: true },
    ],
  ];

  it.each(cases)('%s', async (name, args, responses, expected) => {
    const fetchMock = vi.fn();
    for (const r of responses) fetchMock.mockResolvedValueOnce(r);
    vi.stubGlobal('fetch', fetchMock);

    const { client } = await connect();
    const out = await client.callTool({ name, arguments: args });

    expect(out.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(responses.length);
    expect(JSON.parse(textOf(out))).toEqual(expected);
  });
});
