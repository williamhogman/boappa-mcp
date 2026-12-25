import { z } from 'zod'
import { asWallTime, localDay, localLabel, milliseconds } from '../time.js'
import { BoappaError, get, messageOf, patch, post } from '../api.js'
import { memberships } from '../society.js'
import {
  bySociety,
  date,
  fields,
  id,
  limit,
  nonempty,
  offset,
  pageOf,
  pick,
  read,
  report,
  row,
  rows,
  society,
  write,
  type Row,
} from '../operation.js'

function association(record: Row, userId: string) {
  const hasRole = (key: string) => rows(record[key] ?? []).find((r) => r.userId === userId)
  return {
    ...pick(
      record,
      '_id',
      'name',
      'organisationNumber',
      'addressCity',
      'status',
      'documentsRootFolderId',
      'boardDocumentsRootFolderId',
    ),
    isAdmin: record.masterAdminUserId === userId || !!hasRole('adminsList'),
    isMasterAdmin: record.masterAdminUserId === userId,
    boardRole: hasRole('boardMembersList')?.role ?? null,
  }
}

function pageSummary(value: unknown, ...keys: string[]) {
  const data = row(value)
  const items = rows(data.items)
  return {
    ...pick(data, 'total', 'currentPage', 'pages', 'nextCursor'),
    shown: Math.min(items.length, 5),
    items: items.slice(0, 5).map((item) => pick(item, ...keys)),
  }
}

// Show reminders separately from expirations. A reminder date is not a
// contractual notice period, and a running contract may have no expiration.
function deadlines(contracts: Row[], from: string, days: number, offset: number, limit: number) {
  const through = new Date(Date.parse(from) + (days - 1) * 86_400_000).toISOString().slice(0, 10)
  const dates = contracts
    .filter((c) => c.status !== 'terminated')
    .flatMap((c) =>
      ['notificationDate', 'endDate'].flatMap((key) => {
        if (!c[key]) return []
        const date = localDay(c[key])
        if (date < from || date > through) return []
        return [
          {
            ...pick(c, '_id', 'title', 'company', 'running', 'status'),
            date,
            kind: key === 'endDate' ? 'expiration' : 'reminder',
          },
        ]
      }),
    )
    .sort((a, b) => a.date.localeCompare(b.date))
  return { from, through, ...pageOf(dates, offset, limit) }
}

