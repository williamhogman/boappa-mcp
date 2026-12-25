import assert from 'node:assert/strict'
import test from 'node:test'
import { findOperation } from '../dist/catalog.js'
import { availability } from '../dist/operations/bookings.js'
import { asWallTime, calendarTime, localDay } from '../dist/time.js'
import {
  installFixture,
  offline,
  ok,
  userId as id,
  startDate,
  endDate,
  facility,
} from './fixtures/api.js'

const brf = { societyId: id }
const run = (name, args, confirm = false) => findOperation(name).run(args, { confirm })
const event = {
  ...brf,
  calendar: 'board',
  title: 'Möte',
  startDate: '2090-06-05T08:00:00+02:00',
  endDate: '2090-06-05T10:00:00+02:00',
}
const slot = { ...brf, facilityId: id, unitId: id, startDate, endDate }
const selected = '2090-06-05'

test('Stockholm calendar conversions include DST transitions and keep milliseconds', () => {
  assert.equal(calendarTime('2030-01-31T23:30:01.123Z'), '2030-02-01T00:30:01.123Z')
  assert.equal(calendarTime('2030-06-30T22:30:00Z'), '2030-07-01T00:30:00.000Z')
  assert.equal(localDay('2030-06-30T22:30:00Z'), '2030-07-01')
  assert.equal(asWallTime(Date.parse('2026-03-29T01:00Z')), Date.parse('2026-03-29T03:00Z'))
  assert.equal(asWallTime(Date.parse('2026-10-25T01:00Z')), Date.parse('2026-10-25T02:00Z'))
})
test('board and member events use separate paths, Swedish wall time and attachment IDs', async (t) => {
  const calls = installFixture(t)
  const preview = await run('events.create', { ...event, documentIds: ['doc'] })
  assert.equal(calls.length, 0)
  assert.equal(preview.change.path, '/boardroom-events/event')
  assert.equal(preview.change.body.startDate, '2090-06-05T08:00:00.000Z')
  assert.equal(preview.change.body.notificationSettings, 'none')
  assert.deepEqual(preview.change.body.documentsIds, ['doc'])
  await run('events.create', { ...event, calendar: 'society' }, true)
  assert.equal(calls[0].path, '/events/event')
  assert.equal(calls[0].payload.userId, id)
  const update = await run('events.update', {
    calendar: 'board',
    eventId: id,
    fields: { startDate: '2090-06-05T06:00:00Z', documentIds: [] },
  })
  assert.deepEqual(update.change.body, { startDate: '2090-06-05T08:00:00.000Z', documentsIds: [] })
  await assert.rejects(run('events.create', { ...event, endDate: event.startDate }), /must end/)
  await assert.rejects(run('events.create', { ...event, startDate: '2090-06-05T06:00' }), /Invalid/)
  await assert.rejects(run('events.create', { ...event, calendar: undefined }), /Invalid/)
  assert.equal(
    (await run('events.get', { calendar: 'board', eventId: id })).startLocal,
    '2090-06-05T08:00',
  )
  const result = await run('events', {
    ...brf,
    from: '2090-06-05T06:30:00Z',
    to: '2090-06-05T08:00:00Z',
  })
  assert.deepEqual(
    result.map((e) => e._id),
    ['next'],
  )
})
test('availability marks only overlapping slots unavailable, separately flags unit limits', () => {
  const results = availability(
    facility,
    [{ ...slot, startDate: startDate - 1000, endDate: startDate }],
    selected,
    1,
    id,
  )
  assert.deepEqual(
    results.slots.map((s) => s.available),
    [false, true, true],
  )
  assert.equal(results.unitActiveBookings, 1)
  assert.equal(results.unitLimitReached, true)
  assert.equal(results.slots[0].endLocal, '2090-06-05T09:00')
  assert.equal(results.slots[0].endDate, endDate)
  const unlimited = availability({ ...facility, rules: 'unlimited' }, [slot], selected, 1, id)
  assert.equal(unlimited.unitLimitReached, false)
  const other = availability(facility, [slot], selected, 1, 'another')
  assert.equal(other.unitLimitReached, false)
  assert.equal(other.slots[0].available, false)
})
test('weekly schedules use Monday first, local blocked dates, periods, and past-slot filtering', () => {
  const schedule = facility.weeklySchedule.map((d, i) => ({ ...d, allowed: i === 0 || i === 1 }))
  const limited = {
    ...facility,
    weeklySchedule: schedule,
    blockedDates: ['2030-01-06T23:00:00Z'],
    bookingAvailability: [{ startDate: '2030-01-07', endDate: '2030-01-09' }],
  }
  const result = availability(
    limited,
    [],
    '2030-01-06',
    5,
    undefined,
    Date.parse('2030-01-08T08:30:00Z'),
  )
  assert.deepEqual(result.unavailable, {
    '2030-01-06': 'outside booking period',
    '2030-01-07': 'blocked',
    '2030-01-09': 'closed',
    '2030-01-10': 'outside booking period',
  })
  assert.deepEqual(
    result.slots.map((s) => s.startLocal),
    ['2030-01-08T09:00', '2030-01-08T10:00'],
  )
  assert.deepEqual(availability({ booking: false }, [], selected, 1).unavailable, {
    [selected]: 'disabled',
  })
  assert.throws(
    () => availability({ ...facility, weeklySchedule: [] }, [], selected, 1),
    /schedule/,
  )
  assert.throws(
    () => availability({ ...facility, bookingGranularity: 'bad' }, [], selected, 1),
    /schedule/,
  )
})
test('full-day slots match Swedish end-of-day across both clock changes', () => {
  const schedule = facility.weeklySchedule.map((d) => ({
    ...d,
    startTime: '2018-04-02T00:00:00Z',
    endTime: '2018-04-02T00:00:00Z',
  }))
  const allDay = { ...facility, bookingGranularity: 'full-day', weeklySchedule: schedule }
  for (const [date, expected] of [
    ['2026-03-29', '21:59:59.059'],
    ['2026-10-25', '22:59:59.059'],
  ]) {
    const { slots } = availability(allDay, [], date, 1, undefined, 0)
    assert.equal(slots.length, 1)
    assert.equal(slots[0].startLocal, date + 'T00:00')
    assert.equal(slots[0].endDate, Date.parse(date + 'T' + expected + 'Z'))
    assert.equal(slots[0].endLocal, date + 'T23:59')
  }
  assert.equal(
    availability({ ...facility, weeklySchedule: schedule }, [], selected, 1).slots.length,
    24,
  )
})
test('bookings recheck units, facility and the exact schedule before reserving', async (t) => {
  const calls = installFixture(t)
  assert.equal((await run('bookings.create', slot)).preview, true)
  assert.equal(calls.length, 0)
  await assert.rejects(
    run('bookings.create', { ...slot, unitId: 'other' }, true),
    /assigned apartment/,
  )
  await assert.rejects(
    run('bookings.create', { ...slot, societyId: 'other' }, true),
    /requested association/,
  )
  await assert.rejects(
    run('bookings.create', { ...slot, endDate: endDate + 1 }, true),
    /unavailable/,
  )
  await assert.rejects(
    run('bookings.create', { ...slot, endDate: startDate }, true),
    /complete time slot/,
  )
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0)
  await run('bookings.create', slot, true)
  assert.equal(calls.at(-1).method, 'POST')
  assert.deepEqual(calls.at(-1).payload, { ...slot, userId: id, isAdmin: false })
})
test('a concurrent booking prevents double booking even in admin mode', async (t) => {
  const calls = installFixture(t)
  const normal = offline(calls)
  let taken = []
  t.mock.method(globalThis, 'fetch', (url, options) =>
    url.pathname.startsWith('/bookings/get-per-facility/') ? ok(taken) : normal(url, options),
  )
  assert.equal(
    (await run('availability', { facilityId: id, date: selected })).slots[0].available,
    true,
  )
  taken = [slot]
  await assert.rejects(run('bookings.create', { ...slot, isAdmin: true }, true), /unavailable/)
  taken = [{ ...slot, startDate: startDate + 3600000, endDate: endDate + 3600000 }]
  await assert.rejects(run('bookings.create', slot, true), /active booking limit/)
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0)
  await run('bookings.create', { ...slot, isAdmin: true }, true)
  assert.equal(calls.at(-1).payload.isAdmin, true)
})
