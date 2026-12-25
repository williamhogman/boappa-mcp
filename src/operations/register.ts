import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import {
  bySociety,
  fields,
  id,
  ids,
  limit,
  nonempty,
  offset,
  pageOf,
  pick,
  read,
  report,
  row,
  rows,
  searchRows,
  society,
  workflow,
  write,
  type Context,
  type Row,
} from '../operation.js'

const unitRole = z.enum([
  'member',
  'resident',
  'tenant',
  'relative',
  'propertymanager',
  'customer-rep',
  'other',
])
const boardRole = z.enum([
  'president',
  'vicepresident',
  'treasury',
  'member',
  'secretary',
  'alternate',
  'advisor',
  'nominating-committee',
])
const person = { ...society, userId: id }
const assignment = z.strictObject({ unitId: id, entranceId: id, unitRole })
const search = { ...society, search: nonempty.optional(), limit, offset }
const approval = z.strictObject({ requestId: id, unitRole, entranceId: id, unitId: id })
const invite = z.strictObject({
  email: z.email(),
  unitIdOrTitle: nonempty,
  unitRole,
  boardRole: boardRole.optional(),
  admin: z.boolean().default(false),
})

function roleFields(role: z.infer<typeof boardRole> | undefined) {
  return role === 'nominating-committee' ? { nominatingCommitteeRole: true } : { boardRole: role }
}

function invitePlan(
  societyId: string,
  invites: z.infer<typeof invite>[],
  sendNotifications: boolean,
) {
  return post(
    '/societies/users-roles',
    invites.map((item) => ({
      societyId,
      userEmail: item.email.toLowerCase(),
      unitIdOrTitle: item.unitIdOrTitle,
      unitRole: item.unitRole,
      ...roleFields(item.boardRole),
      ...(item.admin ? { adminRole: '' } : {}),
    })),
    { sendNotifications },
  )
}

function acceptPlan(requests: z.infer<typeof approval>[]) {
  return post('/requests/accept-users', {
    data: requests.map(({ requestId, ...rest }) => ({ id: requestId, ...rest })),
  })
}

async function pendingRequests(ctx: Context, societyId: string) {
  const all = rows(await ctx.call(bySociety('/requests/get-per-societies', societyId)))
  return new Map(
    all.filter((r) => !r.societyId || r.societyId === societyId).map((r) => [r._id, r]),
  )
}

async function addressBook(ctx: Context, societyId: string) {
  const [units, entrances] = await Promise.all([
    ctx.call(get('/units/get-per-society/' + societyId)),
    ctx.call(bySociety('/society-entrances/get-per-societies', societyId)),
  ])
  const index = (list: unknown) =>
    new Map(
      rows(list)
        .filter((r) => !r.societyId || r.societyId === societyId)
        .map((r) => [r._id, r]),
    )
  return { units: index(units), entrances: index(entrances) }
}

function accept(societyId: string, requests: z.infer<typeof approval>[]) {
  if (new Set(requests.map((r) => r.requestId)).size !== requests.length)
    throw new BoappaError('Each request may be approved only once.')
  const change = acceptPlan(requests)
  return {
    preview: { societyId, ...change },
    commit: async (ctx: Context) => {
      const pending = await pendingRequests(ctx, societyId)
      if (requests.some((r) => !pending.has(r.requestId)))
        throw new BoappaError(
          'A request is no longer pending in this association. Review requests again.',
        )
      const { units, entrances } = await addressBook(ctx, societyId)
      for (const r of requests) {
        if (!entrances.has(r.entranceId) || units.get(r.unitId)?.entranceId !== r.entranceId)
          throw new BoappaError(
            'Apartment and entrance do not match this BRF register. Review the unit before approving.',
          )
      }
      return ctx.call(change)
    },
  }
}