export const associationOperations = [
  report(
    'societies',
    'List your BRFs, association IDs, roles and document roots. Start here.',
    {},
    async (_, ctx) =>
      rows(await ctx.call(memberships(ctx.userId))).map((s) => association(s, ctx.userId)),
  ),
  report('whoami', 'Show the signed-in Boappa profile and ID.', {}, async (_, ctx) =>
    pick(
      row(await ctx.call(get(`/users/user/${ctx.userId}`))),
      '_id',
      'name',
      'surname',
      'fullName',
      'email',
    ),
  ),
  read(
    'society',
    'Full BRF record including settings, board, admins and pending invites. Contains personal data.',
    society,
    (a) => get(`/societies/society/${a.societyId}`),
  ),
  report(
    'overview',
    'BRF admin overview. Pending membership requests, open tickets, signings, contract dates and upcoming board meetings. Includes partial failures.',
    society,
    async ({ societyId }, ctx) => {
      const record = row(await ctx.call(get(`/societies/society/${societyId}`)))
      const sections = {
        joinRequests: async () => {
          const requests = rows(await ctx.call(bySociety('/requests/get-per-societies', societyId)))
          return {
            total: requests.length,
            items: requests
              .slice(0, 5)
              .map((r) => pick(r, '_id', 'unitId', 'userId', 'role', 'createdAt')),
          }
        },
        openTickets: async () =>
          pageSummary(
            await ctx.call(get(`/${societyId}/ticket/board`, { page: 0, status: 'open' })),
            'id',
            'ticketNumber',
            'title',
            'updatedAt',
            'unreadMessages',
            'status',
            'variant',
          ),
        signings: async () =>
          pageSummary(
            await ctx.call(
              get('/signings', { societyId, view: 'board', group: 'ongoing', limit: 10 }),
            ),
            'id',
            'title',
            'deadline',
            'canRemind',
          ),
        contractDates: async () =>
          deadlines(
            rows(await ctx.call(bySociety('/contracts/get-per-societies', societyId))),
            localDay(Date.now()),
            60,
            0,
            5,
          ),
        boardCalendar: async () => {
          const now = asWallTime(Date.now())
          const events = rows(
            await ctx.call(bySociety('/boardroom-events/get-per-societies', societyId)),
          )
            .filter((r) => milliseconds(r.endDate ?? r.startDate) >= now)
            .sort((a, b) => milliseconds(a.startDate) - milliseconds(b.startDate))
          return {
            total: events.length,
            timeZone: 'Europe/Stockholm',
            items: events.slice(0, 5).map((r) => ({
              ...pick(r, '_id', 'title', 'location', 'isAllDay'),
              startLocal: localLabel(r.startDate),
              endLocal: localLabel(r.endDate ?? r.startDate),
            })),
          }
        },
      }
      const results = await Promise.all(
        Object.entries(sections).map(async ([name, load]) => {
          try {
            return [name, await load()]
          } catch (error) {
            if (ctx.signal?.aborted || (error instanceof BoappaError && error.status === 401))
              throw error
            return [name, { error: messageOf(error) }]
          }
        }),
      )
      return {
        society: association(record, ctx.userId),
        pendingInvitations: rows(record.preApprovedList ?? []).length,
        ...Object.fromEntries(results),
      }
    },
  ),
  report(
    'contracts.due',
    'Upcoming reminders and end dates for non-terminated contracts. Defaults to the next 60 days including today.',
    {
      ...society,
      from: date.optional(),
      days: z.int().min(1).max(3660).default(60),
      offset,
      limit,
    },
    async (a, ctx) =>
      deadlines(
        rows(await ctx.call(bySociety('/contracts/get-per-societies', a.societyId))),
        a.from ?? localDay(Date.now()),
        a.days,
        a.offset,
        a.limit,
      ),
  ),
  report(
    'board',
    'Board roles, administrators, nominating committee and blocked user IDs. Resolve names in the BRF directory by default.',
    { ...society, includeNames: z.boolean().default(true) },
    async (a, ctx) => {
      const record = row(await ctx.call(get(`/societies/society/${a.societyId}`)))
      const roles = pick(
        record,
        'name',
        'masterAdminUserId',
        'boardMembersList',
        'adminsList',
        'nominatingCommitteeList',
        'blockList',
      )
      if (!a.includeNames) return roles
      const userIds = new Set([
        record.masterAdminUserId,
        ...['boardMembersList', 'adminsList', 'nominatingCommitteeList'].flatMap((k) =>
          rows(record[k] ?? []).map((r) => r.userId),
        ),
      ])
      try {
        const directory = rows(await ctx.call(get(`/societies/society/${a.societyId}/users`)))
        return {
          ...roles,
          people: directory
            .filter((u) => userIds.has(u._id))
            .map((u) => pick(u, '_id', 'fullName', 'name', 'surname')),
        }
      } catch (error) {
        if (ctx.signal?.aborted || (error instanceof BoappaError && error.status === 401))
          throw error
        return { ...roles, namesError: messageOf(error) }
      }
    },
  ),
  read('statistics', 'Association statistics and activity (statistik).', society, (a) =>
    get(`/stats/get-society-statistics/${a.societyId}`),
  ),
  read(
    'societies.search',
    'Find a BRF by name or organisation number.',
    { term: nonempty, limit },
    (a) => get('/societies/search', a),
  ),
  read(
    'societies.lookup',
    'Find a BRF by exact organisation number.',
    { organisationNumber: z.string().regex(/^\d{6}-?\d{4}$/) },
    (a) =>
      get('/societies/list', {
        isSearchByOrgNumber: true,
        term: a.organisationNumber.replace(/^(\d{6})(\d{4})$/, '$1-$2'),
      }),
  ),
  read('societies.blocked', 'Get IDs of associations blocking this account.', {}, () =>
    get('/societies/get-user-blocked-society-ids'),
  ),
  read('features', 'List Boappa feature flags available to the account.', {}, () =>
    get('/features'),
  ),
  write(
    'society.update',
    'Update BRF settings, address, description, billing fields or hiddenSocietyWidgets. Pass only changed fields.',
    { ...society, fields },
    (a) => patch(`/societies/society/${a.societyId}`, a.fields),
  ),
  write(
    'society.create',
    'Register a new association. Include name, organisationNumber, address and societyTypeDisplayName.',
    { fields },
    (a) => post('/societies/society', a.fields),
  ),
  write('society.activate', 'Activate a BRF. This can start a trial.', society, (a) =>
    post(`/societies/activate-society/${a.societyId}`),
  ),
  // Despite its HTTP verb this endpoint changes membership.
  write('society.leave', 'Remove yourself from this association and lose access.', society, (a) =>
    get(`/societies/remove-self-from-society/${a.societyId}`),
  ),
  read(
    'billing.cost',
    'View subscription cost summary.',
    { ...society, partnerNameId: id.optional() },
    (a) =>
      get(`/societies/society/${a.societyId}/cost-summary`, { partnerNameId: a.partnerNameId }),
  ),
  read(
    'billing.information',
    'Check premium pricing and an optional discount code.',
    { ...society, discountCode: nonempty.optional() },
    (a) =>
      post(`/societies/society/${a.societyId}/premium-information`, {
        discountCode: a.discountCode,
      }),
  ),
  write(
    'billing.subscribe',
    'Start a paid premium subscription for this BRF.',
    { ...society, discountCode: nonempty.optional() },
    (a) =>
      post(`/societies/society/${a.societyId}/start-premium`, { discountCode: a.discountCode }),
  ),
  ...['listings', 'sold'].map((type) =>
    read(
      `properties.${type}`,
      `List property records (${type}) for the BRF.`,
      { ...society, limit, offset },
      (a) => get(`/societies/society/${a.societyId}/${type}`, { limit: a.limit, offset: a.offset }),
    ),
  ),
  read('website', 'Get the public BRF website configuration.', society, (a) =>
    get(`/societies-websites/get-per-society/${a.societyId}`),
  ),
  write(
    'website.update',
    'Update the public BRF website using its website ID.',
    { websiteId: id, fields },
    (a) => patch(`/societies-websites/website/${a.websiteId}`, a.fields),
  ),
  read(
    'user',
    'Read a user profile. Include societyId for association-specific details.',
    { userId: id, societyId: id.optional() },
    (a) => get(`/users/user/${a.userId}`, { societyId: a.societyId }),
  ),
  write(
    'profile.update',
    'Update your own profile or notification preferences.',
    { fields },
    (a, me) => patch(`/users/user/${me}`, a.fields),
  ),
  read('notifications', 'List notifications without marking them read.', {}, () =>
    get('/notifications/list'),
  ),
  read('notifications.counts', 'Unread and unseen notification counts.', {}, () =>
    get('/notifications/get-user-unread-unseen-count'),
  ),
  read('notifications.get', 'Look up a notification.', { notificationId: id }, (a) =>
    get(`/notifications/notification/${a.notificationId}`),
  ),
  write(
    'notifications.types-seen',
    'Mark selected notification types seen with the Boappa payload.',
    { fields },
    (a) => post('/notifications/set-types-seen', a.fields),
  ),
  ...['read', 'seen'].map((state) =>
    write(
      `notifications.${state}`,
      `Mark notifications ${state}.`,
      { notificationIds: z.array(id).min(1) },
      (a) => post(`/notifications/set-${state}`, a),
    ),
  ),
]
