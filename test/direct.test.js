import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { direct, listRoutes } from '../dist/direct.js'
import { installFixture, ok, userId as id } from './fixtures/api.js'

test('all route templates have consistent access, including special transports, without any preview traffic', async (t) => {
  const records = installFixture(t)
  const routes = listRoutes()
  assert.equal(new Set(routes.map((r) => r.method + ' ' + r.path)).size, routes.length)
  assert.equal(listRoutes('', true).length, routes.filter((r) => !r.write).length)
  for (const route of routes) {
    const req = { method: route.method, path: route.path.replace(/:\w+/g, id) }
    if (route.via) {
      await assert.rejects(direct(req, { preview: true }), (err) => err.message.includes(route.via))
      continue
    }
    const plan = await direct(req, { preview: true })
    assert.equal(plan.write, route.write, route.path)
    assert.deepEqual(plan.request, req, route.path)
    if (route.write) {
      assert.equal((await direct(req)).preview, true)
      await assert.rejects(direct(req, { access: 'read' }), /changes data/)
    } else await assert.rejects(direct(req, { access: 'write' }), /only reads/)
  }
  assert.equal(records.length, 0)
})
test('native calls preserve query semantics, body arrays, field names, nulls and response metadata', async (t) => {
  const records = installFixture(t)
  const path = '/societies/users-roles'
  const body = [
    {
      societyId: id,
      userId: 'u3',
      boardRole: 'member',
      customFlag: false,
      extra: { anything: null },
    },
  ]
  const write = { method: 'POST', path, query: { sendNotifications: false }, body }
  assert.deepEqual(await direct(write), { preview: true, write: true, request: write })
  assert.equal(records.length, 0)
  const result = await direct(write, { confirm: true })
  assert.deepEqual(result.data.body, body)
  assert.equal(result.ok, true)
  assert.equal(result.totalPages, 0)
  assert.equal(result.code, 200)
  assert.deepEqual(records[0].query, { sendNotifications: 'false' })
  assert.equal(records[0].path, path)
  assert.equal(records[0].method, 'POST')
  const listing = await direct({
    method: 'POST',
    path: '/requests/get-per-societies',
    body: { societyIds: [id] },
  })
  assert.equal(listing.data[0]._id, 'r1')
  const read = await direct({
    method: 'GET',
    path: '/posts/feed?search=%C3%85+%26+%C3%96&cursor=next%2Bpage%3D',
  })
  assert.equal(read.data.nextCursor, 'next')
  assert.deepEqual(records[2].query, { search: 'Å & Ö', cursor: 'next+page=' })
  assert.equal(records.length, 3)
})
test('native responses can include a different JSON shape and never mask server rejections', async (t) => {
  installFixture(t)
  const req = { method: 'GET', path: '/posts/feed' }
  const body = { items: [{ id: 'p' }], extra: 'future-field' }
  const mock = t.mock.method(globalThis, 'fetch', () => Response.json(body))
  assert.deepEqual(await direct(req), body)
  mock.mock.mockImplementation(() => Response.json({ ok: false, code: 409, err: 'secret data' }))
  await assert.rejects(
    direct(req),
    (error) => error.status === 409 && !error.message.includes('secret data'),
  )
  mock.mock.mockImplementation(() => new Response(null, { status: 204 }))
  assert.equal(await direct(req), null)
})
test('raw request objects cannot override credentials, method safety or the API host', async (t) => {
  const records = installFixture(t)
  const feed = { method: 'GET', path: '/posts/feed' }
  const leave = { method: 'GET', path: '/societies/remove-self-from-society/' + id }
  assert.equal((await direct(leave)).preview, true)
  await assert.rejects(direct(leave, { access: 'read' }), /changes data/)
  for (const input of [
    { ...leave, confirm: true },
    { ...leave, write: false },
    { ...leave, response: 'json' },
    { ...feed, headers: { Authorization: 'secret' } },
    { ...feed, method: 'TRACE' },
    { ...feed, body: {} },
    { ...feed, query: { access_token: 'secret' } },
    { ...feed, path: '/posts/feed?authorization=secret' },
    { ...feed, path: '/posts/feed?x=1&x=2' },
    { ...feed, path: '/posts/feed?x=1', query: { y: 2 } },
    { ...feed, path: '/posts/feed#a' },
    { ...feed, path: 'https://wapi.boappa.se/posts/feed' },
    { ...feed, path: '//evil.test/posts/feed' },
    { ...feed, path: '/posts/%2e%2e/feed' },
    { ...feed, path: '/posts/../feed' },
    { ...feed, path: '/societies/society/:societyId' },
    { ...feed, path: '/admin/societies' },
    { method: 'PATCH', path: '/users/user/another', body: { name: 'Example' } },
    { method: 'POST', path: '/posts/post', body: { nested: [{ password: 'secret' }] } },
    { method: 'POST', path: '/signings/s1/sign', body: { code: '123456' } },
    { method: 'POST', path: '/users/login', body: { email: 'test@example.test' } },
    { method: 'POST', path: '/users/ephemeral-endpoint', body: { endpoint: 'https://evil.test' } },
  ])
    await assert.rejects(
      direct(input, { confirm: input.method !== 'GET' }),
      (error) => !error.message.includes('secret'),
    )
  process.env.BOAPPA_READ_ONLY = '1'
  await assert.rejects(direct(leave, { confirm: true }), /disabled/)
  await assert.rejects(
    direct({ method: 'POST', path: '/posts/post', body: {} }, { confirm: true }),
    /disabled/,
  )
  assert.equal(records.length, 0)
})
test('each skill JSON example is executable and writes remain previews', async (t) => {
  const calls = installFixture(t)
  const examples = JSON.parse(
    await readFile(new URL('../skills/boappa/references/requests.json', import.meta.url), 'utf8'),
  )
  const ids = { societyId: id, ticketId: 't1', userId: 'u2' }
  for (const [name, template] of Object.entries(examples)) {
    const req = JSON.parse(
      JSON.stringify(template).replace(/:(\w+Id)/g, (_, key) => {
        assert.ok(ids[key], name)
        return ids[key]
      }),
    )
    const before = calls.length
    const reply = await direct(req)
    if (reply.preview) {
      assert.deepEqual(reply.request, req, name)
      assert.equal(calls.length, before)
    } else {
      assert.equal(reply.ok, true, name)
      assert.equal(calls.length, before + 1)
      assert.equal(calls.at(-1).method, req.method)
      assert.equal(calls.at(-1).path, req.path)
      assert.ok(req.method === 'GET' || req.path.includes('/get-per-societies'))
    }
  }
})
test('session rejection does not trigger a replay of a direct write', async (t) => {
  installFixture(t)
  let attempts = 0
  t.mock.method(globalThis, 'fetch', () =>
    ++attempts === 1 ? new Response(null, { status: 401 }) : ok({}),
  )
  await assert.rejects(
    direct({ method: 'DELETE', path: '/posts/post/p1' }, { confirm: true }),
    /401/,
  )
  assert.equal(attempts, 1)
})
