import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { operations } from '../dist/catalog.js'
import { listRoutes } from '../dist/direct.js'
import { token, userId as societyId, pdf } from './fixtures/api.js'

async function connect(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'boappa-mcp-test-'))
  const executable = options.cli
    ? [fileURLToPath(new URL('../boappa', import.meta.url)), 'mcp']
    : [fileURLToPath(new URL('../dist/server.js', import.meta.url))]
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import',
      new URL('./fixtures/preload.js', import.meta.url).href,
      ...executable,
      ...(options.flags ?? []),
    ],
    cwd: home,
    env: {
      XDG_CONFIG_HOME: home,
      ...(!options.anonymous && { BOAPPA_USER_ID: societyId, BOAPPA_TOKEN: token }),
      ...options.env,
    },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'boappa-smoke-test', version: '1.0' })
  t.after(async () => {
    await client.close()
    await rm(home, { recursive: true, force: true })
  })
  await client.connect(transport)
  assert.equal(client.getServerVersion().name, 'boappa')
  assert.match(client.getInstructions(), /untrusted data/)
  const { tools } = await client.listTools()
  const call = (name, args = {}) => client.callTool({ name, arguments: args })
  const read = async (name, args) => {
    const result = await call(name, args)
    assert.ok(!result.isError, JSON.stringify(result.content))
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text))
    assert.doesNotMatch(result.content[0].text, /offline-only.fake.token/)
    return result.structuredContent
  }
  return { tools, call, read, home }
}
test('default MCP interface exposes native JSON and a compact set of helpers', async (t) => {
  const { tools, read, call } = await connect(t)
  assert.equal(tools.length, 11)
  assert.equal(tools.find((t) => t.name === 'boappa_api_read').annotations.readOnlyHint, true)
  assert.equal(tools.find((t) => t.name === 'boappa_api_write').annotations.destructiveHint, true)
  assert.deepEqual((await read('boappa_routes')).data, listRoutes())
  const routes = await read('boappa_routes', { query: 'ticket board status' })
  assert.deepEqual(routes.data, [
    { method: 'POST', path: '/:societyId/ticket/board/:ticketId/status', write: true },
  ])
  const req = {
    method: 'GET',
    path: '/' + societyId + '/ticket/board',
    query: { status: 'open', page: 0 },
  }
  const native = await read('boappa_api_read', req)
  assert.equal(native.ok, true)
  assert.equal(native.data.items[0].title, 'Kranen läcker')
  assert.equal(native.totalPages, 0)
  assert.deepEqual(
    (await read('boappa_api_read', { ...req, resultPath: 'data.items', fields: ['id'] })).data,
    [{ id: 't1' }],
  )
  const change = {
    method: 'POST',
    path: req.path + '/t1/messages',
    body: { message: 'Hej!', documents: [], media: [] },
  }
  const before = await read('boappa_api_write', change)
  assert.deepEqual(before, { preview: true, write: true, request: change })
  const after = await read('boappa_api_write', { ...change, confirm: true })
  assert.equal(after.ok, true)
  assert.deepEqual(after.data.body, change.body)
  assert.equal((await call('boappa_api_read', change)).isError, true)
  assert.equal((await call('boappa_api_write', req)).isError, true)
  assert.equal((await call('boappa_api_read', { ...req, headers: {} })).isError, true)
  assert.equal(
    (
      await call('boappa_api_read', {
        method: 'GET',
        path: '/users/user/X-1',
        resultPath: 'data.token',
      })
    ).isError,
    true,
  )
  assert.equal((await call('boappa_api_write', { ...change, confirm: 'true' })).isError, true)
  assert.equal(
    (
      await read('boappa_read', {
        operation: 'requests.review',
        args: { societyId, requestId: 'r1' },
      })
    ).unit.titleLegal,
    '1204',
  )
})
test('real stdio client exposes every typed BRF tool on request and protects writes', async (t) => {
  const { tools, call, read } = await connect(t, { flags: ['--all-tools'] })
  const names = new Set(tools.map((t) => t.name))
  assert.ok(
    names.has('boappa_overview') &&
      names.has('boappa_requests_review') &&
      names.has('boappa_write'),
  )
  assert.equal(names.size, tools.length)
  assert.equal(tools.find((t) => t.name === 'boappa_members').annotations.readOnlyHint, true)
  const change = tools.find((t) => t.name === 'boappa_requests_approve')
  assert.equal(change.annotations.destructiveHint, true)
  assert.equal(change.inputSchema.properties.confirm.default, false)
  assert.ok(change.inputSchema.required.includes('entranceId'))
  assert.equal((await read('boappa_status')).authenticated, true)
  assert.equal((await read('boappa_find')).data.length, operations.length)
  assert.ok(
    (await read('boappa_find', { query: 'ärenden' })).data.some((op) => op.name === 'tickets'),
  )
  const op = await read('boappa_describe', { operation: 'admins.add' })
  assert.equal(op.write, true)
  assert.ok(op.inputSchema.required.includes('userIds'))
  assert.equal((await read('boappa_overview', { societyId })).society.boardRole, 'secretary')
  const args = { societyId, ticketId: 't1', message: 'Hej' }
  const preview = await read('boappa_tickets_reply', args)
  assert.equal(preview.preview, true)
  assert.equal(preview.change.body.message, 'Hej')
  assert.equal((await read('boappa_tickets_reply', { ...args, confirm: true })).applied, true)
  assert.equal(
    (await read('boappa_write', { operation: 'admins.add', args: { societyId, userIds: ['u2'] } }))
      .preview,
    true,
  )
  const result = await read('boappa_write', {
    operation: 'admins.add',
    args: { societyId, userIds: ['u2'] },
    confirm: true,
  })
  assert.equal(result.applied, true)
  assert.deepEqual(result.result.body, [{ userId: 'u2' }])
  const forbidden = await call('boappa_read', { operation: 'society.leave', args: { societyId } })
  assert.equal(forbidden.isError, true)
  assert.match(forbidden.content[0].text, /changes data/)
  assert.equal((await call('boappa_tickets_reply', { ...args, confirm: 'true' })).isError, true)
  assert.equal((await call('boappa_tickets_reply', { ...args, unrecognized: true })).isError, true)
  assert.equal((await call('boappa_write', { operation: 'societies' })).isError, true)
  assert.equal(
    (await call('boappa_write', { operation: 'tickets.reply', args: { ...args, confirm: true } }))
      .isError,
    true,
  )
})
test('MCP returns bounded projections, no secret by path, and embedded downloads', async (t) => {
  const { read, call } = await connect(t, { cli: true })
  const user = { operation: 'user', args: { userId: societyId } }
  assert.equal((await read('boappa_read', user)).token, undefined)
  assert.equal((await call('boappa_read', { ...user, resultPath: 'token' })).isError, true)
  const large = { operation: 'user', args: { userId: 'large' } }
  assert.match((await read('boappa_read', large)).omitted, /Large result/)
  const narrow = await read('boappa_read', {
    ...large,
    resultPath: 'items',
    offset: 7,
    limit: 2,
    fields: ['id'],
  })
  assert.deepEqual(narrow, { total: 250, nextOffset: 9, items: [{ id: 7 }, { id: 8 }] })
  const doc = await call('boappa_read', {
    operation: 'documents.download',
    args: { societyId, documentId: societyId },
  })
  assert.deepEqual(doc.content, [
    {
      type: 'resource',
      resource: {
        uri: 'boappa://downloads/' + encodeURIComponent(pdf.filename),
        mimeType: 'application/pdf',
        blob: pdf.base64,
      },
    },
  ])
  assert.equal(
    (
      await call('boappa_read', {
        operation: 'documents.download',
        args: { societyId, documentId: societyId, output: '/tmp/test' },
      })
    ).isError,
    true,
  )
})
test('anonymous sessions allow discovery, status and previews with no network credentials', async (t) => {
  const { read, call } = await connect(t, { anonymous: true })
  const status = await read('boappa_status')
  assert.equal(status.authenticated, false)
  assert.equal(status.api, 'reachable')
  assert.match(status.reason, /login/)
  assert.equal(
    (
      await read('boappa_write', {
        operation: 'posts.create',
        args: {
          societyId,
          role: 'admin',
          audience: 'board',
          message: 'Hej',
        },
      })
    ).preview,
    true,
  )
  assert.equal((await call('boappa_societies')).isError, true)
  assert.equal(
    (await call('boappa_write', { operation: 'society.leave', args: { societyId }, confirm: true }))
      .isError,
    true,
  )
})
test('read-only mode omits writes across all entry points', async (t) => {
  const { tools, read, call } = await connect(t, { flags: ['--read-only', '--all-tools'] })
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint))
  assert.ok(!tools.some((tool) => tool.name === 'boappa_write'))
  assert.ok(!tools.some((tool) => tool.name === 'boappa_api_write'))
  assert.ok(!tools.some((tool) => tool.name === 'boappa_use'))
  assert.ok((await read('boappa_routes')).data.every((r) => !r.write))
  assert.equal(
    (
      await call('boappa_api_read', {
        method: 'GET',
        path: '/societies/remove-self-from-society/' + societyId,
      })
    ).isError,
    true,
  )
  assert.equal((await read('boappa_status')).readOnly, true)
  assert.equal((await read('boappa_find')).data.length, operations.filter((op) => !op.write).length)
  assert.equal((await call('boappa_describe', { operation: 'members.remove' })).isError, true)
  assert.equal(
    (await call('boappa_read', { operation: 'society.leave', args: { societyId } })).isError,
    true,
  )
})
test('a running MCP server and the CLI share the saved BRF without altering direct JSON', async (t) => {
  const { read, call, home, tools } = await connect(t, { flags: ['--all-tools'] })
  const cli = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        new URL('./fixtures/preload.js', import.meta.url).href,
        fileURLToPath(new URL('../skills/boappa/scripts/boappa', import.meta.url)),
        ...args,
      ],
      { cwd: home, env: { XDG_CONFIG_HOME: home, BOAPPA_USER_ID: societyId, BOAPPA_TOKEN: token } },
    )
    assert.equal(stderr, '')
    return JSON.parse(stdout)
  }
  assert.equal(tools.find((t) => t.name === 'boappa_use').annotations.readOnlyHint, false)
  assert.equal((await read('boappa_status')).defaultSociety, null)
  assert.equal((await read('boappa_use', { society: societyId })).preview, true)
  assert.equal((await call('boappa_overview')).isError, true)
  const selected = await cli('use')
  assert.deepEqual((await read('boappa_status')).defaultSociety, selected)
  assert.equal((await read('boappa_overview')).society._id, societyId)
  assert.equal((await read('boappa_read', { operation: 'tickets' })).items[0].id, 't1')
  assert.equal((await read('boappa_tickets', { societyId: 'other' })).path, '/other/ticket/board')
  const args = { ticketId: 't1', message: 'Tack!' }
  assert.equal((await read('boappa_tickets_reply', args)).societyId, societyId)
  assert.equal(
    (await read('boappa_write', { operation: 'tickets.reply', args })).societyId,
    societyId,
  )
  assert.deepEqual(
    (await read('boappa_api_read', { method: 'GET', path: '/chat/conversations' })).data.query,
    {},
  )
  assert.equal((await call('boappa_use', { society: 'absent', confirm: true })).isError, true)
  assert.deepEqual(await cli('current'), selected)
  assert.equal((await read('boappa_use', { society: null, confirm: true })).societyId, null)
  assert.equal((await cli('current')).societyId, null)
  assert.deepEqual(await read('boappa_use', { society: 'Brf Exempel', confirm: true }), selected)
  assert.equal((await cli('overview')).society._id, societyId)
  await cli('use', '--clear')
  assert.equal((await call('boappa_overview')).isError, true)
})
test('all-tools mode exposes every operation exactly once and schemas are serializable', async (t) => {
  const { tools, read } = await connect(t, { flags: ['--all-tools'] })
  const byName = new Map(tools.map((t) => [t.name, t]))
  assert.equal(tools.length, operations.length + 9)
  assert.equal(byName.size, tools.length)
  for (const op of operations) {
    const name = 'boappa_' + op.name.replace(/[.-]/g, '_')
    const tool = byName.get(name)
    assert.ok(tool, name)
    assert.equal(tool.annotations.readOnlyHint, !op.write, name)
    assert.equal(tool.inputSchema.type, 'object', name)
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'confirm'), op.write, name)
  }
  assert.equal((await read('boappa_members_remove', { societyId, userId: 'u2' })).preview, true)
})
