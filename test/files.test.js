import assert from 'node:assert/strict'
import test from 'node:test'
import { findOperation } from '../dist/catalog.js'
import { download, upload } from '../dist/files.js'
import { publicResult } from '../dist/operation.js'
import { installFixture, offline, ok, userId as societyId, pdf } from './fixtures/api.js'

const run = (name, args, confirm = false) => findOperation(name).run(args, { confirm })
const target = { societyId, section: 'board', file: pdf }
test('library defaults to board documents and hides URLs until a file is selected', async (t) => {
  const calls = installFixture(t)
  const list = await run('documents', { societyId })
  assert.equal(list.section, 'board')
  assert.equal(list.total, 1)
  assert.equal(list.folderId, 'root')
  assert.equal(list.items[0].filename, pdf.filename)
  assert.equal(list.items[0].url, undefined)
  const doc = await run('documents.download', { societyId, documentId: societyId })
  assert.equal(doc.bytes.toString('base64'), pdf.base64)
  assert.equal(doc.mimeType, 'application/pdf')
  assert.equal(calls.at(-1).headers.Authorization, undefined)
})
test('library uploads request a slot, send exact bytes with no credentials, then finalize privately', async (t) => {
  const calls = installFixture(t)
  const args = { ...target, parentId: 'folder', name: 'Protokoll' }
  const preview = await run('documents.upload', args)
  assert.equal(calls.length, 0)
  assert.ok(!JSON.stringify(preview).includes(pdf.base64))
  assert.equal(preview.change.onNameTaken, 'keep-both')
  assert.equal(preview.change.notificationSettings, 'none')
  await run('documents.upload', args, true)
  assert.deepEqual(
    calls.map((c) => c.method),
    ['POST', 'PUT', 'POST'],
  )
  assert.deepEqual(calls[0].payload, {
    files: [{ name: pdf.filename, size: Buffer.from(pdf.base64, 'base64').length }],
  })
  assert.deepEqual(calls[1].headers, { 'Content-Type': 'application/pdf' })
  assert.deepEqual(calls[2].payload, {
    files: [{ path: pdf.filename, token: 'upload-token', name: 'Protokoll' }],
    descriptions: [],
    parentId: 'folder',
    section: 'board',
    onNameTaken: 'keep-both',
    notificationSettings: 'none',
  })
})
test('disallowed hosts, ports, schemes and credentials never receive file contents', async (t) => {
  const calls = installFixture(t)
  for (const url of [
    'file:///tmp/x',
    'http://boappa.com/doc',
    'https://boappa.se:8000/doc',
    'https://me:password@boappa.se/',
    'https://exampleboappa.se/',
    'https://boappa.se.evil.test/',
    'https://127.0.0.1/doc',
  ]) {
    await assert.rejects(download(url, 'test'), /storage URL/)
    await assert.rejects(upload(url, null, pdf), /storage URL/)
  }
  await assert.rejects(
    download('https://files.boappa.se/test', 'members.xlsx', undefined, {}),
    /storage URL/,
  )
  assert.equal(calls.length, 0)
})
test('failed PUT never finalizes a document and a failed binder upload describes the partial change', async (t) => {
  const calls = installFixture(t)
  const normal = offline(calls)
  t.mock.method(globalThis, 'fetch', (url, options) =>
    options.method === 'PUT'
      ? new Response('private failure', { status: 403 })
      : normal(url, options),
  )
  await assert.rejects(run('documents.upload', target, true), /File upload failed/)
  assert.equal(calls.length, 1)
  await assert.rejects(
    run('binders.upload', { societyId, unitId: societyId, file: pdf }, true),
    /Binder entry created/,
  )
  assert.equal(calls.length, 2)
})
test('spreadsheet exports exchange an ephemeral link without disclosing it or sending the bearer token', async (t) => {
  const calls = installFixture(t)
  const file = await run('exports.bookings', {
    societyId,
    facilityId: 'f',
    fromDate: '2030-01-01',
    toDate: '2030-02-01',
  })
  assert.equal(file.filename, 'bookings.csv')
  assert.equal(calls[0].path, '/users/ephemeral-endpoint')
  assert.deepEqual(calls[0].payload, {
    endpoint: 'https://wapi.boappa.se/stats/get-societies-bookings?',
    maxTimeMS: 1800000,
  })
  assert.equal(calls[1].headers.Authorization, undefined)
  assert.deepEqual(calls[1].query, {
    format: 'csv',
    societyId,
    facilityId: 'f',
    fromDate: '2030-01-01',
    toDate: '2030-02-01',
    secret: 'private',
  })
  assert.doesNotMatch(JSON.stringify(file), /secret|private/)
})
test('a JSON error page is never written as a register export', async (t) => {
  const calls = installFixture(t)
  const normal = offline(calls)
  t.mock.method(globalThis, 'fetch', (url, options) =>
    url.pathname === '/export' ? ok({}) : normal(url, options),
  )
  await assert.rejects(run('exports.members', { societyId }), /requested export file/)
})
test('import previews send multipart data only to the matching BRF and require a separate apply', async (t) => {
  const calls = installFixture(t)
  const args = { societyId, file: { filename: 'Register.xlsx', base64: 'eHl6' } }
  assert.equal((await run('imports.units', args)).preview, true)
  assert.equal(calls.length, 0)
  await run('imports.preview', args)
  assert.equal(calls[0].path, '/societies/' + societyId + '/unit-import/preview')
  assert.equal(calls[0].query.key, 'titleLegal')
  assert.equal(calls[0].headers['Content-Type'], undefined)
  const sheet = calls[0].payload.get('file')
  assert.equal(sheet.name, 'Register.xlsx')
  assert.equal(await sheet.text(), 'xyz')
  assert.equal(
    (
      await run('imports.apply', {
        societyId,
        key: 'titleLegal',
        rows: [{ rowNumber: 2, action: { type: 'skip' } }],
        unmatchedUnits: [],
      })
    ).preview,
    true,
  )
  assert.equal(calls.length, 1)
})
test('import drafts keep unmatched units, skip ambiguous matches, and prevent conflicting decisions', async (t) => {
  const calls = installFixture(t)
  const args = await run('imports.preview', {
    societyId,
    draft: true,
    file: { filename: 'Register.xlsx', base64: 'eHl6' },
  })
  assert.deepEqual(
    args.rows.map((r) => r.action.type),
    ['update', 'create', 'skip', 'skip'],
  )
  assert.deepEqual(args.rows[0].action.unit, { unitId: 'u1', titleLegal: '1204' })
  assert.deepEqual(args.unmatchedUnits, [
    { unit: { unitId: 'u3', titleLegal: '1207' }, action: 'keep' },
  ])
  await assert.rejects(
    run('imports.apply', { ...args, rows: [...args.rows, args.rows[0]] }),
    /unique rowNumber/,
  )
  await assert.rejects(
    run('imports.apply', {
      ...args,
      unmatchedUnits: [{ unit: { unitId: 'u1' }, action: 'delete' }],
    }),
    /more than one/,
  )
  await assert.rejects(
    run('imports.apply', {
      ...args,
      unmatchedUnits: [{ unit: { unitId: 'u3' }, action: { linkToRow: 4 } }],
    }),
    /create row/,
  )
  const reviewed = await run('imports.apply', args)
  assert.equal(calls.length, 1)
  assert.equal((await run('imports.apply', args, true)).applied, true)
  assert.deepEqual(calls.at(-1).payload, reviewed.change.body)
})
test('an HTTP success carrying a register conflict is never called an applied import', async (t) => {
  installFixture(t)
  const draft = await run('imports.preview', {
    societyId,
    draft: true,
    file: { filename: 'Register.xlsx', base64: 'eHl6' },
  })
  t.mock.method(globalThis, 'fetch', () => ok({ status: 'conflict' }))
  await assert.rejects(run('imports.apply', draft, true), /No import was applied/)
})
test('signing and attachment previews redact bytes, reject invalid filenames, and send nothing', async (t) => {
  const calls = installFixture(t)
  const args = { societyId, title: 'Stämma', signers: [{ userId: 'u2', role: 'board' }], file: pdf }
  const create = publicResult(await run('signings.create', args))
  assert.equal(create.change.body.data, '[file contents omitted]')
  assert.equal(create.change.body.filename, pdf.filename)
  await assert.rejects(
    run('signings.create', { ...args, file: { ...pdf, filename: 'bad.docx' } }),
    /PDF/,
  )
  await assert.rejects(
    run('attachments.create', { file: { ...pdf, filename: '../unsafe.pdf' } }),
    /Invalid/,
  )
  await assert.rejects(
    run('attachments.create', { file: { ...pdf, base64: 'unsafe bytes' } }),
    /Invalid/,
  )
  assert.equal(calls.length, 0)
})
