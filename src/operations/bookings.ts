import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import {
  bySociety,
  date,
  fields,
  id,
  nonempty,
  notification,
  read,
  report,
  row,
  rows,
  society,
  workflow,
  write,
  type Context,
  type Row,
} from '../operation.js'
import { asWallTime, localDay, localLabel, milliseconds } from '../time.js'

const facility = { facilityId: id }
const timestamp = z
  .int()
  .positive()
  .max(8_640_000_000_000_000)
  .describe('Exact millisecond value from availability')
const hour = 3600_000
const day = 24 * hour
const rules = [
  'one-active',
  'two-active',
  'three-active',
  'four-active',
  'five-active',
  'unlimited',
] as const
const schedule = z
  .array(z.strictObject({ allowed: z.boolean(), startTime: nonempty, endTime: nonempty }))
  .length(7)
  .describe(
    'Monday through Sunday. ISO timestamps with Swedish wall-clock hours in the UTC fields.',
  )
const facilityUrl = (facilityId: string) => `/facilities/facility/${facilityId}`
const bookingsUrl = (facilityId: string) => `/bookings/get-per-facility/${facilityId}`

interface Slot {
  startDate: number
  endDate: number
  startLocal: string
  endLocal: string
  available: boolean
}

// Match the web calendar. Hourly slots end one millisecond before the next
// starts. Full-day slots use local end-of-day with 59 milliseconds.
function fullDayEnd(start: number) {
  const end = Math.floor(asWallTime(start) / day) * day + day - 941
  return end - (asWallTime(end) - end)
}

export function availability(
  record: Row,
  bookings: Row[],
  date: string,
  days: number,
  unitId?: string,
  now = Date.now(),
) {
  const wallNow = asWallTime(now)
  const schedule = rows(record.weeklySchedule ?? [])
  const range = rows(record.bookingAvailability ?? [])[0]
  const blocked = new Set(
    (Array.isArray(record.blockedDates) ? record.blockedDates : []).map(localDay),
  )
  const fullDay = record.bookingGranularity === 'full-day'
  const hours = /^([1-8])hr$/.exec(String(record.bookingGranularity))?.[1]
  if (record.booking !== false && ((!fullDay && !hours) || schedule.length !== 7)) {
    throw new BoappaError('The facility has no usable weekly schedule or booking interval.')
  }
  const interval = Number(hours ?? 1) * hour
  const taken = bookings.map((b) => ({
    ...b,
    start: milliseconds(b.startDate),
    end: milliseconds(b.endDate),
    unitId: b.unitId,
  }))
  const active = unitId
    ? taken.filter((b) => b.unitId === unitId && b.end > wallNow).length
    : undefined
  const limit = Math.max(1, rules.findIndex((rule) => rule === record.rules) + 1)
  const atLimit = active !== undefined && record.rules !== 'unlimited' && active >= limit
  const from = Date.parse(date + 'T00:00:00Z')
  const slots: Slot[] = []
  const unavailable: Record<string, string> = {}
  for (let n = 0; n < days; n++) {
    const midnight = from + n * day
    const key = new Date(midnight).toISOString().slice(0, 10)
    const entry = schedule[(new Date(midnight).getUTCDay() + 6) % 7]
    if (record.booking === false) unavailable[key] = 'disabled'
    else if (blocked.has(key)) unavailable[key] = 'blocked'
    else if (
      (range?.startDate && key < localDay(range.startDate)) ||
      (range?.endDate && key > localDay(range.endDate))
    )
      unavailable[key] = 'outside booking period'
    else if (!entry?.allowed) unavailable[key] = 'closed'
    else {
      const first = milliseconds(entry.startTime)
      const last = milliseconds(entry.endTime)
      const start = midnight + Math.floor((first % day) / 60000) * 60000
      const length = first % day === 0 && last % day === 0 ? day : Math.abs(last - first)
      const count = fullDay ? 1 : Math.floor(length / interval)
      if (count > 24)
        throw new BoappaError('Unexpected facility schedule spanning more than a day.')
      for (let i = 0; i < count; i++) {
        const startDate = start + i * interval
        const endDate = fullDay ? fullDayEnd(startDate) : startDate + interval - 1
        if (endDate < wallNow) continue
        const occupied = taken.some((b) => b.start <= endDate && b.end >= startDate)
        slots.push({
          startDate,
          endDate,
          startLocal: localLabel(startDate),
          endLocal: fullDay ? key + 'T23:59' : localLabel(endDate + 1),
          available: !occupied,
        })
      }
    }
  }
  return {
    facilityId: record._id,
    societyId: record.societyId,
    facilityName: record.name,
    bookingMessage: record.bookingMessage,
    timeZone: 'Europe/Stockholm',
    rules: record.rules,
    unitActiveBookings: active,
    unitLimitReached: unitId ? atLimit : undefined,
    unavailable,
    slots,
  }
}

async function current(ctx: Context, facilityId: string) {
  const [detail, bookings] = await Promise.all([
    ctx.call(get(facilityUrl(facilityId))),
    ctx.call(get(bookingsUrl(facilityId))),
  ])
  return { detail: row(detail), bookings: rows(bookings) }
}

