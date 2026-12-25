import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import { cursor, fields, id, ids, instant, nonempty, read, society, write } from '../operation.js'

const postId = { postId: id }
const comment = { commentId: id }
const poll = { pollId: id }
const sender = z
  .enum(['admin', 'admin-society', 'board-member', 'board-society', 'resident'])
  .describe('Use an allowed role. The -society roles speak as the association.')
const scope = { societyId: id.optional(), societyIds: ids.optional() }
function scopeQuery(a: { societyId?: string; societyIds?: string[] }) {
  if (a.societyId && a.societyIds) throw new BoappaError('Choose either societyId or societyIds.')
  return { societiesIds: a.societyId ?? a.societyIds?.join(';') }
}

const postInput = {
  ...society,
  role: sender,
  audience: z
    .enum(['all', 'board', 'admins', 'board-and-admins', 'selected'])
    .describe(
      'Explicit audience. selected requires groupIds or userIds. all publishes to the whole BRF.',
    ),
  groupIds: z.array(id).default([]),
  userIds: z.array(id).default([]),
  message: z.string().default(''),
  isAlert: z.boolean().default(false),
  isCommentDisabled: z.boolean().default(false),
  publishAt: instant.optional().describe('Schedule a future publication. Omit to publish now.'),
  mediaIds: z.array(id).default([]),
  documentIds: z.array(id).default([]),
  pollIds: z.array(id).default([]),
  eventIds: z.array(id).default([]),
}

const pollBody = {
  title: nonempty,
  type: z.enum(['per-user', 'per-unit']).default('per-user'),
  anonymous: z.boolean().default(true),
  options: z.array(z.strictObject({ id: id.optional(), text: nonempty })).min(2),
}