function joinMembers(users: Row[], units: Row[]) {
  const members = new Map<string, Row & { units: Row[] }>()
  for (const user of users) {
    if (typeof user._id !== 'string') throw new BoappaError('Missing member ID in Boappa register.')
    members.set(user._id, {
      ...pick(user, '_id', 'name', 'surname', 'fullName', 'unitString'),
      units: [],
    })
  }
  for (const unit of units) {
    for (const r of rows(unit.residentsList ?? [])) {
      if (typeof r.userId !== 'string') continue
      const member = members.get(r.userId) ?? { _id: r.userId, units: [] as Row[] }
      member.units.push({
        ...pick(unit, '_id', 'title', 'titleLegal', 'entranceId', 'isUnassigned'),
        role: r.role,
      })
      members.set(r.userId, member)
    }
  }
  return [...members.values()]
}

type Assignment = z.infer<typeof assignment>
function changeUnit(
  who: { societyId: string; userId: string },
  from?: Assignment,
  to?: Assignment,
) {
  const record = ({ unitId, entranceId, unitRole }: Assignment) => ({
    ...who,
    unitIdOrTitle: unitId,
    entranceId,
    unitRole,
  })
  const remove = from && del('/societies/users-roles', [{ ...record(from), _id: from.unitId }])
  const add = to && post('/societies/users-roles', [record(to)], { sendNotifications: false })
  if (from && to && from.unitId === to.unitId && from.unitRole === to.unitRole)
    throw new BoappaError('The assignment is unchanged.')
  return {
    preview: [remove, add].filter(Boolean),
    commit: async (ctx: Context) => {
      const { units } = await addressBook(ctx, who.societyId)
      const existing = (a: Assignment) => {
        const unit = units.get(a.unitId)
        if (!unit || unit.entranceId !== a.entranceId)
          throw new BoappaError('The apartment does not match the BRF and entrance.')
        return rows(unit.residentsList ?? []).find((r) => r.userId === who.userId)
      }
      if (from && existing(from)?.role !== from.unitRole)
        throw new BoappaError('The current apartment role has changed. Check members again.')
      if (to && existing(to) && to.unitId !== from?.unitId)
        throw new BoappaError('This member already has a role in the destination apartment.')
      const removed = remove && (await ctx.call(remove))
      if (!add) return removed
      try {
        return await ctx.call(add)
      } catch (error) {
        if (!remove) throw error
        throw new BoappaError(
          'Old apartment assignment removed. Check the register before retrying the new assignment.',
        )
      }
    },
  }
}

