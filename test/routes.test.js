import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { operations } from '../dist/catalog.js'
import { describe } from '../dist/operation.js'
import { installFixture, userId as id, startDate, endDate, pdf } from './fixtures/api.js'

// Method/path pairs from the public web client. Keep these independent of the
// operation builders so a typo, omitted route or changed verb is visible.
const inventory = JSON.parse(await readFile(new URL('../src/routes.json', import.meta.url), 'utf8'))
const normalize = (key) => key.replace(/:\w+/g, ':id')
const expected = new Set([...inventory.read, ...inventory.write].map(normalize))
const changesData = new Set(inventory.write.map(normalize))

function sample(schema) {
  if (schema.enum) return schema.enum[0]
  if (schema.format === 'date-time') return '2090-06-05T09:00:00+02:00'
  if (schema.format === 'date') return '2090-06-05'
  if (schema.format === 'email') return 'admin@example.test'
  if (schema.type === 'boolean') return false
  if (schema.type === 'integer') return 2031
  if (schema.type === 'array')
    return Array.from({ length: schema.minItems ?? 1 }, () => sample(schema.items))
  if (schema.type === 'object') {
    if (!schema.properties) return { title: 'Example' }
    return Object.fromEntries(
      (schema.required ?? []).map((k) => [k, k === 'file' ? pdf : sample(schema.properties[k])]),
    )
  }
  return id
}

const overrides = {
  'societies.lookup': { organisationNumber: '1234567890' },
  'requests.review': { requestId: 'r1' },
  'requests.approve': { requestId: 'r1', entranceId: 'e1' },
  'requests.approve-many': {
    requests: [{ requestId: 'r1', entranceId: 'e1', unitId: id, unitRole: 'member' }],
  },
  'requests.deny': { requestId: 'r1' },
  'members.assign-unit': { userId: 'u3', entranceId: 'e1' },
  'members.unassign-unit': { entranceId: 'e1' },
  'members.change-unit': {
    from: { unitId: id, entranceId: 'e1', unitRole: 'member' },
    to: { unitId: id, entranceId: 'e1', unitRole: 'tenant' },
  },
  'imports.apply': { rows: [{ rowNumber: 2, action: { type: 'skip' } }], unmatchedUnits: [] },
  'posts.create': { message: 'Test' },
  'tickets.create': { space: 'building', customerId: id },
  'tickets.reply': { message: 'Test' },
  'tickets.classify': { space: 'apartment' },
  'chat.send': { text: 'Test' },
  'widgets.create': { content: 'Welcome' },
  'maintenance.postpone': { toYear: 2034 },
  'events.create': { endDate: '2090-06-05T10:00:00+02:00' },
  'events.update': { fields: { title: 'Ny tid' } },
  'bookings.create': { startDate, endDate },
}
function variants(name) {
  if (name.startsWith('events')) return [{ calendar: 'society' }]
  if (name.startsWith('contacts')) return [{ directory: 'society' }]
  if (
    [
      'tickets',
      'tickets.get',
      'tickets.messages',
      'tickets.reply',
      'tickets.media',
      'tickets.documents',
    ].includes(name)
  )
    return [{ view: 'resident' }]
  if (name === 'tickets.create') return [{ view: 'resident', customerId: undefined }]
  if (name === 'binders.folder') return [{ folderId: id }]
  if (name === 'chat.like') return [{ liked: true }]
  if (name === 'maintenance.attach' || name === 'maintenance.detach') return [{ occurrenceId: id }]
  return []
}

const readPost = new Set([
  '/binder/fileCollisions/:id',
  '/societies/:id/documents/upload-collisions',
  '/societies/:id/unit-import/preview',
  '/societies/:id/unit-import/sheet',
  '/societies/society/:id/premium-information',
  '/users/ephemeral-endpoint',
])

test('every catalog operation reaches the observed Boappa routes with the correct access classification', async (t) => {
  const records = installFixture(t)
  const failures = []
  for (const op of operations) {
    const { inputSchema } = describe(op)
    const input = {
      ...sample(inputSchema),
      ...(inputSchema.properties.societyId && { societyId: id }),
      ...overrides[op.name],
    }
    for (const variant of [{}, ...variants(op.name)]) {
      const start = records.length
      try {
        const params = { ...input, ...variant }
        if (op.write) {
          const preview = await op.run(params)
          assert.equal(preview.preview, true)
          assert.equal(records.length, start, 'Preview performed I/O')
        }
        await op.run(params, { confirm: true })
        assert.ok(records.length > start, 'No request')
        let changes = 0
        for (const { url, method, path } of records.slice(start)) {
          if (new URL(url).origin !== 'https://wapi.boappa.se' || path === '/export') continue
          const route = path.replace(/\/(X-1|root|gettingStarted|u3|r1)(?=\/|$)/g, '/:id')
          const key = method + ' ' + route
          assert.ok(expected.has(key), 'Unexpected route ' + key)
          const mutation =
            method === 'GET'
              ? route.includes('remove-self')
              : !(
                  method === 'POST' &&
                  (route.includes('/get-per-societies') || readPost.has(route))
                )
          assert.equal(mutation, changesData.has(key), 'Wrong API classification for ' + key)
          if (mutation) changes++
        }
        assert.equal(changes > 0, op.write, 'Wrong read/write classification')
      } catch (e) {
        failures.push(op.name + ' ' + e.message)
      }
    }
  }
  assert.deepEqual(failures, [])
})
