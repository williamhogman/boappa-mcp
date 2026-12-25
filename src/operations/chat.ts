import { z } from 'zod'
import { BoappaError, del, get, patch, post, put } from '../api.js'
import { fields, id, ids, nonempty, read, society, write } from '../operation.js'

const room = { roomId: id }
const message = { ...room, messageId: id }
const page = z.int().positive().default(1).describe('One-based page')
const pageSize = z.int().min(1).max(100)
const peoplePage = { page, limit: pageSize.default(40) }
const type = z.enum(['board', 'oneonone', 'interests'])
const roomUrl = (roomId: string) => `/chat/rooms/${roomId}`
const messageUrl = (a: { roomId: string; messageId: string }) =>
  `${roomUrl(a.roomId)}/messages/${a.messageId}`

export const chatOperations = [
  read(
    'chat',
    'List active or archived chat conversations. Defaults to board chat. Use oneonone for direct messages or interests for groups.',
    {
      type: type.default('board'),
      state: z.enum(['active', 'archived']).default('active'),
      societyId: id.optional(),
      societyIds: ids.optional(),
      page,
      limit: pageSize.default(20),
    },
    ({ societyId, societyIds, ...query }) => {
      if (societyId && societyIds) throw new BoappaError('Choose societyId or societyIds.')
      return get('/chat/conversations', { ...query, societyIds: societyId ?? societyIds })
    },
  ),
  read('chat.get', 'Get room header, roles and permissions.', room, (a) => get(roomUrl(a.roomId))),
  read('chat.room', 'Get the full chat room by ID.', room, (a) =>
    get(`/chat/get-rooms/${a.roomId}`),
  ),
  read('chat.user', 'Look up a conversation with a user.', { userId: id }, (a) =>
    get(`/chat/get-rooms/user/${a.userId}`),
  ),
  read(
    'chat.recipients',
    'Search eligible chat recipients and find existing direct message room IDs.',
    {
      ...peoplePage,
      type: z.enum(['oneonone', 'interests']).default('oneonone'),
      societyId: id.optional(),
      search: nonempty.optional(),
      userId: id.optional(),
    },
    (a) => get('/chat/recipients', a),
  ),
  read(
    'chat.messages',
    'Read messages without changing read receipts. Page 1 is the first page.',
    { ...room, page, limit: pageSize.default(30) },
    ({ roomId, ...query }) => get(`${roomUrl(roomId)}/messages`, query),
  ),
  read('chat.reads', 'Room read receipts.', room, (a) => get(`${roomUrl(a.roomId)}/reads`)),
  read('chat.readers', 'Read receipts for one message.', { ...message, ...peoplePage }, (a) =>
    get(`${messageUrl(a)}/readers`, { page: a.page, limit: a.limit }),
  ),
  read(
    'chat.members',
    'List chat room members.',
    { ...room, ...peoplePage },
    ({ roomId, ...query }) => get(`${roomUrl(roomId)}/members`, query),
  ),
  read(
    'chat.candidates',
    'Search for eligible new room members.',
    { ...room, ...peoplePage, search: nonempty.optional() },
    ({ roomId, ...query }) => get(`${roomUrl(roomId)}/member-candidates`, query),
  ),
  ...['media', 'documents'].map((kind) =>
    read(`chat.${kind}`, `List room ${kind}.`, { ...room, page }, (a) =>
      get(`${roomUrl(a.roomId)}/${kind}`, { page: a.page }),
    ),
  ),
  write(
    'chat.create',
    'Create a board, direct or group room. For direct chats check chat.recipients first to avoid duplicates.',
    {
      ...society,
      type,
      name: nonempty,
      userIds: z.array(id).default([]),
      isPrivate: z.boolean().default(true),
    },
    (a, me) => {
      const others = [...new Set(a.userIds)].filter((userId) => userId !== me)
      if (a.type === 'oneonone' && others.length !== 1)
        throw new BoappaError('Direct rooms need one other user ID.')
      if (a.type === 'board' && others.length)
        throw new BoappaError('Boappa selects the recipients for board rooms.')
      return post('/chat/room', {
        name: a.name,
        type: a.type,
        societyId: a.societyId,
        membersList: a.type === 'board' ? [] : [me, ...others].map((userId) => ({ userId })),
        isPrivate: a.type === 'interests' ? a.isPrivate : undefined,
      })
    },
  ),
  write(
    'chat.send',
    'Send a message or attachments to an existing chat room.',
    {
      ...room,
      text: z.string().default(''),
      mediaIds: z.array(id).default([]),
      documentIds: z.array(id).default([]),
    },
    ({ roomId, ...body }) => {
      if (!body.text.trim() && !body.mediaIds.length && !body.documentIds.length)
        throw new BoappaError('Include message text or an attachment.')
      return post(`${roomUrl(roomId)}/messages`, body)
    },
  ),
  write('chat.edit', 'Edit your message.', { ...message, text: nonempty }, (a) =>
    patch(messageUrl(a), { text: a.text }),
  ),
  write('chat.delete-message', 'Delete your message for everyone.', message, (a) =>
    del(messageUrl(a)),
  ),
  write(
    'chat.remove-document',
    'Remove an attachment. Removing the last attachment may delete the message.',
    { ...message, documentId: id },
    (a) => del(`${messageUrl(a)}/documents/${a.documentId}`),
  ),
  write('chat.like', 'Like or unlike a message.', { ...message, liked: z.boolean() }, (a) =>
    (a.liked ? put : del)(`${messageUrl(a)}/like`),
  ),
  write('chat.read', 'Mark a chat room read.', room, (a) => post(`${roomUrl(a.roomId)}/read`)),
  write('chat.join', 'Join rooms by ID.', { roomIds: ids }, (a) => post('/chat/join-rooms', a)),
  write('chat.update', 'Set room name, privacy or avatarMediaId.', { ...room, fields }, (a) =>
    patch(roomUrl(a.roomId), a.fields),
  ),
  write('chat.add-members', 'Add room members.', { ...room, userIds: ids }, (a) =>
    post(`${roomUrl(a.roomId)}/members`, { userIds: a.userIds }),
  ),
  write('chat.remove-member', 'Remove a room member.', { ...room, userId: id }, (a) =>
    del(`${roomUrl(a.roomId)}/members/${a.userId}`),
  ),
  write('chat.archive', 'Archive or restore a room.', { ...room, archived: z.boolean() }, (a) =>
    put(`${roomUrl(a.roomId)}/archived`, { archived: a.archived }),
  ),
  write('chat.leave', 'Leave a room.', room, (a) => post(`${roomUrl(a.roomId)}/leave`)),
  write('chat.delete', 'Delete a chat room.', room, (a) => del(roomUrl(a.roomId))),
]
