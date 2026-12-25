import assert from 'node:assert/strict'
import test from 'node:test'
import { BoappaError, get, messageOf, post, readBytes, request, requestUrl } from '../dist/api.js'
import { findOperation } from '../dist/catalog.js'
import { publicResult } from '../dist/operation.js'
import { checkConnection, getSession } from '../dist/session.js'
import { installFixture, offline, ok, userId, token } from './fixtures/api.js'

test('request URLs are constrained to the Boappa origin with data restricted to query parameters', () => {
  for (const path of [
    'https://evil.test',
    '//evil.test/p',
    '/uploads/../users',
    '/a/%2E%2E/b',
    '/a//b',
    '/a/./b',
    '/a?token=x',
    '/a#test',
    '/a\\..\\b',
  ]) {
    assert.throws(() => requestUrl(get(path)), /Invalid Boappa API path/)
  }
  const url = requestUrl(
    get('/posts/feed', {
      search: 'Något? /&x=3',
      ids: ['one', 'two'],
      cursor: undefined,
      limit: 2,
      visible: false,
    }),
  )
  assert.equal(url.origin, 'https://wapi.boappa.se')
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    search: 'Något? /&x=3',
    ids: 'one,two',
    limit: '2',
    visible: 'false',
  })
})
test('Boappa rejects, malformed envelopes and rate limits avoid leaking errors or replaying writes', async (t) => {
  let respond
  const mock = t.mock.method(globalThis, 'fetch', async () => respond())
  for (const [status, hint] of [
    [400, /parameters/],
    [401, /expired/],
    [403, /denied/],
    [404, /not find/],
    [409, /conflicts/],
    [413, /limit/],
    [422, /validate/],
    [429, /rate limit/],
    [500, /failed/],
  ]) {
    respond = () => new Response('secret internal server error', { status })
    await assert.rejects(request(post('/posts/post', { message: 'secret' }), token), (error) => {
      assert.equal(error.status, status)
      assert.match(error.message, hint)
      assert.doesNotMatch(error.message, /secret/)
      return true
    })
  }
  assert.equal(mock.mock.callCount(), 9)
  respond = () => Response.json({ ok: false, code: 401, err: 'secret' })
  await assert.rejects(request(post('/users/login')), /rejected the login/)
  respond = () => new Response('<html>proxy page</html>')
  await assert.rejects(request(get('/features')), /Unexpected response format/)
  respond = () => Response.json({ html: 'private' })
  await assert.rejects(request(get('/features')), /Unexpected response format/)
  respond = () => new Response(null, { status: 204 })
  assert.equal(await request(post('/something')), null)
  respond = () => Response.json({ ok: true, code: 200 })
  assert.equal(await request(post('/something')), null)
  await assert.rejects(request(get('/features')), /Unexpected response format/)
  respond = () => {
    throw new Error('secret token in URL')
  }
  await assert.rejects(request(post('/something')), /before retrying/)
  assert.equal(messageOf(new Error('secret message')), 'Unexpected Boappa client error.')
})
test('cancellation and response size bounds terminate without exposing upstream data', async (t) => {
  await assert.rejects(readBytes(new Response('123456'), 5), /too large/)
  assert.equal((await readBytes(new Response('12345'), 5)).toString(), '12345')
  const signal = AbortSignal.abort(new Error('private cancellation reason'))
  t.mock.method(globalThis, 'fetch', (_, options) => options.signal.throwIfAborted())
  await assert.rejects(request(get('/features'), token, signal), /Request cancelled/)
})
test('assistant joins events, handles CRLF and fails on interrupted or refused answers', async (t) => {
  let sse = ''
  const plan = { ...post('/assistant/societies/test/answer'), response: 'assistant' }
  t.mock.method(globalThis, 'fetch', () => new Response(sse))
  function event(type, fields = {}) {
    return 'data: ' + JSON.stringify({ type, ...fields }) + '\r\n\r\n'
  }
  sse =
    ': keepalive\r\n\r\n' +
    event('text', { text: 'På ' }) +
    event('text', { text: 'måndag.' }) +
    event('sources', { sources: ['m'] }) +
    event('proposal', { proposal: { draft: 'Hej' } }) +
    event('done')
  assert.deepEqual(await request(plan), {
    text: 'På måndag.',
    sources: ['m'],
    proposal: { draft: 'Hej' },
  })
  sse = event('text', { text: 'unfinished' })
  await assert.rejects(request(plan), /incomplete/)
  sse = event('error', { message: 'private' })
  await assert.rejects(request(plan), /reported an error/)
})
test('redaction covers nested credentials, inline files and multipart bodies', () => {
  const data = {
    profile: { name: 'Example', password: 'x', password_hash: 'x' },
    list: [
      {
        token: 'x',
        access_token: 'x',
        deviceToken: 'x',
        AUTHORIZATION: 'x',
        resetCode: 'x',
        newPassword: 'x',
        refreshToken: 'x',
      },
      { file: 'data:application/pdf;base64,eA==', base64: 'eA==' },
    ],
    body: new FormData(),
  }
  assert.deepEqual(publicResult(data), {
    profile: { name: 'Example' },
    list: [{}, { file: '[file contents omitted]', base64: '[file contents omitted]' }],
    body: '[multipart file]',
  })
  assert.equal(publicResult(null), null)
})
test('invalid or incomplete environment credentials cannot reach Boappa', async (t) => {
  const calls = installFixture(t)
  process.env.BOAPPA_TOKEN = 'invalid\nheader'
  await assert.rejects(getSession(), BoappaError)
  delete process.env.BOAPPA_TOKEN
  await assert.rejects(getSession(), /TOKEN and BOAPPA_USER_ID/)
  delete process.env.BOAPPA_USER_ID
  process.env.BOAPPA_EMAIL = 'test@example.test'
  delete process.env.BOAPPA_PASSWORD
  await assert.rejects(getSession(), /EMAIL and BOAPPA_PASSWORD/)
  assert.equal(calls.length, 0)
})
test('environment login is shared concurrently and refreshes on the next operation after a 401 without resending the write', async (t) => {
  const calls = installFixture(t)
  delete process.env.BOAPPA_TOKEN
  delete process.env.BOAPPA_USER_ID
  process.env.BOAPPA_EMAIL = ' BOARD@example.test '
  process.env.BOAPPA_PASSWORD = 'fake-secret'
  const normal = offline(calls)
  let attempts = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.pathname === '/posts/post') {
      attempts++
      return new Response(null, { status: 401 })
    }
    return normal(url, options)
  })
  const sessions = await Promise.all([getSession(), getSession(), getSession()])
  assert.equal(calls.length, 1)
  assert.deepEqual(sessions[0], { token, userId })
  const op = findOperation('posts.create')
  await assert.rejects(
    op.run(
      { societyId: userId, audience: 'board', role: 'admin', message: 'Hej' },
      { confirm: true },
    ),
    /401/,
  )
  assert.equal(attempts, 1)
  assert.equal(calls.length, 1)
  assert.equal((await checkConnection(false)).authenticated, true)
  assert.equal(calls.filter((c) => c.path === '/users/login').length, 2)
  assert.equal(attempts, 1)
})
test('a malformed or mismatched user profile cannot report a working session', async (t) => {
  const calls = installFixture(t)
  const normal = offline(calls)
  t.mock.method(globalThis, 'fetch', (url, options) =>
    url.pathname.startsWith('/users/user/') ? ok({ _id: 'wrong' }) : normal(url, options),
  )
  const status = await checkConnection(true)
  assert.equal(status.authenticated, false)
  assert.match(status.reason, /unexpected profile/)
})
test('read-only blocks confirmed changes even for a GET endpoint, and dry runs need no credentials', async (t) => {
  const calls = installFixture(t)
  process.env.BOAPPA_READ_ONLY = 'yes'
  const op = findOperation('society.leave')
  await assert.rejects(op.run({ societyId: userId }, { confirm: true }), /disabled/)
  delete process.env.BOAPPA_READ_ONLY
  process.env.BOAPPA_TOKEN = 'bad\nheader'
  assert.equal((await op.run({ societyId: userId }, { confirm: 'true' })).preview, true)
  assert.equal(calls.length, 0)
})
