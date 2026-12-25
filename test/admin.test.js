import assert from 'node:assert/strict'
import test from 'node:test'
import { findOperation, searchOperations } from '../dist/catalog.js'
import { installFixture, offline, ok, userId as societyId } from './fixtures/api.js'

const brf = { societyId }
const run = (name, args = brf, confirm = false) => findOperation(name).run(args, { confirm })
const approval = {
  ...brf,
  requestId: 'r1',
  unitId: societyId,
  entranceId: 'e1',
  unitRole: 'member',
}

function intercept(t, path, handler) {
  const calls = installFixture(t)
  const normal = offline(calls)
  t.mock.method(globalThis, 'fetch', (url, options) =>
    url.pathname === path ? handler(url, options) : normal(url, options),
  )
  return calls
}

test('overview keeps personal data out, includes role and dates, and tolerates a forbidden section', async (t) => {
  const calls = intercept(
    t,
    '/signings',
    () => new Response('private information', { status: 403 }),
  )
  const result = await run('overview')
  assert.equal(result.society.isAdmin, true)
  assert.equal(result.society.isMasterAdmin, false)
  assert.equal(result.society.boardRole, 'secretary')
  assert.equal(result.pendingInvitations, 1)
  assert.equal(result.joinRequests.total, 1)
  assert.equal(result.openTickets.items[0].title, 'Kranen läcker')
  assert.equal(result.boardCalendar.total, 1)
  assert.equal(result.boardCalendar.items[0].startLocal, '2090-06-05T08:00')
  assert.match(result.signings.error, /403/)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.deepEqual(calls.find((c) => c.path.endsWith('/ticket/board')).query, {
    page: '0',
    status: 'open',
  })
})
test('overview treats 401 as a session failure, not a successful partial read', async (t) => {
  intercept(t, '/signings', () => new Response(null, { status: 401 }))
  await assert.rejects(run('overview'), /expired/)
})
test('board resolves relevant names without returning the whole register', async (t) => {
  const calls = installFixture(t)
  assert.deepEqual((await run('board')).people, [{ _id: societyId, fullName: 'Anna Exempel' }])
  assert.equal((await run('board', { ...brf, includeNames: false })).people, undefined)
  assert.equal(calls.filter((c) => c.path.endsWith('/users')).length, 1)
})
test('apartment and member registers support Swedish names, legal numbers, roles and paging', async (t) => {
  const calls = installFixture(t)
  const result = await run('members', { ...brf, search: 'öSTEN åK' })
  assert.equal(result.total, 1)
  assert.equal(result.items[0]._id, 'u2')
  assert.equal(result.items[0].units[0].role, 'resident')
  assert.equal(calls.length, 2)
  assert.equal((await run('members', { ...brf, search: '1204', limit: 1 })).nextOffset, 1)
  assert.equal((await run('members', { ...brf, role: 'member', unitId: societyId })).total, 1)
  assert.equal((await run('members', { ...brf, role: 'member', unitId: 'other' })).total, 0)
  assert.equal(
    (await run('units', { ...brf, search: '1204', entranceId: 'e1' })).items[0]._id,
    societyId,
  )
})
test('membership review joins only a currently pending applicant, unit and address', async (t) => {
  const calls = installFixture(t)
  const review = await run('requests.review', { ...brf, requestId: 'r1' })
  assert.deepEqual(review.warnings, [])
  assert.equal(review.applicant.fullName, 'Kim Exempel')
  assert.equal(review.applicant.token, undefined)
  assert.equal(review.request.message, 'Hej!')
  assert.equal(review.entrance.addressStreet, 'Exempelgatan 1')
  assert.equal(review.unit.titleLegal, '1204')
  assert.equal(review.existingAssignments.length, 2)
  assert.equal(calls.length, 4)
  await assert.rejects(run('requests.review', { ...brf, requestId: 'missing' }), /not pending/)
  assert.equal(calls.length, 5)
})
test('changing one apartment role checks the original role and preserves all other assignments', async (t) => {
  const calls = installFixture(t)
  const from = { unitId: societyId, entranceId: 'e1', unitRole: 'member' }
  const to = { ...from, unitRole: 'tenant' }
  const args = { societyId, userId: societyId, from, to }
  assert.equal((await run('members.change-unit', args)).change.length, 2)
  assert.equal(calls.length, 0)
  await assert.rejects(
    run('members.change-unit', { ...args, from: { ...from, unitRole: 'other' } }, true),
    /role has changed/,
  )
  await assert.rejects(
    run('members.change-unit', { ...args, to: { ...to, entranceId: 'unknown' } }, true),
    /does not match/,
  )
  assert.ok(calls.every((c) => c.path !== '/societies/users-roles'))
  await run('members.change-unit', args, true)
  const [del, add] = calls.slice(-2)
  assert.equal(del.method, 'DELETE')
  assert.deepEqual(del.payload, [
    {
      _id: societyId,
      userId: societyId,
      societyId,
      unitIdOrTitle: societyId,
      entranceId: 'e1',
      unitRole: 'member',
    },
  ])
  assert.equal(add.method, 'POST')
  assert.equal(add.payload[0].unitRole, 'tenant')
  assert.equal(add.query.sendNotifications, 'false')
})
test('reviews flag missing units', async (t) => {
  intercept(t, '/units/get-per-society/' + societyId, () => ok([]))
  const review = await run('requests.review', { ...brf, requestId: 'r1' })
  assert.equal(review.unit, null)
  assert.match(review.warnings.join(' '), /missing/)
})
test('reviews flag a user already assigned to the apartment', async (t) => {
  intercept(t, '/units/get-per-society/' + societyId, () =>
    ok([{ _id: societyId, entranceId: 'e1', residentsList: [{ userId: 'u3', role: 'resident' }] }]),
  )
  const review = await run('requests.review', { ...brf, requestId: 'r1' })
  assert.match(review.warnings.join(' '), /already/)
})
test('membership approval is local until confirmed and checks the whole batch before sending', async (t) => {
  const calls = installFixture(t)
  const preview = await run('requests.approve', approval)
  assert.equal(preview.preview, true)
  assert.equal(preview.change.societyId, societyId)
  assert.equal(calls.length, 0)
  await assert.rejects(
    run('requests.approve', { ...approval, entranceId: 'wrong' }, true),
    /do not match/,
  )
  await assert.rejects(
    run('requests.approve', { ...approval, societyId: 'other' }, true),
    /no longer pending/,
  )
  const { societyId: _, ...one } = approval
  await assert.rejects(
    run('requests.approve-many', { ...brf, requests: [one, one] }, true),
    /only once/,
  )
  await assert.rejects(
    run('requests.approve-many', { ...brf, requests: [one, { ...one, requestId: 'gone' }] }, true),
    /no longer pending/,
  )
  await assert.rejects(run('requests.deny', { ...brf, requestId: 'gone' }, true), /not pending/)
  assert.ok(calls.every((c) => c.method === 'GET' || c.path.endsWith('get-per-societies')))
  assert.equal((await run('requests.approve', approval, true)).applied, true)
  assert.equal(calls.at(-1).path, '/requests/accept-users')
  assert.deepEqual(calls.at(-1).payload, {
    data: [{ id: 'r1', unitRole: 'member', entranceId: 'e1', unitId: societyId }],
  })
})
test('invites distinguish membership, admin, board and nominating roles and explicitly control notifications', async (t) => {
  const calls = installFixture(t)
  const input = { ...brf, email: 'NY@Example.test', unitIdOrTitle: '1204', unitRole: 'member' }
  await run('invites.create', input, true)
  assert.deepEqual(calls[0].payload, [
    { societyId, userEmail: 'ny@example.test', unitIdOrTitle: '1204', unitRole: 'member' },
  ])
  assert.deepEqual(calls[0].query, { sendNotifications: 'true' })
  await run(
    'invites.create',
    { ...input, admin: true, boardRole: 'nominating-committee', sendNotifications: false },
    true,
  )
  const [invitation] = calls[1].payload
  assert.equal(invitation.nominatingCommitteeRole, true)
  assert.equal(invitation.adminRole, '')
  assert.equal(invitation.boardRole, undefined)
  assert.deepEqual(calls[1].query, { sendNotifications: 'false' })
})
test('role replacement reports a partial outcome if the second step fails', async (t) => {
  const methods = []
  intercept(t, '/societies/users-roles', (_, options) => {
    methods.push(options.method)
    return options.method === 'DELETE' ? ok(null) : new Response('private', { status: 409 })
  })
  const input = { ...brf, userId: 'u2', role: 'secretary' }
  const preview = await run('board.assign', input)
  assert.equal(preview.change.length, 2)
  assert.equal(methods.length, 0)
  await assert.rejects(run('board.assign', input, true), /Old board role removed/)
  assert.deepEqual(methods, ['DELETE', 'POST'])
})
test('contract dates distinguish reminders and expirations and suppress terminated contracts', async (t) => {
  installFixture(t)
  const dates = await run('contracts.due', { ...brf, from: '2030-06-01', days: 42 })
  assert.equal(dates.through, '2030-07-12')
  assert.deepEqual(
    dates.items.map((i) => [i.title, i.kind]),
    [
      ['Hiss', 'reminder'],
      ['Hiss', 'expiration'],
    ],
  )
  assert.equal((await run('contracts.due', { ...brf, from: '2030-06-05', days: 1 })).total, 1)
})
test('maintenance totals only recorded SEK for the selected year and keeps measure names', async (t) => {
  installFixture(t)
  const plan = await run('maintenance.year', { ...brf, year: 2031 })
  assert.equal(plan.plannedCost, 120000)
  assert.equal(plan.actualCost, 0)
  assert.equal(plan.items[0].name, 'Tak')
  const history = await run('maintenance.year', { ...brf, year: 2030 })
  assert.equal(history.actualCost, 5000)
  await assert.rejects(
    run('maintenance.postpone', { ...brf, year: 2030, toYear: 2030, measureId: 'm1' }),
    /later year/,
  )
})
test('Swedish discovery and input validation work offline', async (t) => {
  const calls = installFixture(t)
  for (const [query, operation] of [
    ['Felanmälan', 'tickets'],
    ['medlemsregister', 'members'],
    ['Lägenheter', 'units'],
    ['avtal', 'contracts'],
    ['underhållsplan', 'maintenance'],
    ['signering', 'signings'],
  ]) {
    assert.ok(
      searchOperations(query).some((op) => op.name === operation),
      query,
    )
  }
  assert.ok(searchOperations('', true).every((op) => !op.write))
  await assert.rejects(run('society', { societyId: '../another' }), /Invalid arguments/)
  await assert.rejects(run('society', { ...brf, extra: true }), /Invalid arguments/)
  assert.equal(calls.length, 0)
})