export const bookingsOperations = [
  read(
    'facilities',
    'List shared facilities, booking rules and schedules for a BRF.',
    society,
    (a) => bySociety('/facilities/get-per-societies/', a.societyId),
  ),
  read(
    'facilities.get',
    'Read one facility including its weekly schedule and blocked dates.',
    facility,
    (a) => get(facilityUrl(a.facilityId)),
  ),
  write(
    'facilities.create',
    'Create a facility. When booking is enabled, include a seven-day schedule and booking granularity.',
    {
      ...society,
      name: nonempty,
      booking: z.boolean(),
      visibility: z.enum(['all', 'board', 'adminonly']),
      rules: z.enum(rules).default('one-active'),
      bookingGranularity: z
        .enum(['1hr', '2hr', '3hr', '4hr', '5hr', '6hr', '7hr', '8hr', 'full-day'])
        .optional(),
      weeklySchedule: schedule.optional(),
      notificationSettings: notification,
      fields: fields
        .optional()
        .describe(
          'Additional fields such as description, bookingMessage, blockedDates, bookingAvailability, notificationEmails.',
        ),
    },
    ({ fields, ...a }, me) => {
      if (a.booking && (!a.bookingGranularity || !a.weeklySchedule))
        throw new BoappaError('Include weeklySchedule and bookingGranularity to enable bookings.')
      return post('/facilities/facility', { ...fields, ...a, userId: me })
    },
  ),
  write(
    'facilities.update',
    'Edit facility fields such as weeklySchedule, blockedDates, bookingAvailability, visibility or rules.',
    { ...facility, fields },
    (a) => patch(facilityUrl(a.facilityId), a.fields),
  ),
  write('facilities.delete', 'Delete a BRF facility.', facility, (a) =>
    del(facilityUrl(a.facilityId)),
  ),
  read(
    'bookings',
    'List facility bookings for administration. Optional inclusive calendar dates.',
    { ...facility, fromDate: date.optional(), toDate: date.optional() },
    (a) => {
      if (a.fromDate && a.toDate && a.fromDate > a.toDate)
        throw new BoappaError('fromDate must precede toDate.')
      return get(bookingsUrl(a.facilityId), {
        fromDate: a.fromDate && Date.parse(a.fromDate),
        toDate: a.toDate && Date.parse(a.toDate) + day - 1,
      })
    },
  ),
  read(
    'bookings.unit',
    'List bookings for one apartment.',
    { unitId: id, fromDate: date.optional() },
    (a) =>
      get(`/bookings/get-per-unit/${a.unitId}`, { fromDate: a.fromDate && Date.parse(a.fromDate) }),
  ),
  report(
    'availability',
    'Compute free and occupied time slots in Swedish local time. Supply a unitId to see its active booking count. Copy startDate and endDate exactly to book.',
    {
      ...facility,
      date,
      days: z.int().min(1).max(31).default(1),
      unitId: id.optional(),
    },
    async (a, ctx) => {
      const data = await current(ctx, a.facilityId)
      return availability(data.detail, data.bookings, a.date, a.days, a.unitId)
    },
  ),
  workflow(
    'bookings.create',
    'Reserve one free slot from availability. Use a unit from units.user. Set isAdmin for an association booking.',
    {
      ...society,
      ...facility,
      unitId: id,
      startDate: timestamp,
      endDate: timestamp,
      isAdmin: z.boolean().default(false),
    },
    (a, me) => {
      if (a.endDate <= a.startDate || a.endDate - a.startDate >= day)
        throw new BoappaError('Use one complete time slot from availability.')
      const change = post('/bookings/booking', { ...a, userId: me })
      return {
        preview: { ...change, startLocal: localLabel(a.startDate) },
        commit: async (ctx) => {
          const [{ detail, bookings }, units] = await Promise.all([
            current(ctx, a.facilityId),
            ctx.call(get('/units/get-user-units/' + ctx.userId)),
          ])
          if (detail.societyId !== a.societyId || detail._id !== a.facilityId)
            throw new BoappaError('The facility does not match the requested association.')
          if (
            !rows(units).some(
              (u) => u._id === a.unitId && u.societyId === a.societyId && !u.isUnassigned,
            )
          )
            throw new BoappaError('Choose an assigned apartment from units.user in this BRF.')
          const result = availability(
            detail,
            bookings,
            localLabel(a.startDate).slice(0, 10),
            1,
            a.unitId,
          )
          if (
            !result.slots.some(
              (s) => s.startDate === a.startDate && s.endDate === a.endDate && s.available,
            )
          )
            throw new BoappaError('This slot is unavailable. Check availability again.')
          if (result.unitLimitReached && !a.isAdmin)
            throw new BoappaError('The apartment has reached its active booking limit.')
          return ctx.call(change)
        },
      }
    },
  ),
  write(
    'bookings.cancel',
    'Cancel an existing facility booking by its booking _id.',
    { bookingId: id },
    (a) => del(`/bookings/booking/${a.bookingId}`),
  ),
]
