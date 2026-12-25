import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import {
  bySociety,
  date,
  fields,
  id,
  ids,
  nonempty,
  notification,
  read,
  society,
  workflow,
  write,
} from '../operation.js'

function records(name: string, resource: string, label: string, listPath: string) {
  return [
    read(name, `List ${label} for this BRF.`, society, (a) => bySociety(listPath, a.societyId)),
    read(name + '.get', `Look up an entry in ${label}.`, { id }, (a) => get(`${resource}/${a.id}`)),
    write(
      name + '.update',
      `Change a record in ${label}. Use the matching get operation for current fields.`,
      { id, fields },
      (a) => patch(`${resource}/${a.id}`, a.fields),
    ),
    write(name + '.delete', `Delete a record in ${label}.`, { id }, (a) =>
      del(`${resource}/${a.id}`),
    ),
  ]
}

const directory = z.enum(['board', 'society'])
const contactPath = (directory: string) =>
  directory === 'board' ? '/boardroom-contacts' : '/society-contacts'
const guide = { ...society, guideId: z.enum(['gettingStarted', 'getToKnow']) }
const guidePath = (a: { societyId: string; guideId: string }) =>
  `/society-guides/${a.guideId}/${a.societyId}`

export const contentOperations = [
  ...records(
    'contracts',
    '/contracts/contract',
    'board contracts (avtal)',
    '/contracts/get-per-societies',
  ),
  write(
    'contracts.create',
    'Register an agreement, supplier, files and optional reminder. Use calendar dates.',
    {
      ...society,
      title: nonempty,
      company: z.string().optional(),
      description: z.string().optional(),
      documentIds: z.array(id).default([]),
      running: z.boolean().optional(),
      startDate: date.optional(),
      endDate: date.optional(),
      notificationDate: date.optional(),
      contactName: z.string().optional(),
      contactEmail: z.email().optional(),
      contactPhone: z.string().optional(),
      contactWebsite: z.string().optional(),
      status: z.enum(['active', 'terminated']).default('active'),
    },
    (a) => {
      if (a.startDate && a.endDate && a.endDate < a.startDate)
        throw new BoappaError('Check the contract date range.')
      const iso = (d?: string) => d && new Date(d).toISOString()
      return post('/contracts/contract', {
        ...a,
        startDate: iso(a.startDate),
        endDate: iso(a.endDate),
        notificationDate: iso(a.notificationDate),
      })
    },
  ),
  read(
    'contacts',
    'List board contacts or contacts visible to the association.',
    { ...society, directory: directory.default('board') },
    (a) => get(`${contactPath(a.directory)}/get-per-society/${a.societyId}`),
  ),
  read('contacts.get', 'Read a contact from the chosen directory.', { directory, id }, (a) =>
    get(`${contactPath(a.directory)}/contact/${a.id}`),
  ),
  write(
    'contacts.create',
    'Add a board or society contact.',
    {
      ...society,
      directory,
      name: nonempty,
      title: nonempty,
      description: z.string().optional(),
      email: z.string().default(''),
      website: z.string().default(''),
      phone: z.string().optional(),
      phoneCountry: z.string().optional(),
      mediaId: id.optional(),
      notificationSettings: notification,
    },
    ({ directory, ...body }) => post(contactPath(directory) + '/contact', body),
  ),
  write(
    'contacts.update',
    'Edit a contact in the selected directory.',
    { directory, id, fields },
    (a) => patch(`${contactPath(a.directory)}/contact/${a.id}`, a.fields),
  ),
  write(
    'contacts.delete',
    'Remove a contact from the selected directory.',
    { directory, id },
    (a) => del(`${contactPath(a.directory)}/contact/${a.id}`),
  ),
  ...records('groups', '/groups/group', 'register groups', '/groups/get-per-societies/'),
  write(
    'groups.create',
    'Create a post audience from user IDs or apartment IDs.',
    { ...society, name: nonempty, type: z.enum(['user', 'unit']), ids },
    (a) =>
      post('/groups/group', {
        name: a.name,
        societyId: a.societyId,
        type: a.type,
        membersList: a.type === 'user' ? a.ids.map((userId) => ({ userId })) : [],
        unitsList: a.type === 'unit' ? a.ids.map((unitId) => ({ unitId })) : [],
      }),
  ),
  ...records(
    'rules',
    '/house-rules/rule',
    'house rules (ordningsregler)',
    '/house-rules/get-per-societies',
  ),
  write(
    'rules.create',
    'Publish a house rule.',
    { ...society, section: nonempty, rule: nonempty, notificationSettings: notification },
    ({ societyId, ...body }) => post('/house-rules/rule', { ...body, society: societyId }),
  ),
  ...records('faqs', '/faqs/faq', 'questions and answers', '/faqs/get-per-societies/'),
  write(
    'faqs.create',
    'Create a FAQ section or a question with its answer.',
    { ...society, section: nonempty, question: nonempty.optional(), answer: nonempty.optional() },
    (a) => {
      if (!!a.question !== !!a.answer)
        throw new BoappaError(
          'Include both a question and an answer, or neither to create a section.',
        )
      return post('/faqs/faq', a)
    },
  ),
  workflow(
    'faqs.rename-section',
    'Rename a section and all its questions. Supply the section record ID and all question IDs.',
    { ids, section: nonempty },
    (a) => {
      const plans = [...new Set(a.ids)].map((id) =>
        patch('/faqs/faq/' + id, { section: a.section }),
      )
      return {
        preview: plans,
        commit: async (ctx) => {
          let updated = 0
          for (const change of plans) {
            try {
              await ctx.call(change)
              updated++
            } catch {
              throw new BoappaError(
                `Confirmed ${updated} changes. Check the FAQ list before retrying.`,
              )
            }
          }
          return { updated }
        },
      }
    },
  ),
  ...records(
    'widgets',
    '/society-widgets/widget',
    'custom BRF information widgets',
    '/society-widgets/get-per-societies',
  ),
  write(
    'widgets.create',
    'Publish a text or link widget.',
    {
      ...society,
      title: nonempty,
      type: z.enum(['text-widget', 'link-widget']),
      link: z.httpUrl().optional(),
      content: nonempty.optional(),
    },
    (a) => {
      if (a.type === 'text-widget' ? !a.content : !a.link)
        throw new BoappaError('Provide content for text widgets or link for link widgets.')
      return post('/society-widgets/widget', a)
    },
  ),
  ...records(
    'offers',
    '/local-offers/local-offer',
    'local offers',
    '/local-offers/get-per-societies',
  ),
  write(
    'offers.create',
    'Publish a local offer for members.',
    {
      ...society,
      discountHeader: nonempty,
      companyName: nonempty,
      bodyText: nonempty,
      email: z.email().optional(),
      phoneNumber: nonempty.optional(),
      website: nonempty.optional(),
      coverPhotoId: id.optional(),
      notificationSetting: notification,
    },
    (a) => post('/local-offers/local-offer', a),
  ),
  ...records(
    'marketplace',
    '/resources/resource',
    'marketplace listings',
    '/resources/get-per-societies',
  ),
  write(
    'marketplace.create',
    'Create a marketplace listing.',
    {
      ...society,
      unit: nonempty,
      title: nonempty,
      description: nonempty,
      cost: nonempty,
      mediaId: id,
      type: z.enum(['giveaway', 'lend', 'sell', 'rent-out']),
      isFree: z.boolean(),
      notificationSettings: notification,
    },
    (a, me) => post('/resources/resource', { ...a, userId: me }),
  ),
  write(
    'reports.create',
    'Send a legacy fault report to the BRF. For the ticket inbox use tickets.create.',
    {
      ...society,
      message: nonempty,
      space: z.enum(['apartment', 'building', 'surroundings', 'common-areas', 'other']),
      mediaIds: z.array(id).default([]),
    },
    (a, me) => post('/service-report/report', { ...a, userId: me }),
  ),
  read('guides.get', 'Read Boappa onboarding progress.', guide, (a) => get(guidePath(a))),
  ...['start', 'complete'].map((stage) =>
    write(
      'guides.' + stage,
      `Update onboarding stage (${stage}).`,
      { ...guide, completed: z.boolean() },
      (a) => post(guidePath(a) + '/' + stage, { completed: a.completed }),
    ),
  ),
  write(
    'guides.step',
    'Update an onboarding checklist step.',
    { ...guide, id, completed: z.boolean() },
    (a) => post(guidePath(a) + '/step', { id: a.id, completed: a.completed }),
  ),
  write(
    'partners.folders',
    'Set up the partner folder structure in a selected library.',
    { ...society, partnerId: id, section: directory },
    ({ section, ...body }) => post('/partners/create-society-folders', body, { section }),
  ),
  write(
    'partners.activate',
    'Activate a BRF partner relationship.',
    { ...society, partnerId: id },
    (a) => post('/partners/activate-society', a),
  ),
  write(
    'partners.support',
    'Send a support question to the BRF partner.',
    { ...society, partnerId: id, message: nonempty, shareInformation: z.boolean() },
    ({ shareInformation, ...body }) => post('/partners/ask-support', body, { shareInformation }),
  ),
]
