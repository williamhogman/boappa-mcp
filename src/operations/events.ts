import { z } from 'zod'
import { asWallTime, calendarTime, localLabel, milliseconds } from '../time.js'
import { BoappaError, del, get, patch, post } from '../api.js'
import {
  bySociety,
  id,
  instant,
  nonempty,
  notification,
  read,
  report,
  row,
  rows,
  society,
  write,
  type Row,
} from '../operation.js'

const calendar = z
  .enum(['board', 'society'])
  .describe('Board meetings or events visible to members')
const event = { calendar, eventId: id }
const base = (name: string) => (name === 'board' ? '/boardroom-events' : '/events')
const path = (a: { calendar: string; eventId: string }) => `${base(a.calendar)}/event/${a.eventId}`

function withTimes(item: Row) {
  return {
    ...item,
    startLocal: localLabel(item.startDate),
    endLocal: localLabel(item.endDate ?? item.startDate),
  }
}

const editable = z.strictObject({
  title: nonempty,
  startDate: instant,
  endDate: instant,
  description: z.string(),
  location: z.string(),
  isAllDay: z.boolean(),
  attendanceEnabled: z.boolean(),
  isCommentDisabled: z.boolean(),
  notificationSettings: notification.removeDefault(),
  documentIds: z.array(id),
})

function eventFields({
  startDate,
  endDate,
  documentIds,
  ...details
}: Partial<z.infer<typeof editable>>) {
  const start = startDate && calendarTime(startDate)
  const end = endDate && calendarTime(endDate)
  if (start && end && (start >= end || Date.parse(endDate!) <= Date.parse(startDate!)))
    throw new BoappaError('Event must end after it starts on the Swedish calendar.')
  return {
    ...details,
    ...(start && { startDate: start }),
    ...(end && { endDate: end }),
    ...(documentIds && { documentsIds: documentIds }),
  }
}

export const eventsOperations = [
  report(
    'events',
    'List calendar events for the board (default) or society. Optionally filter by overlapping time range.',
    {
      ...society,
      calendar: calendar.default('board'),
      from: instant.optional(),
      to: instant.optional(),
    },
    async (a, ctx) => {
      if (a.from && a.to && Date.parse(a.from) > Date.parse(a.to))
        throw new BoappaError('from must precede to.')
      const list = rows(
        await ctx.call(
          a.calendar === 'board'
            ? bySociety('/boardroom-events/get-per-societies', a.societyId)
            : get(`/events/get-per-society/${a.societyId}`),
        ),
      )
      const from = a.from ? asWallTime(Date.parse(a.from)) : -Infinity
      const to = a.to ? asWallTime(Date.parse(a.to)) : Infinity
      return list
        .filter(
          (item) =>
            milliseconds(item.endDate ?? item.startDate) >= from &&
            milliseconds(item.startDate) <= to,
        )
        .sort((a, b) => milliseconds(a.startDate) - milliseconds(b.startDate))
        .map(withTimes)
    },
  ),
  report('events.get', 'Read one event with Swedish local times.', event, async (a, ctx) =>
    withTimes(row(await ctx.call(get(path(a))))),
  ),
  read('events.attendance', 'List attendance for an event.', event, (a) =>
    get(path(a) + '/attendance-list'),
  ),
  write(
    'events.create',
    'Add a meeting or event. Specify calendar explicitly. Use ISO timestamps with Swedish offsets or Z.',
    {
      ...society,
      calendar,
      ...editable.shape,
      description: z.string().default(''),
      location: z.string().default(''),
      isAllDay: z.boolean().default(false),
      attendanceEnabled: z.boolean().default(true),
      isCommentDisabled: z.boolean().default(false),
      notificationSettings: notification,
      documentIds: z.array(id).default([]),
    },
    ({ calendar, societyId, ...details }, me) =>
      post(base(calendar) + '/event', { societyId, userId: me, ...eventFields(details) }),
  ),
  write(
    'events.update',
    'Edit event fields. Dates use the same ISO offsets as events.create. To replace the attached files set documentIds.',
    {
      ...event,
      fields: editable
        .partial()
        .refine((v) => Object.keys(v).length > 0, 'Choose fields to change.'),
    },
    (a) => patch(path(a), eventFields(a.fields)),
  ),
  write(
    'events.delete',
    'Delete an event. Optionally notify participants.',
    { ...event, notificationSetting: notification },
    (a) => del(path(a), undefined, { notificationSetting: a.notificationSetting }),
  ),
  write(
    'events.rsvp',
    'Update your attendance.',
    { ...event, status: z.enum(['attending', 'not_attending']), comment: z.string().default('') },
    (a) => post(path(a) + '/attendance', { status: a.status, comment: a.comment }),
  ),
]
