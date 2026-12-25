import assert from 'node:assert/strict'
import test from 'node:test'
import { findOperation } from '../dist/catalog.js'
import { installFixture, userId as societyId } from './fixtures/api.js'

const run = (name, args, confirm = false) => findOperation(name).run(args, { confirm })
const notice = { societyId, message: 'Stämma', role: 'board-society', audience: 'board' }
const ticket = { societyId, ticketId: 't1' }

test('publication requires an explicit identity and audience and reserves recipient lists for selected posts', async (t) => {
  const calls = installFixture(t)
  for (const invalid of [
    { role: undefined },
    { audience: undefined },
    { audience: 'selected' },
    { audience: 'all', groupIds: ['group'] },
    { message: ' ' },
    { publishAt: '2020-01-01T10:00:00Z' },
  ]) {
    await assert.rejects(run('posts.create', { ...notice, ...invalid }))
  }
  const board = (await run('posts.create', notice)).change.body
  assert.equal(board.accessBoardMember, true)
  assert.equal(board.accessAdminMember, false)
  assert.deepEqual(board.groupsIds, [])
  assert.deepEqual(board.accessUsersIds, [])
  assert.equal(board.author, 'CURRENT_USER')
  assert.equal(calls.length, 0)
  await run(
    'posts.create',
    {
      ...notice,
      audience: 'selected',
      groupIds: ['g1'],
      userIds: ['u1'],
      documentIds: ['p1'],
      publishAt: '2090-06-05T08:00:00+02:00',
    },
    true,
  )
  const { path, payload } = calls[0]
  assert.equal(path, '/posts/post')
  assert.equal(payload.society, societyId)
  assert.equal(payload.author, societyId)
  assert.equal(payload.publishAt, '2090-06-05T06:00:00.000Z')
  assert.deepEqual(payload.groupsIds, ['g1'])
  assert.deepEqual(payload.accessUsersIds, ['u1'])
  assert.deepEqual(payload.documentsIds, ['p1'])
  assert.equal(payload.accessBoardMember, false)
  assert.equal(payload.accessAdminMember, false)
})
test('feed queries preserve cursor characters and use semicolon-separated associations', async (t) => {
  const calls = installFixture(t)
  const cursor = 'a+b=/?:&'
  const result = await run('feed', {
    societyIds: ['one', 'two'],
    boardMember: true,
    isAlert: false,
    search: 'Å & Ö',
    cursor,
  })
  assert.equal(result.nextCursor, 'next')
  assert.deepEqual(calls[0].query, {
    societiesIds: 'one;two',
    boardMember: 'true',
    search: 'Å & Ö',
    cursor,
  })
  await assert.rejects(run('feed', { societyId, societyIds: ['one'] }), /either/)
  await assert.rejects(run('comments', { postId: 'p1', target: 'comment', cursor }), /target/)
})
test('ticket board defaults, filtering, attachments, assignment and status use the right payloads', async (t) => {
  const calls = installFixture(t)
  await run('tickets', { societyId, status: 'all', assignedIds: ['a', 'b'] })
  assert.equal(calls[0].path, '/' + societyId + '/ticket/board')
  assert.deepEqual(calls[0].query, { status: 'open,closed', assignedIds: 'a,b', page: '0' })
  await run('tickets.messages', ticket)
  assert.equal(calls[1].path, '/' + societyId + '/ticket/board/t1/messages')
  assert.ok(calls.every((c) => c.method === 'GET'))
  await run(
    'tickets.reply',
    { ...ticket, message: 'Tack!', documentIds: ['d1'], mediaIds: ['m1'] },
    true,
  )
  assert.deepEqual(calls[2].payload, {
    message: 'Tack!',
    documents: [{ id: 'd1' }],
    media: [{ id: 'm1' }],
  })
  await run('tickets.assign', { ...ticket, assignedUserId: 'u3' }, true)
  assert.deepEqual(calls[3].payload, { assignedUserId: 'u3' })
  await run('tickets.status', { ...ticket, status: 'closed' }, true)
  assert.deepEqual(calls[4].payload, { status: 'closed' })
  assert.equal(
    (await run('tickets.reply', { ...ticket, view: 'resident', message: 'Hej' })).change.path,
    '/' + societyId + '/ticket/t1/messages',
  )
})
test('ticket creation validates on whose behalf it is sent and the location of fault reports', async (t) => {
  const calls = installFixture(t)
  const report = { societyId, title: 'Vatten', message: 'Kranen läcker', variant: 'report' }
  await assert.rejects(run('tickets.create', report), /customerId/)
  await assert.rejects(run('tickets.create', { ...report, customerId: 'u2' }), /space/)
  await assert.rejects(
    run('tickets.create', { ...report, view: 'resident', customerId: 'u2' }),
    /customerId/,
  )
  await assert.rejects(
    run('tickets.classify', { ...ticket, variant: 'question', space: 'apartment' }),
    /space/,
  )
  await assert.rejects(run('tickets.reply', ticket), /message/)
  assert.equal(calls.length, 0)
  await run('tickets.create', { ...report, customerId: 'u2', space: 'apartment' }, true)
  assert.equal(calls[0].payload.customerId, 'u2')
  assert.equal(calls[0].payload.space, 'apartment')
})
test('chat messages are paged from one, independently of read receipts', async (t) => {
  const calls = installFixture(t)
  await run('chat', { societyIds: ['s1', 's2'] })
  await run('chat.messages', { roomId: 'room' })
  assert.deepEqual(calls[0].query, {
    page: '1',
    limit: '20',
    state: 'active',
    type: 'board',
    societyIds: 's1,s2',
  })
  assert.deepEqual(calls[1].query, { page: '1', limit: '30' })
  assert.ok(calls.every((c) => c.method === 'GET'))
  await assert.rejects(
    run('chat.create', { societyId, name: 'Chat', type: 'oneonone', userIds: ['u2', 'u3'] }),
    /one other/,
  )
  await run('chat.create', { societyId, name: 'Chat', type: 'oneonone', userIds: ['u2'] }, true)
  assert.deepEqual(calls[2].payload.membersList, [{ userId: societyId }, { userId: 'u2' }])
})
test('assistant calls are confirmed writes and never auto-publish their output', async (t) => {
  const calls = installFixture(t)
  const question = { societyId, question: 'Sammanfatta dagordningen' }
  assert.equal((await run('assistant.ask', question)).preview, true)
  assert.equal(calls.length, 0)
  assert.deepEqual((await run('assistant.ask', question, true)).result, {
    conversationId: 'c',
    text: 'Tack!',
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.Accept, 'text/event-stream')
})
