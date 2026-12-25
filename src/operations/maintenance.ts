import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import {
  fields,
  id,
  ids,
  instant,
  nonempty,
  read,
  report,
  row,
  rows,
  society,
  write,
} from '../operation.js'

const year = z.int().min(1000).max(9999)
const kronor = z.int().nonnegative().describe('Whole Swedish kronor')
const plan = (societyId: string) => `/societies/${societyId}/maintenance-plan`
const measure = { ...society, measureId: id }
const occurrence = { ...measure, year }
const followUp = {
  ...occurrence,
  supplier: nonempty.optional(),
  comment: nonempty.optional(),
  documentIds: z.array(id).default([]),
}
const newMeasure = z.strictObject({
  buildingPartId: id,
  name: nonempty,
  costPerOccurrence: kronor,
  plannedYear: year,
  intervalYears: z.int().min(1).max(100).nullable().default(null),
  lastDoneYear: year.nullable().default(null),
  quantity: z.number().nullable().default(null),
  unit: nonempty.nullable().default(null),
  comment: nonempty.nullable().default(null),
})
const atMeasure = (a: { societyId: string; measureId: string }) =>
  `${plan(a.societyId)}/measures/${a.measureId}`
const docs = (societyId: string, occurrenceId?: string) =>
  plan(societyId) + (occurrenceId ? '/occurrences/' + occurrenceId : '') + '/documents'

export const maintenanceOperations = [
  read(
    'maintenance',
    'Read the BRF maintenance plan (underhållsplan), building parts, measures, occurrences and supporting documents.',
    society,
    (a) => get(plan(a.societyId)),
  ),
  report(
    'maintenance.year',
    'Show maintenance occurrences and total recorded planned and actual costs for one year.',
    { ...society, year },
    async (a, ctx) => {
      const data = row(await ctx.call(get(plan(a.societyId))))
      if (data.plan == null) throw new BoappaError('This association has no maintenance plan.')
      const p = row(data.plan)
      const measures = new Map(rows(p.measures).map((m) => [m.id, m]))
      const items = rows(p.occurrences).filter((item) => item.year === a.year)
      const total = (key: string) =>
        items.reduce((sum, item) => sum + (typeof item[key] === 'number' ? item[key] : 0), 0)
      return {
        year: a.year,
        currency: 'SEK',
        plannedCost: total('plannedCost'),
        actualCost: total('actualCost'),
        items: items.map((item) => ({ ...item, name: measures.get(item.measureId)?.name })),
      }
    },
  ),
  write(
    'maintenance.start',
    'Initialize a maintenance plan with standard building parts.',
    society,
    (a) => post(plan(a.societyId)),
  ),
  write(
    'maintenance.import',
    'Import a reviewed maintenance plan with Boappa import fields.',
    { ...society, fields },
    (a) => post(plan(a.societyId) + '/import', a.fields),
  ),
  write(
    'maintenance.add',
    'Add one or more measures (åtgärder). A null interval means a single occurrence.',
    { ...society, measures: z.array(newMeasure).min(1) },
    (a) => post(plan(a.societyId) + '/measures', { measures: a.measures }),
  ),
  write(
    'maintenance.update',
    'Edit measure fields including name, plannedYear, buildingPartId, intervalYears or costPerOccurrence.',
    { ...measure, fields },
    (a) => patch(atMeasure(a), a.fields),
  ),
  write('maintenance.remove', 'Delete selected measures.', { ...society, measureIds: ids }, (a) =>
    del(plan(a.societyId) + '/measures', { measureIds: a.measureIds }),
  ),
  write('maintenance.restore', 'Restore a removed measure.', measure, (a) =>
    post(atMeasure(a) + '/restore'),
  ),
  write(
    'maintenance.order',
    'Record that work has been ordered for a year. Does not contact a supplier.',
    followUp,
    (a) =>
      post(atMeasure(a) + '/mark-ordered', {
        year: a.year,
        supplier: a.supplier ?? null,
        comment: a.comment ?? null,
        documentIds: a.documentIds,
      }),
  ),
  write(
    'maintenance.complete',
    'Mark work done with actual cost and completion date.',
    { ...followUp, actualCost: kronor, doneDate: instant },
    (a) =>
      post(atMeasure(a) + '/mark-done', {
        year: a.year,
        supplier: a.supplier ?? null,
        comment: a.comment ?? null,
        documentIds: a.documentIds,
        actualCost: a.actualCost,
        doneDate: Date.parse(a.doneDate),
      }),
  ),
  write(
    'maintenance.postpone',
    'Postpone a measure occurrence to a later year.',
    { ...occurrence, toYear: year },
    (a) => {
      if (a.toYear <= a.year) throw new BoappaError('Choose a later year.')
      return post(atMeasure(a) + '/postpone', { year: a.year, toYear: a.toYear })
    },
  ),
  write('maintenance.skip', 'Skip one occurrence.', occurrence, (a) =>
    post(atMeasure(a) + '/skip', { year: a.year }),
  ),
  write(
    'maintenance.part-add',
    'Add a building part (byggnadsdel).',
    { ...society, name: nonempty },
    (a) => post(plan(a.societyId) + '/building-parts', { name: a.name }),
  ),
  write(
    'maintenance.part-rename',
    'Rename a building part.',
    { ...society, buildingPartId: id, name: nonempty },
    (a) => patch(plan(a.societyId) + '/building-parts/' + a.buildingPartId, { name: a.name }),
  ),
  write(
    'maintenance.part-remove',
    'Delete a building part.',
    { ...society, buildingPartId: id },
    (a) => del(plan(a.societyId) + '/building-parts/' + a.buildingPartId),
  ),
  write(
    'maintenance.attach',
    'Attach documents to the plan or a specific occurrence.',
    { ...society, occurrenceId: id.optional(), documentIds: ids },
    (a) => post(docs(a.societyId, a.occurrenceId), { documentIds: a.documentIds }),
  ),
  write(
    'maintenance.detach',
    'Delete a supporting document from the plan or a specific occurrence.',
    { ...society, occurrenceId: id.optional(), documentId: id },
    (a) => del(docs(a.societyId, a.occurrenceId) + '/' + a.documentId),
  ),
]
