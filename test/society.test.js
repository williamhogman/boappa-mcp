import assert from 'node:assert/strict'
import { chmod, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { findOperation } from '../dist/catalog.js'
import { currentSociety, useSociety } from '../dist/society.js'
import { installFixture, userId } from './fixtures/api.js'

test('bad preferences cannot expand optional filters or leak another account into a preview', async (t) => {
  const calls = installFixture(t)
  const expected = await useSociety()
  const file = join(process.env.XDG_CONFIG_HOME, 'boappa', 'society-' + userId + '.json')
  const good = await readFile(file)
  const chat = () => findOperation('chat').run({})
  const preview = () => findOperation('society.leave').run({})
  await chmod(file, 0o644)
  await assert.rejects(chat, /private file/)
  await chmod(file, 0o600)
  await writeFile(file, '{')
  await assert.rejects(chat, /No readable/)
  await writeFile(file, JSON.stringify({ userId: 'other', societyId: 'abc' }))
  await assert.rejects(preview, /Invalid saved BRF/)
  await writeFile(file, JSON.stringify({ userId, societyId: '../abc' }))
  await assert.rejects(preview, /Invalid saved BRF/)
  await useSociety(null)
  const other = file + '.other'
  await writeFile(other, good, { mode: 0o600 })
  await symlink(other, file)
  await assert.rejects(chat, /No readable/)
  assert.equal(calls.length, 1)
  await useSociety(null)
  assert.deepEqual(await readFile(other), good)
  assert.deepEqual(await useSociety(), expected)
  assert.equal((await preview()).societyId, userId)
  assert.equal(calls.length, 2)
  assert.equal((await chat()).query.societyIds, userId)
})

test('offline previews avoid login, live requests resolve preferences once the account is known', async (t) => {
  const calls = installFixture(t)
  await useSociety(userId)
  delete process.env.BOAPPA_USER_ID
  delete process.env.BOAPPA_TOKEN
  process.env.BOAPPA_EMAIL = 'board@example.test'
  process.env.BOAPPA_PASSWORD = 'fake-secret'
  const operation = findOperation('tickets.reply')
  const args = { ticketId: 't1', message: 'Tack!' }
  await assert.rejects(operation.run(args), /societyId/)
  assert.equal((await operation.run({ ...args, societyId: 'one-off' })).societyId, 'one-off')
  await assert.rejects(
    operation.run({ ticketId: '../bad' }, { confirm: true }),
    /Invalid arguments/,
  )
  assert.equal(calls.length, 1)
  assert.equal((await currentSociety()).societyId, userId)
  assert.equal(calls.length, 2)
  assert.equal((await operation.run(args)).societyId, userId)
  assert.equal(calls.length, 2)
  const receipt = await operation.run(args, { confirm: true })
  assert.equal(receipt.societyId, userId)
  assert.equal(receipt.applied, true)
  assert.deepEqual(
    calls.slice(2).map((c) => c.path),
    ['/societies/get-user-societies/X-1', '/X-1/ticket/board/t1/messages'],
  )
})

test('a configured override never injects invalid IDs or changes an explicit target', async (t) => {
  const calls = installFixture(t)
  process.env.BOAPPA_SOCIETY_ID = '../unsafe'
  const op = findOperation('tickets')
  await assert.rejects(op.run({}), /BOAPPA_SOCIETY_ID/)
  await assert.rejects(currentSociety(), /BOAPPA_SOCIETY_ID/)
  assert.equal(calls.length, 0)
  assert.equal((await op.run({ societyId: userId })).items[0].id, 't1')
})
