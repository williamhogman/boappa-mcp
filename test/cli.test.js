import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, stat, chmod, symlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { pdf, token, userId } from './fixtures/api.js'

const executable = fileURLToPath(new URL('../boappa', import.meta.url))
const preload = new URL('./fixtures/preload.js', import.meta.url).href
const auth = { BOAPPA_USER_ID: userId, BOAPPA_TOKEN: token }
const login = { BOAPPA_EMAIL: 'board@example.test', BOAPPA_PASSWORD: 'fake-secret' }
async function cli(t, entry = executable) {
  const home = await mkdtemp(join(tmpdir(), 'boappa-cli-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const run = async (args, env = {}, input = '', status = 0) => {
    const child = spawn(process.execPath, ['--import', preload, entry, ...args], {
      env: { PATH: process.env.PATH, XDG_CONFIG_HOME: home, HOME: home, ...env },
      cwd: home,
      stdio: 'pipe',
    })
    let stdout = '',
      stderr = ''
    child.stdout.setEncoding('utf8').on('data', (data) => (stdout += data))
    child.stderr.setEncoding('utf8').on('data', (data) => (stderr += data))
    child.stdin.end(input)
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    assert.equal(code, status, stderr + ' ' + stdout)
    assert.doesNotMatch(stdout + stderr, /fake-secret|offline-only\.fake\.token|upload-token/)
    if (stderr) {
      assert.equal(status, 1)
      assert.equal(stdout, '')
      assert.equal(typeof JSON.parse(stderr).error, 'string', 'Every CLI error must be JSON')
      return stderr
    }
    return JSON.parse(stdout)
  }
  return {
    run,
    home,
    session: join(home, 'boappa', 'session.json'),
    fail: (args, env = {}, input = '') => run(args, env, input, 1),
  }
}
test('API CLI reads native envelopes and accepts JSON stdin without inheriting a BRF or approval', async (t) => {
  const { run, fail, home } = await cli(t)
  const env = { ...auth, BOAPPA_SOCIETY_ID: 'unrelated' }
  const routes = await run(['routes', 'ticket', 'board', 'status'])
  assert.deepEqual(routes, [
    { method: 'POST', path: '/:societyId/ticket/board/:ticketId/status', write: true },
  ])
  const response = await run(
    ['api', 'GET', '/X-1/ticket/board', '--query', '{"page":0,"status":"open"}'],
    env,
  )
  assert.equal(response.data.items[0].id, 't1')
  assert.equal(response.ok, true)
  const input = {
    method: 'POST',
    path: '/X-1/ticket/board/t1/messages',
    body: { message: 'Hej!', documents: [], media: [] },
  }
  const preview = await run(['api', '-'], {}, JSON.stringify(input))
  assert.deepEqual(preview, { preview: true, write: true, request: input })
  const sent = await run(
    ['api', 'POST', input.path, '--body', '-', '--yes'],
    env,
    JSON.stringify(input.body),
  )
  assert.deepEqual(sent.data.body, input.body)
  const error = JSON.parse(
    await fail(['api', '-'], env, JSON.stringify({ ...input, confirm: true })),
  )
  assert.match(error.error, /Expected method/)
  assert.match(await fail(['api', JSON.stringify(input), '--yes', '--dry-run'], env), /Choose/)
  assert.match(
    await fail(['api', 'GET', '/posts/feed', '--query', '{}', '--query', '{}'], env),
    /Duplicate/,
  )
  assert.match(
    await fail(['api', JSON.stringify(input), '--yes'], { ...env, BOAPPA_READ_ONLY: '1' }),
    /disabled/,
  )
  const path = join(home, 'native.json')
  await run(['api', 'get', '/users/user/X-1', '--output', path], env)
  const saved = JSON.parse(await readFile(path))
  assert.equal(saved.data._id, userId)
  assert.equal(saved.data.token, undefined)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
})
test('skill entry point works outside the project with both API and administrative commands', async (t) => {
  const { run } = await cli(
    t,
    fileURLToPath(new URL('../skills/boappa/scripts/boappa', import.meta.url)),
  )
  assert.equal((await run(['societies'], auth))[0]._id, userId)
  const draft = await run(
    ['api', 'POST', '/X-1/ticket/board/t1/messages', '--body', '-'],
    {},
    '{"message":"Hej"}',
  )
  assert.equal(draft.preview, true)
  assert.equal(draft.request.body.message, 'Hej')
  const req = {
    method: 'POST',
    path: '/requests/get-per-societies',
    body: { societyIds: [userId] },
  }
  assert.equal((await run(['api', JSON.stringify(req)], auth)).data[0]._id, 'r1')
})
test('CLI login persists only a private token and ID, verifies them, refuses unsafe files and logs out', async (t) => {
  const { run, fail, session, home } = await cli(t)
  assert.match(await fail(['login']), /terminal/)
  assert.match(
    await fail(['login'], { ...login, BOAPPA_EMAIL: 'bad@example.test' }),
    /rejected the login/,
  )
  assert.deepEqual(await run(['login'], login), { signedIn: true, userId })
  assert.equal((await stat(session)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(session)), { token, userId })
  assert.deepEqual(await run(['doctor']), {
    api: 'reachable',
    readOnly: false,
    authenticated: true,
    userId,
    defaultSociety: null,
  })
  assert.equal((await run(['societies']))[0].isAdmin, true)
  await chmod(session, 0o644)
  assert.match(await fail(['societies']), /private file/)
  await run(['login'], login)
  assert.equal((await stat(session)).mode & 0o777, 0o600)
  assert.equal((await run(['logout'])).localSessionRemoved, true)
  await assert.rejects(stat(session), { code: 'ENOENT' })
  const other = join(home, 'other.json')
  await writeFile(other, JSON.stringify({ token, userId }), { mode: 0o600 })
  await symlink(other, session)
  assert.match(await fail(['societies']), /No readable/)
  await run(['logout'])
  assert.ok((await stat(other)).isFile())
  assert.equal((await fail(['doctor'])).authenticated, false)
})
test('CLI supports defaults, Swedish search, booleans, JSON stdin and inline lists', async (t) => {
  const { run } = await cli(t)
  const env = { ...auth, BOAPPA_SOCIETY_ID: userId }
  assert.equal((await run(['members', '--search', 'åker'], env)).items[0]._id, 'u2')
  const reply = await run(
    ['tickets.reply', '--ticket-id=t1', '--message', 'Hej!', '--document-ids', 'd1,d2'],
    { BOAPPA_SOCIETY_ID: userId },
  )
  assert.equal(reply.preview, true)
  assert.deepEqual(reply.change.body.documents, [{ id: 'd1' }, { id: 'd2' }])
  const message = await run(
    ['posts.create', '-', '--is-alert', '--is-comment-disabled', 'false'],
    env,
    JSON.stringify({ audience: 'board', role: 'admin', message: 'Samling' }),
  )
  assert.equal(message.change.body.isAlert, true)
  assert.equal(message.change.body.isCommentDisabled, false)
  const invite = await run(
    [
      'invites.create',
      '--email',
      'ny@example.test',
      '--unit-id-or-title',
      '1204',
      '--unit-role',
      'member',
      '--admin',
      '--send-notifications=false',
    ],
    env,
  )
  assert.equal(invite.change.body[0].unitIdOrTitle, '1204')
  assert.equal(invite.change.body[0].adminRole, '')
  assert.equal(invite.change.query.sendNotifications, false)
  const res = await run(['tickets.status', '{"ticketId":"t1","status":"closed"}', '--yes'], env)
  assert.equal(res.applied, true)
  assert.equal(res.result.path, '/' + userId + '/ticket/board/t1/status')
  assert.equal((await run(['feed', '--society-ids', 'a,b'], env)).nextCursor, 'next')
  assert.equal((await run(['chat', '--society-ids', 'a,b'], env)).query.societyIds, 'a,b')
  assert.equal(
    (await run(['tickets', '--page', '3'], { ...auth, BOAPPA_SOCIETY_ID: 'b' })).query.page,
    '3',
  )
})
test('CLI rejects ambiguous flags, unknown options, invalid input and changes under read-only mode', async (t) => {
  const { fail } = await cli(t)
  const command = ['posts.delete', '--post-id', 'p1']
  assert.match(await fail([...command, '--dry-run', '--yes'], auth), /Choose/)
  assert.match(await fail([...command, '--yes'], { ...auth, BOAPPA_READ_ONLY: '1' }), /disabled/)
  assert.match(await fail([...command, '--postId', 'p2'], auth), /duplicate/)
  assert.match(await fail([...command, '--yes=true'], auth), /Unknown flag/)
  assert.match(await fail(['tickets', '--society', 's', '--yes']), /only reads/)
  assert.match(await fail(['tickets', '-'], {}, 'x'), /JSON/)
  assert.match(await fail(['tickets', '--society', 'a', '--page', '-1']), /Invalid arguments/)
  assert.match(await fail(['sign', 's', '123456'], auth), /in a terminal/)
  assert.match(await fail(['logout', 'unexpected']), /takes no arguments/)
  assert.match(await fail(['mcp', '--read-onyl']), /Usage/)
})
test('file input is redacted in CLI previews, output files are private and exclusive', async (t) => {
  const { run, fail, home } = await cli(t)
  const input = join(home, pdf.filename)
  await writeFile(input, Buffer.from(pdf.base64, 'base64'))
  const preview = await run(['attachments.create', '--file', input, '--section', 'ticket'])
  assert.equal(preview.change.body.data, '[file contents omitted]')
  assert.equal(preview.change.body.filename, pdf.filename)
  const upload = await run(
    ['documents.upload', '--society', userId, '--section', 'board', '--file', input, '--yes'],
    auth,
  )
  assert.equal(upload.applied, true)
  const out = join(home, 'new.pdf')
  const command = ['documents.download', '--society', userId, '--document-id', userId]
  assert.match(await fail(command, auth), /--output/)
  assert.match(await fail([...command, '--output', input], auth), /new path/)
  const result = await run([...command, '--output', out], auth)
  assert.equal(result.mimeType, 'application/pdf')
  assert.equal((await stat(out)).mode & 0o777, 0o600)
  assert.equal((await readFile(out)).toString('base64'), pdf.base64)
  await writeFile(out, 'existing content')
  assert.match(await fail([...command, '--output', out], auth), /new path/)
  assert.equal(await readFile(out, 'utf8'), 'existing content')
})
test('JSON reads and reviewed import plans can be saved exclusively without copying credentials', async (t) => {
  const { home, run, fail } = await cli(t)
  const profile = join(home, 'profile.json')
  const args = ['user', '--user-id', userId, '--output', profile]
  assert.equal((await run(args, auth)).mimeType, 'application/json')
  assert.equal((await stat(profile)).mode & 0o777, 0o600)
  assert.equal(JSON.parse(await readFile(profile)).token, undefined)
  assert.match(await fail(args, auth), /new path/)
  const input = join(home, 'units.xlsx')
  const draft = join(home, 'draft.json')
  await writeFile(input, 'spreadsheet fixture')
  await run(
    ['imports.preview', '--society', userId, '--file', input, '--draft', '--output', draft],
    auth,
  )
  const contents = await readFile(draft, 'utf8')
  const preview = await run(['imports.apply', '-'], {}, contents)
  assert.equal(preview.preview, true)
  assert.equal(preview.change.body.unmatchedUnits[0].action, 'keep')
})
test('CLI supplies absolute configuration and searchable operation schemas', async (t) => {
  const { run } = await cli(t)
  const config = (await run(['config', '--read-only'], auth)).mcpServers.boappa
  assert.ok(isAbsolute(config.command) && isAbsolute(config.args[0]))
  assert.equal(config.args[1], '--read-only')
  const fromEnv = (await run(['config'], { BOAPPA_READ_ONLY: '1' })).mcpServers.boappa
  assert.deepEqual(config, fromEnv)
  assert.ok((await stat(config.args[0])).isFile())
  const schema = await run(['help', 'tickets.reply'])
  assert.equal(schema.write, true)
  assert.equal(schema.inputSchema.properties.view.default, 'board')
  assert.ok((await run(['list', 'felanmälan'])).some((item) => item.name === 'tickets.reply'))
  assert.ok((await run(['list'], { BOAPPA_READ_ONLY: 'true' })).every((item) => !item.write))
})
test('help, groups, version, previews and failures all produce a single JSON value', async (t) => {
  const { run, fail } = await cli(t)
  const help = await run([])
  assert.deepEqual(await run(['--help']), help)
  assert.equal((await run(['--version'])).version, help.version)
  assert.equal((await run(['use', '--help'])).usage, help.commands.use.usage)
  assert.deepEqual(await run(['api', '--help']), await run(['help', 'api']))
  const group = await run(['tickets', '--help'])
  assert.ok(group.actions.some((a) => a.name === 'tickets.reply' && a.write))
  assert.ok((await run(['posts'])).actions.some((a) => a.name === 'posts.create'))
  const action = await run(['help', 'tickets', 'reply'])
  assert.deepEqual(action, await run(['tickets.reply', '--help']))
  assert.ok(!action.inputSchema.required.includes('societyId'))
  assert.match(action.inputSchema.properties.societyId.description, /saved BRF/)
  const args = ['--society', userId, '--ticket-id', 't1', '--message', 'Tack!']
  assert.deepEqual(await run(['tickets', 'reply', ...args]), await run(['tickets.reply', ...args]))
  assert.deepEqual(
    await run(['tickets', 'list', '--society', userId], auth),
    await run(['tickets', '--society', userId], auth),
  )
  assert.match(await fail(['tickets', 'repyl', ...args]), /Unknown operation/)
  const rejected = JSON.parse(await fail(['login'], { ...login, BOAPPA_PASSWORD: 'wrong' }))
  assert.equal(rejected.status, 401)
  assert.match(rejected.error, /rejected the login/)
})
test('use remembers the sole BRF per account across login, local previews and grouped commands', async (t) => {
  const { run, fail, home } = await cli(t)
  const none = { societyId: null, source: null }
  const chosen = { societyId: userId, name: 'Brf Exempel', source: 'saved' }
  await run(['login'], login)
  assert.deepEqual(await run(['current']), none)
  assert.match(await fail(['overview']), /boappa use/)
  assert.deepEqual(await run(['use']), chosen)
  const file = join(home, 'boappa', 'society-' + userId + '.json')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(file)), {
    userId,
    societyId: userId,
    name: chosen.name,
  })
  assert.deepEqual(await run(['current']), chosen)
  assert.deepEqual((await run(['doctor'])).defaultSociety, chosen)
  assert.equal((await run(['overview'])).society._id, userId)
  assert.equal((await run(['requests', 'review', '--request-id', 'r1'])).unit.titleLegal, '1204')
  const reply = ['tickets', 'reply', '-', '--ticket-id', 't1']
  const input = JSON.stringify({ message: 'Tack!' })
  const preview = await run(reply, {}, input)
  assert.equal(preview.societyId, userId)
  assert.equal(preview.change.path, '/X-1/ticket/board/t1/messages')
  assert.equal((await run([...reply, '--yes'], {}, input)).result.path, preview.change.path)
  const stale = { BOAPPA_TEST_SOCIETIES: '[]' }
  assert.match(await fail([...reply, '--yes'], stale, input), /no longer listed/)
  assert.deepEqual(await run(['current'], { ...auth, BOAPPA_USER_ID: 'other' }), none)
  await run(['logout'])
  assert.match(await fail(['current']), /login/)
  await run(['login'], login)
  assert.deepEqual(await run(['current']), chosen)
  assert.deepEqual(await run(['use', '--clear']), none)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  assert.deepEqual(await run(['use', '--clear']), none)
  assert.match(await fail(['tickets']), /societyId/)
})
test('use matches a full Swedish name or exact ID and never guesses or replaces a preference on failure', async (t) => {
  const { run, fail } = await cli(t)
  const entries = [
    { _id: 'p1', name: 'Brf Öster' },
    { _id: 'p2', name: 'Brf Väst' },
    { _id: 'p3', name: 'BRF VÄST' },
  ]
  const env = { ...auth, BOAPPA_TEST_SOCIETIES: JSON.stringify(entries) }
  assert.match(await fail(['use'], env), /Several BRFs/)
  assert.equal((await run(['current'], env)).societyId, null)
  assert.equal((await run(['use', 'BRF ÖSTER'.normalize('NFD')], env)).societyId, 'p1')
  assert.match(await fail(['use', 'brf väst'], env), /Several BRFs/)
  assert.match(await fail(['use', 'Öster'], env), /No matching/)
  assert.match(await fail(['use', 'bad-id'], env), /No matching/)
  assert.match(await fail(['use', '--clear', 'p1'], env), /Usage/)
  assert.match(await fail(['use'], { ...auth, BOAPPA_TEST_SOCIETIES: '[]' }), /No BRFs/)
  assert.equal((await run(['current'], env)).societyId, 'p1')
  assert.equal((await run(['use', 'p3'], env)).societyId, 'p3')
  assert.equal((await run(['tickets'], env)).path, '/p3/ticket/board')
  assert.equal((await run(['chat'], env)).query.societyIds, 'p3')
  assert.equal((await run(['chat', '--society-ids', 'p1,p2'], env)).query.societyIds, 'p1,p2')
  assert.deepEqual((await run(['api', 'GET', '/chat/conversations'], env)).data.query, {})
  const override = { ...env, BOAPPA_SOCIETY_ID: 'p1' }
  assert.deepEqual(await run(['current'], override), { societyId: 'p1', source: 'environment' })
  assert.equal((await run(['tickets'], override)).path, '/p1/ticket/board')
  assert.equal((await run(['tickets', '--society', 'p2'], override)).path, '/p2/ticket/board')
  assert.equal((await run(['tickets', '{"societyId":"p2"}'], env)).path, '/p2/ticket/board')
  assert.equal((await run(['current'], env)).societyId, 'p3')
  assert.deepEqual(await run(['use', '--clear'], override), {
    societyId: 'p1',
    source: 'environment',
    saved: null,
  })
  assert.equal((await run(['current'], env)).societyId, null)
})
