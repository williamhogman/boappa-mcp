import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const userId = 'X-1'
export const token = 'offline-only.fake.token'
export const startDate = Date.parse('2090-06-05T08:00:00.000Z')
export const endDate = startDate + 3_600_000 - 1
export const facility = {
  _id: userId,
  societyId: userId,
  name: 'Tvättstugan',
  booking: true,
  rules: 'one-active',
  bookingGranularity: '1hr',
  weeklySchedule: Array.from({ length: 7 }, () => ({
    allowed: true,
    startTime: '2018-04-02T08:00:00Z',
    endTime: '2018-04-02T11:00:00Z',
  })),
}
export const pdf = { filename: 'möte.pdf', base64: Buffer.from('%PDF-test').toString('base64') }
const fileUrl = 'https://production-media.boappa.com/test.pdf'
const putUrl = 'https://example.s3.eu-north-1.amazonaws.com/upload?sig=fake'
const doc = {
  _id: userId,
  section: 'board',
  filename: pdf.filename,
  type: 'pdf',
  url: fileUrl,
  parentId: 'root',
}
const society = {
  _id: userId,
  name: 'Brf Exempel',
  adminsList: [{ userId, role: '' }],
  boardMembersList: [{ userId, role: 'secretary' }],
  boardDocumentsRootFolderId: 'root',
  preApprovedList: [{ userEmail: 'private@example.test' }],
}

export function ok(data) {
  return Response.json({ ok: true, code: 200, data, err: null, computed: {}, totalPages: 0 })
}