export const postsOperations = [
  read(
    'feed',
    'Search the association feed by text, sender type or alerts. Pass nextCursor as cursor to continue.',
    {
      ...scope,
      search: nonempty.optional(),
      isAlert: z.boolean().optional(),
      resident: z.boolean().optional(),
      boardMember: z.boolean().optional(),
      cursor,
    },
    (a) =>
      get('/posts/feed', {
        ...scopeQuery(a),
        search: a.search,
        isAlert: a.isAlert || undefined,
        resident: a.resident || undefined,
        boardMember: a.boardMember || undefined,
        cursor: a.cursor,
      }),
  ),
  read('posts.pinned', 'Pinned notices, optionally scoped to specific associations.', scope, (a) =>
    get('/posts/pinned', scopeQuery(a)),
  ),
  read('posts.scheduled', 'List scheduled posts for this account.', {}, () =>
    get('/posts/scheduled'),
  ),
  read(
    'posts.get',
    'Read a post, its attachments, permissions, poll and comment counts.',
    postId,
    (a) => get(`/posts/${a.postId}`),
  ),
  read('posts.editable', 'Get the editable fields of a post before updating.', postId, (a) =>
    get(`/posts/post/${a.postId}`),
  ),
  read(
    'posts.readers',
    'Who has read this post? Use nextCursor for the next page.',
    { ...postId, cursor },
    (a) => get(`/posts/${a.postId}/readers`, { cursor: a.cursor }),
  ),
  read('posts.likes', 'List members who liked a post.', { ...postId, cursor }, (a) =>
    get(`/posts/${a.postId}/likers`, { cursor: a.cursor }),
  ),
  write(
    'posts.create',
    'Publish or schedule an inlägg. Choose a sender role and audience explicitly. Attach uploaded IDs as needed.',
    postInput,
    (a, me) => {
      if (
        !a.message.trim() &&
        !a.documentIds.length &&
        !a.mediaIds.length &&
        !a.pollIds.length &&
        !a.eventIds.length
      )
        throw new BoappaError('Supply a post message or at least one attachment.')
      const selected = a.groupIds.length + a.userIds.length > 0
      if (selected !== (a.audience === 'selected'))
        throw new BoappaError(
          'Use audience selected together with at least one groupId or userId, or omit both lists for other audiences.',
        )
      if (a.publishAt && Date.parse(a.publishAt) <= Date.now())
        throw new BoappaError('A scheduled post must be in the future.')
      return post('/posts/post', {
        author: me,
        society: a.societyId,
        role: a.role,
        message: a.message,
        isAlert: a.isAlert,
        isCommentDisabled: a.isCommentDisabled,
        groupsIds: a.groupIds,
        accessUsersIds: a.userIds,
        accessBoardMember: ['board', 'board-and-admins'].includes(a.audience),
        accessAdminMember: ['admins', 'board-and-admins'].includes(a.audience),
        documentsIds: a.documentIds,
        eventsIds: a.eventIds,
        pollIds: a.pollIds,
        media: a.mediaIds,
        publishAt: a.publishAt && new Date(a.publishAt).toISOString(),
      })
    },
  ),
  write(
    'posts.update',
    'Edit fields from posts.editable. publishAt accepts ISO time or null to publish a scheduled post now. Keep the existing audience unless changing it deliberately.',
    { ...postId, fields },
    (a) => patch(`/posts/post/${a.postId}`, a.fields),
  ),
  write(
    'posts.pin',
    'Pin (true) or unpin (false) a post.',
    { ...postId, value: z.boolean() },
    (a) => post(`/posts/toggle-pin/${a.postId}`, { value: a.value }),
  ),
  write('posts.like', 'Like or unlike a post.', { ...postId, value: z.boolean() }, (a) =>
    post(`/posts/toggle-like/${a.postId}`, { value: a.value }),
  ),
  write('posts.report', 'Report a post to Boappa.', { ...postId, message: nonempty }, (a) =>
    post(`/posts/report/${a.postId}`, { message: a.message }),
  ),
  write('posts.delete', 'Delete a published or scheduled post.', postId, (a) =>
    del(`/posts/post/${a.postId}`),
  ),
  read(
    'comments',
    'Read discussion and allowed sender roles. Use target comment ID or earlierCursor/laterCursor as cursor.',
    { ...postId, cursor, target: id.optional() },
    (a) => {
      if (a.cursor && a.target) throw new BoappaError('Choose a target comment or a cursor.')
      return get(`/comments/discussion/${a.postId}`, { cursor: a.cursor, target: a.target })
    },
  ),
  read('comments.get', 'Read a single comment.', comment, (a) => get(`/comments/${a.commentId}`)),
  read('comments.likes', 'List members who liked a comment.', { ...comment, cursor }, (a) =>
    get(`/comments/${a.commentId}/likers`, { cursor: a.cursor }),
  ),
  write(
    'comments.create',
    'Reply to a post in an allowed role from the discussion.',
    { ...postId, message: nonempty, role: sender },
    (a) => post('/comments/comment', a),
  ),
  write('comments.update', 'Edit a comment.', { ...comment, message: nonempty }, (a) =>
    patch(`/comments/comment/${a.commentId}`, { message: a.message }),
  ),
  write('comments.like', 'Like or unlike a comment.', { ...comment, value: z.boolean() }, (a) =>
    post(`/comments/toggle-like/${a.commentId}`, { value: a.value }),
  ),
  write('comments.delete', 'Delete a comment.', comment, (a) =>
    del(`/comments/comment/${a.commentId}`),
  ),
  read('polls.get', 'Get a poll with options and results.', poll, (a) => get(`/polls/${a.pollId}`)),
  read('polls.votes', 'Get votes where permitted by poll visibility.', poll, (a) =>
    get(`/polls/poll/${a.pollId}/votes`),
  ),
  write(
    'polls.create',
    'Create a poll to attach to a post via pollIds.',
    { ...society, ...pollBody },
    (a) => post('/polls', a),
  ),
  write(
    'polls.update',
    'Update a poll and its options. Keep IDs for existing options.',
    { ...poll, ...pollBody },
    ({ pollId, ...body }) => patch(`/polls/${pollId}`, body),
  ),
  write('polls.vote', 'Vote for a poll option.', { ...poll, optionId: id }, (a) =>
    post(`/polls/${a.pollId}/vote`, { optionId: a.optionId }),
  ),
  write('polls.unvote', 'Withdraw your vote.', poll, (a) => post(`/polls/${a.pollId}/unvote`)),
]