export const registerOperations = [
  report(
    'members',
    'Search the BRF member register (medlemsregister) by name, apartment or user ID. Filter by unit role. Use user for contact details.',
    { ...search, role: unitRole.optional(), unitId: id.optional() },
    async (a, ctx) => {
      const [users, units] = await Promise.all([
        ctx.call(get(`/societies/society/${a.societyId}/users`)),
        ctx.call(get(`/units/get-per-society/${a.societyId}`)),
      ])
      const people = joinMembers(rows(users), rows(units)).filter((m) => {
        if (
          (a.role || a.unitId) &&
          !m.units.some((u) => (!a.role || u.role === a.role) && (!a.unitId || u._id === a.unitId))
        )
          return false
        return (
          !a.search ||
          [
            m._id,
            m.fullName,
            m.name,
            m.surname,
            m.unitString,
            ...m.units.flatMap((u) => [u.title, u.titleLegal]),
          ].some((v) =>
            String(v ?? '')
              .toLocaleLowerCase('sv-SE')
              .includes(a.search!.toLocaleLowerCase('sv-SE')),
          )
        )
      })
      return pageOf(people, a.offset, a.limit)
    },
  ),
  read(
    'members.directory',
    'List the BRF directory including names and unit labels.',
    society,
    (a) => get(`/societies/society/${a.societyId}/users`),
  ),
  read('members.all', 'User directory across all associations visible to you.', {}, () =>
    get('/societies/society/users'),
  ),
  workflow(
    'members.assign-unit',
    'Assign an existing member to another apartment. Use invites.create for new members.',
    { ...person, ...assignment.shape },
    ({ societyId, userId, ...to }) => changeUnit({ societyId, userId }, undefined, to),
  ),
  workflow(
    'members.unassign-unit',
    'Remove only the specified apartment role. Check the current role in members before confirming.',
    { ...person, ...assignment.shape },
    ({ societyId, userId, ...from }) => changeUnit({ societyId, userId }, from),
  ),
  workflow(
    'members.change-unit',
    'Move a resident or change their role in one apartment. Verifies the old assignment before removing and replacing it in two steps.',
    { ...person, from: assignment, to: assignment },
    ({ from, to, ...who }) => changeUnit(who, from, to),
  ),
  report(
    'units',
    'Search the apartment register (lägenheter) by unit title or legal number. Includes resident IDs and roles.',
    { ...search, entranceId: id.optional() },
    async (a, ctx) => {
      const units = rows(await ctx.call(get(`/units/get-per-society/${a.societyId}`))).filter(
        (u) => !a.entranceId || u.entranceId === a.entranceId,
      )
      return pageOf(
        searchRows(units, a.search, 'title', 'titleLegal', 'membershipId', '_id'),
        a.offset,
        a.limit,
      )
    },
  ),
  read(
    'units.user',
    'Get apartments for a user. Defaults to your own.',
    { userId: id.optional() },
    (a, me) => get(`/units/get-user-units/${a.userId ?? me}`),
  ),
  read('units.get', 'Get apartment details.', { unitId: id }, (a) =>
    get(`/units/unit/${a.unitId}`),
  ),
  ...['estimate', 'trend'].map((kind) =>
    read(`units.${kind}`, `Get the property ${kind} for an apartment.`, { unitId: id }, (a) =>
      get(`/units/unit/${a.unitId}/${kind}`),
    ),
  ),
  write(
    'units.create',
    'Create an apartment. Include its legal apartment number and entrance. Optional fields include size, numberRooms, fee and societyShare.',
    {
      ...society,
      titleLegal: nonempty,
      title: z.string().default(''),
      entranceId: id,
      floor: z.number().optional(),
      fields: fields.optional(),
    },
    ({ fields, ...a }) => post('/units/unit', { ...fields, ...a }),
  ),
  write(
    'units.update',
    'Update an apartment by ID, for example titleLegal, fee, size or comment.',
    { unitId: id, fields },
    (a) => patch(`/units/unit/${a.unitId}`, a.fields),
  ),
  write('units.delete', 'Delete an apartment from the register.', { unitId: id }, (a) =>
    del(`/units/unit/${a.unitId}`),
  ),
  read(
    'entrances',
    'List entrances with address and ID for the apartment register.',
    society,
    (a) => bySociety('/society-entrances/get-per-societies', a.societyId),
  ),
  write(
    'entrances.create',
    'Add an entrance or street address.',
    { ...society, addressStreet: nonempty, fields: fields.optional() },
    ({ fields, ...a }) => post('/society-entrances/entrance', { ...fields, ...a }),
  ),
  write('entrances.update', 'Edit entrance address fields.', { entranceId: id, fields }, (a) =>
    patch(`/society-entrances/entrance/${a.entranceId}`, a.fields),
  ),
  write('entrances.delete', 'Delete an entrance.', { entranceId: id }, (a) =>
    del(`/society-entrances/entrance/${a.entranceId}`),
  ),
  read(
    'requests',
    'Pending membership requests (anslutningsförfrågningar). Use requests.review before deciding.',
    society,
    (a) => bySociety('/requests/get-per-societies', a.societyId),
  ),
  report(
    'requests.review',
    'Review one pending applicant, requested role, address and existing apartment assignments. Verify eligibility independently before approval.',
    { ...society, requestId: id },
    async ({ societyId, requestId }, ctx) => {
      const request = (await pendingRequests(ctx, societyId)).get(requestId)
      if (!request) throw new BoappaError('Request is not pending in this association.')
      const user = id.safeParse(request.userId)
      if (!user.success) throw new BoappaError('No valid applicant ID on this request.')
      const [profile, { units, entrances }] = await Promise.all([
        ctx.call(get('/users/user/' + user.data)),
        addressBook(ctx, societyId),
      ])
      const applicant = row(profile)
      if (applicant._id !== user.data)
        throw new BoappaError('Applicant does not match the request.')
      const unit = units.get(request.unitId)
      const entrance = unit && entrances.get(unit.entranceId)
      const assignments = rows(unit?.residentsList ?? [])
      const warnings: string[] = []
      if (!unit) warnings.push('Requested apartment is missing from this BRF.')
      if (!entrance) warnings.push('No matching entrance.')
      if (unit?.isUnassigned) warnings.push('Requested apartment is unassigned.')
      if (assignments.some((r) => r.userId === user.data))
        warnings.push('Applicant already has an assignment here.')
      if (!unitRole.safeParse(request.role).success) warnings.push('Choose a valid unit role.')
      return {
        societyId,
        request: pick(request, '_id', 'userId', 'unitId', 'role', 'message', 'createdAt'),
        applicant: pick(applicant, '_id', 'name', 'surname', 'fullName', 'email'),
        unit: unit ? pick(unit, '_id', 'title', 'titleLegal', 'entranceId', 'isUnassigned') : null,
        entrance: entrance ? pick(entrance, '_id', 'addressStreet', 'addressCity') : null,
        existingAssignments: assignments.map((r) => pick(r, 'userId', 'role')),
        warnings,
      }
    },
  ),
  read('requests.mine', 'Your requests to join associations.', {}, (_, me) =>
    get(`/requests/get-per-user/${me}`),
  ),
  read('requests.get', 'Look up a specific membership request.', { requestId: id }, (a) =>
    get(`/requests/request/${a.requestId}`),
  ),
  write(
    'requests.create',
    'Request to join an association with a unit and a role.',
    { ...society, unitId: id, entranceId: id, role: unitRole },
    (a, me) => post('/requests/request', { ...a, userId: me }),
  ),
  workflow(
    'requests.approve',
    'Accept a pending request with the verified apartment, entrance and role.',
    { ...society, ...approval.shape },
    ({ societyId, ...request }) => accept(societyId, [request]),
  ),
  workflow(
    'requests.approve-many',
    'Approve an explicit list of checked requests in one BRF.',
    { ...society, requests: z.array(approval).min(1) },
    (a) => accept(a.societyId, a.requests),
  ),
  workflow(
    'requests.deny',
    'Deny and remove a pending membership request.',
    { ...society, requestId: id },
    ({ societyId, requestId }) => {
      const change = del('/requests/request/' + requestId)
      return {
        preview: { societyId, ...change },
        commit: async (ctx) => {
          if (!(await pendingRequests(ctx, societyId)).has(requestId))
            throw new BoappaError('Request is not pending in this association.')
          return ctx.call(change)
        },
      }
    },
  ),
  report('invites', 'Show pending pre-approved email invitations.', society, async (a, ctx) =>
    rows(row(await ctx.call(get(`/societies/society/${a.societyId}`))).preApprovedList ?? []),
  ),
  write(
    'invites.create',
    'Invite a member by email. Prefer a verified apartment ID for unitIdOrTitle. Optional BRF admin and board roles.',
    { ...society, ...invite.shape, sendNotifications: z.boolean().default(true) },
    (a) => invitePlan(a.societyId, [a], a.sendNotifications),
  ),
  write(
    'invites.batch',
    'Invite or pre-approve a list of members and roles.',
    { ...society, invites: z.array(invite).min(1), sendNotifications: z.boolean().default(true) },
    (a) => invitePlan(a.societyId, a.invites, a.sendNotifications),
  ),
  write(
    'invites.remind',
    'Resend invitations to selected pre-approved addresses.',
    { ...society, emails: z.array(z.email()).min(1) },
    (a) =>
      post(`/societies/invite-pre-approved/${a.societyId}`, {
        isInviteAll: false,
        isInviteHousehold: false,
        preApprovedUserEmails: a.emails,
      }),
  ),
  write(
    'invites.remind-all',
    'Send reminders to ALL pre-approved members in this association.',
    society,
    (a) =>
      post(`/societies/invite-pre-approved/${a.societyId}`, {
        isInviteAll: true,
        isInviteHousehold: false,
        preApprovedUserEmails: [],
      }),
  ),
  write(
    'invites.cancel',
    'Remove a pre-approved invitation.',
    { ...society, unitId: id.optional(), email: z.email() },
    (a) =>
      post(`/societies/remove-pre-approved-users/${a.societyId}`, {
        userEmail: a.email,
        unitId: a.unitId,
      }),
  ),
  write(
    'admins.add',
    'Grant BRF administrator rights to the listed users.',
    { ...society, userIds: ids },
    (a) =>
      post(
        `/societies/update-admin-users/${a.societyId}`,
        a.userIds.map((userId) => ({ userId })),
      ),
  ),
  write('admins.remove', 'Revoke BRF administrator rights.', person, (a) =>
    post(`/societies/remove-admin-users/${a.societyId}`, [{ userId: a.userId }]),
  ),
  write('members.block', 'Block users from a BRF.', { ...society, userIds: ids }, (a) =>
    post(
      `/societies/create-block-list-users/${a.societyId}`,
      a.userIds.map((userId) => ({ userId })),
    ),
  ),
  write('members.unblock', 'Unblock a user.', person, (a) =>
    post(`/societies/delete-block-list-user/${a.societyId}`, { userId: a.userId }),
  ),
  write('members.remove', 'Remove a member and all their roles from a BRF.', person, (a) =>
    del('/societies/users-roles', [
      {
        ...a,
        removeFromSociety: true,
        unitRole: true,
        boardRole: true,
        adminRole: true,
        nominatingCommitteeRole: true,
      },
    ]),
  ),
  write(
    'roles.add',
    'Add user roles or apartment assignments. Each entry takes societyId, userId and the role fields such as unitRole, entranceId, unitIdOrTitle or boardRole.',
    { assignments: z.array(fields).min(1), sendNotifications: z.boolean().default(false) },
    (a) =>
      post('/societies/users-roles', a.assignments, { sendNotifications: a.sendNotifications }),
  ),
  write(
    'roles.remove',
    'Remove role assignments. Use explicit societyId, userId and role flags or a unit assignment per entry.',
    { assignments: z.array(fields).min(1) },
    (a) => del('/societies/users-roles', a.assignments),
  ),
  write('board.remove', 'Remove a board or nominating committee role.', person, (a) =>
    del('/societies/users-roles', [{ ...a, boardRole: true, nominatingCommitteeRole: true }]),
  ),
  workflow(
    'board.assign',
    'Replace the existing board or nominating role and notify the member. This is a two-step change.',
    { ...person, role: boardRole },
    ({ role, ...who }) => {
      const remove = del('/societies/users-roles', [
        { ...who, boardRole: true, nominatingCommitteeRole: true },
      ])
      const add = post('/societies/users-roles', [{ ...who, ...roleFields(role) }], {
        sendNotifications: true,
      })
      return {
        preview: [remove, add],
        commit: async (ctx) => {
          await ctx.call(remove)
          try {
            return await ctx.call(add)
          } catch {
            throw new BoappaError(
              'Old board role removed. Could not confirm the new role. Check the board list before retrying.',
            )
          }
        },
      }
    },
  ),
]