export function offline(records = []) {
  return async (url, options) => {
    const { method = 'GET', headers = {}, body } = options
    assert.equal(options.redirect, 'error')
    const payload = typeof body === 'string' ? JSON.parse(body) : body
    const entry = {
      url: url.href,
      path: url.pathname,
      method,
      query: Object.fromEntries(url.searchParams),
      payload,
      headers,
    }
    records.push(entry)
    if (url.href === fileUrl || url.href === putUrl || url.pathname === '/export') {
      assert.equal(headers.Authorization, undefined)
      if (url.href === putUrl) {
        assert.equal(method, 'PUT')
        assert.equal(body.toString('base64'), pdf.base64)
        return new Response(null, { status: 204 })
      }
      return new Response(Buffer.from(pdf.base64, 'base64'), {
        headers: { 'Content-Type': 'application/pdf' },
      })
    }
    assert.equal(url.origin, 'https://wapi.boappa.se')
    if (url.pathname === '/users/login') {
      assert.equal(method, 'POST')
      assert.equal(headers.Authorization, undefined)
      if (payload.email !== 'board@example.test' || payload.password !== 'fake-secret')
        return new Response('fake-secret', { status: 401 })
      return ok({ user: { _id: userId }, token })
    }
    if (url.pathname === '/features' && !headers.Authorization) return ok({ enabled: ['ticket'] })
    if (headers.Authorization !== 'Bearer ' + token)
      return new Response('Token was bad', { status: 401 })
    if (method === 'GET') assert.equal(body, undefined)
    switch (url.pathname) {
      case '/users/user/X-1':
        return ok({
          _id: userId,
          name: 'Anna',
          surname: 'Exempel',
          email: 'board@example.test',
          token,
        })
      case '/societies/get-user-societies/X-1':
        return ok([society])
      case '/societies/society/X-1':
        return ok(society)
      case '/societies/society/X-1/users':
        return ok([
          { _id: userId, fullName: 'Anna Exempel' },
          { _id: 'u2', fullName: 'Östen Åker' },
        ])
      case '/units/get-per-society/X-1':
      case '/units/get-user-units/X-1':
        return ok([
          {
            _id: userId,
            titleLegal: '1204',
            title: '4',
            entranceId: 'e1',
            societyId: userId,
            residentsList: [
              { userId, role: 'member' },
              { userId: 'u2', role: 'resident' },
            ],
          },
        ])
      case '/requests/get-per-societies':
        return ok([
          {
            _id: 'r1',
            societyId: userId,
            unitId: userId,
            userId: 'u3',
            role: 'member',
            message: 'Hej!',
          },
        ])
      case '/users/user/u3':
        return ok({ _id: 'u3', fullName: 'Kim Exempel', email: 'kim@example.test', token })
      case '/society-entrances/get-per-societies':
        return ok([{ _id: 'e1', societyId: userId, addressStreet: 'Exempelgatan 1' }])
      case '/contracts/get-per-societies':
        return ok([
          {
            _id: 'a',
            title: 'Hiss',
            status: 'active',
            endDate: '2030-07-12',
            notificationDate: '2030-06-05',
          },
          { _id: 'b', title: 'Sophämtning', status: 'terminated', endDate: '2030-06-10' },
        ])
      case '/X-1/ticket/board':
        return ok({
          currentPage: 0,
          pages: 1,
          items: [
            {
              id: 't1',
              title: 'Kranen läcker',
              status: 'open',
              customer: { email: 'private@example.test' },
            },
          ],
        })
      case '/boardroom-events/get-per-societies':
      case '/events/get-per-society/X-1':
        return ok([
          { _id: 'next', title: 'Styrelsemöte', startDate, endDate },
          { _id: 'past', title: 'Stämma', startDate: 100, endDate: 200 },
        ])
      case '/boardroom-events/event/X-1':
      case '/events/event/X-1':
        return ok({ _id: userId, title: 'Styrelsemöte', startDate, endDate })
      case '/signings':
        return ok({ items: [], total: 0, nextCursor: null })
      case '/signings/X-1/sign':
        assert.deepEqual(payload, { platform: 'web', code: '123456' })
        return ok({ id: userId, status: 'signed' })
      case '/signings/X-1':
        return ok({
          id: userId,
          title: 'Protokoll',
          document: { url: fileUrl },
          actions: { sign: true },
        })
      case '/documents/get-per-societies/X-1/root':
      case '/documents/get-per-societies/X-1/X-1':
        return ok([
          { _id: 'root', filename: '/', section: 'board', type: 'folder' },
          doc,
          { ...doc, _id: 'member-doc', section: 'society' },
        ])
      case '/societies/X-1/documents/upload-urls':
        return ok({
          files: [{ url: putUrl, token: 'upload-token', contentType: 'application/pdf' }],
        })
      case '/societies/X-1/documents/uploads':
        return ok({ documents: [doc] })
      case '/binder/documents/X-1/X-1':
        return ok([{ id: 'binder-doc', url: putUrl, mimeType: 'application/pdf' }])
      case '/users/ephemeral-endpoint':
        return ok({ endpoint: 'https://wapi.boappa.se/export?secret=private' })
      case '/societies/X-1/unit-import/preview':
        return ok({
          key: 'titleLegal',
          rows: [
            {
              rowNumber: 2,
              status: 'matched',
              unit: { unitId: 'u1', titleLegal: '1204' },
              entranceId: 'e1',
              normalized: { titleLegal: '1204' },
            },
            { rowNumber: 3, status: 'new', entranceId: 'e1', normalized: { titleLegal: '1205' } },
            {
              rowNumber: 4,
              status: 'matched-move',
              unit: { unitId: 'u2' },
              normalized: { titleLegal: '1206' },
            },
            { rowNumber: 5, status: 'error', normalized: {} },
          ],
          unmatchedUnits: [{ unitId: 'u3', titleLegal: '1207', residentsCount: 1 }],
        })
      case '/societies/X-1/unit-import/apply':
        return ok({ status: 'applied' })
      case '/facilities/facility/X-1':
        return ok(facility)
      case '/bookings/get-per-facility/X-1':
        return ok([])
      case '/societies/X-1/maintenance-plan':
        return ok({
          plan: {
            measures: [{ id: 'm1', name: 'Tak' }],
            occurrences: [
              { year: 2031, plannedCost: 120_000, measureId: 'm1' },
              { year: 2030, actualCost: 5000, measureId: 'm1' },
            ],
          },
        })
      case '/assistant/societies/X-1/answer':
        return new Response(
          'data: {"type":"conversation","conversationId":"c"}\n\ndata: {"type":"text","text":"Tack!"}\n\ndata: {"type":"done"}\n\n',
        )
      case '/posts/feed':
        return ok({
          items: [
            { id: 'p1', message: 'Stämma' },
            { id: 'p2', message: 'Extra möte' },
          ],
          nextCursor: 'next',
        })
      default:
        return ok({ method, path: url.pathname, query: entry.query, body: payload })
    }
  }
}

export function installFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'boappa-test-'))
  process.env.XDG_CONFIG_HOME = home
  t.after(() => rmSync(home, { recursive: true, force: true }))
  delete process.env.BOAPPA_SOCIETY_ID
  process.env.BOAPPA_TOKEN = token
  process.env.BOAPPA_USER_ID = userId
  delete process.env.BOAPPA_READ_ONLY
  const records = []
  t.mock.method(globalThis, 'fetch', offline(records))
  return records
}
