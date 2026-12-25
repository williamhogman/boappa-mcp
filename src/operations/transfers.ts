import { z } from 'zod'
import { BoappaError, origin, post } from '../api.js'
import { download, file, form } from '../files.js'
import {
  date,
  id,
  pick,
  read,
  report,
  row,
  rows,
  society,
  workflow,
  type Context,
} from '../operation.js'

async function exportFile(
  ctx: Context,
  path: string,
  filename: string,
  params: Record<string, string> = {},
) {
  const result = row(
    await ctx.call(
      post('/users/ephemeral-endpoint', { endpoint: origin + path, maxTimeMS: 1_800_000 }),
    ),
  )
  // Do not surface the short-lived credential to the language model.
  return download(result.endpoint, filename, ctx.signal, params)
}

const key = z.enum(['titleLegal', 'title'])
const rowNumber = z.int().positive()
const stamp = z
  .looseObject({ unitId: id })
  .describe(
    'Original unit snapshot from imports.preview, including title, titleLegal, entranceId and entranceStreet.',
  )
const choice = z.strictObject({
  rowNumber,
  normalized: z
    .record(z.string(), z.unknown())
    .nullish()
    .describe('Normalized cells exactly as returned by the preview'),
  entranceId: id.nullish(),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('skip') }),
    z.strictObject({ type: z.literal('create') }),
    z.strictObject({ type: z.literal('update'), unit: stamp }),
  ]),
})
const unmatched = z.strictObject({
  unit: stamp,
  action: z.union([z.enum(['keep', 'delete']), z.strictObject({ linkToRow: rowNumber })]),
})
const apply = z.strictObject({
  ...society,
  key,
  rows: z.array(choice),
  unmatchedUnits: z.array(unmatched),
})

function validateChoices(input: z.infer<typeof apply>) {
  const decisions = new Map(input.rows.map((r) => [r.rowNumber, r.action.type]))
  if (!input.rows.length || decisions.size !== input.rows.length)
    throw new BoappaError('Provide the reviewed sheet rows, each with a unique rowNumber.')
  const unitIds = new Set<string>()
  const linked = new Set<number>()
  const check = (id: string) => {
    if (unitIds.has(id))
      throw new BoappaError('An apartment occurs in more than one import decision.')
    unitIds.add(id)
  }
  for (const r of input.rows) {
    if (r.action.type !== 'skip' && !r.normalized)
      throw new BoappaError('Supply normalized cells for every imported row.')
    if (r.action.type === 'update') check(r.action.unit.unitId)
  }
  for (const { unit, action } of input.unmatchedUnits) {
    check(unit.unitId)
    if (typeof action === 'object') {
      if (linked.has(action.linkToRow) || decisions.get(action.linkToRow) !== 'create')
        throw new BoappaError('Link each missing apartment to a different create row.')
      linked.add(action.linkToRow)
    }
  }
}

function draft(societyId: string, plan: unknown) {
  const preview = row(plan)
  // Keep unmatched units and skip errors, alternative-key matches and moves.
  // Only an explicit edit to the draft can choose a deletion or a proposed move.
  const decisions = rows(preview.rows).map((r) => {
    const action =
      r.status === 'matched' && r.unit
        ? { type: 'update', unit: r.unit }
        : r.status === 'new' || r.status === 'entrance-only'
          ? { type: 'create' }
          : { type: 'skip' }
    return { ...pick(r, 'rowNumber', 'normalized', 'entranceId'), action }
  })
  const missing = rows(preview.unmatchedUnits).map((u) => ({
    unit: pick(u, 'unitId', 'title', 'titleLegal', 'entranceId', 'entranceStreet'),
    action: 'keep',
  }))
  const parsed = apply.safeParse({
    societyId,
    key: preview.key,
    rows: decisions,
    unmatchedUnits: missing,
  })
  if (!parsed.success)
    throw new BoappaError(
      'Unexpected import preview format. Inspect imports.preview without draft.',
    )
  validateChoices(parsed.data)
  return parsed.data
}

export const transfersOperations = [
  report(
    'exports.members',
    'Download the member register (Excel). Contains personal information. CLI uses --output PATH.',
    { ...society, onlyResidents: z.boolean().default(true) },
    (a, ctx) =>
      exportFile(
        ctx,
        `/societies/download/${a.societyId}?onlyResidents=${a.onlyResidents}`,
        'members.xlsx',
      ),
  ),
  report(
    'exports.units',
    'Download the apartment register (Excel). CLI uses --output PATH.',
    society,
    (a, ctx) => exportFile(ctx, `/societies/download-apartments/${a.societyId}?`, 'units.xlsx'),
  ),
  report(
    'exports.residents',
    'Download the resident statistics CSV. CLI uses --output PATH.',
    society,
    (a, ctx) =>
      exportFile(ctx, '/stats/get-societies-residents?', 'residents.csv', {
        format: 'csv',
        societyId: a.societyId,
      }),
  ),
  report(
    'exports.bookings',
    'Download a facility booking CSV by date range. CLI uses --output PATH.',
    { ...society, facilityId: id, fromDate: date.optional(), toDate: date.optional() },
    (a, ctx) => {
      if (a.fromDate && a.toDate && a.fromDate > a.toDate)
        throw new BoappaError('fromDate must precede toDate.')
      return exportFile(ctx, '/stats/get-societies-bookings?', 'bookings.csv', {
        format: 'csv',
        societyId: a.societyId,
        facilityId: a.facilityId,
        ...(a.fromDate && { fromDate: a.fromDate }),
        ...(a.toDate && { toDate: a.toDate }),
      })
    },
  ),
  ...['members', 'units'].map((type) =>
    workflow(
      `imports.${type}`,
      `Import the ${type} Excel file directly. Prefer imports.preview and imports.apply for apartments.`,
      { ...society, file },
      (a) => {
        const route = type === 'members' ? 'upload' : 'upload-apartments'
        return {
          preview: { societyId: a.societyId, filename: a.file.filename, register: type },
          commit: (ctx) => ctx.call(post(`/societies/${route}/${a.societyId}`, form(a.file))),
        }
      },
    ),
  ),
  read(
    'imports.sheet',
    'Send a spreadsheet to Boappa for header and row inspection without changing the register.',
    { ...society, file },
    (a) => post(`/societies/${a.societyId}/unit-import/sheet`, form(a.file)),
  ),
  report(
    'imports.preview',
    'Send an apartment spreadsheet to Boappa for matching. With draft=true return editable imports.apply arguments that skip errors and suggested moves and keep unmatched units.',
    { ...society, file, key: key.default('titleLegal'), draft: z.boolean().default(false) },
    async (a, ctx) => {
      const response = await ctx.call(
        post(`/societies/${a.societyId}/unit-import/preview`, form(a.file), { key: a.key }),
      )
      return a.draft ? draft(a.societyId, response) : response
    },
  ),
  workflow(
    'imports.apply',
    'Apply reviewed row choices from imports.preview. Check every create, update and deletion before confirming.',
    apply.shape,
    (input) => {
      validateChoices(input)
      const { societyId, ...body } = input
      const change = post(`/societies/${societyId}/unit-import/apply`, body)
      return {
        preview: change,
        commit: async (ctx) => {
          const result = row(await ctx.call(change))
          if (result.status === 'conflict')
            throw new BoappaError(
              'Register changed since preview. No import was applied. Run imports.preview again.',
            )
          if (result.status !== 'applied')
            throw new BoappaError('Unrecognized import result. Check the register before retrying.')
          return result
        },
      }
    },
  ),
]
