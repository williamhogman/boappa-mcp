import { z } from 'zod'
import { BoappaError, get, post } from '../api.js'
import { id, ids, nonempty, page, read, society, write } from '../operation.js'

const view = z.enum(['board', 'resident']).default('board')
const status = z.enum(['open', 'closed'])
const filters = {
  status: z.enum(['open', 'closed', 'all']).default('open'),
  assignedIds: ids.optional(),
  customerIds: ids.optional(),
  fromDate: nonempty.optional(),
  toDate: nonempty.optional(),
}
const ticket = { ...society, view, ticketId: id }
const category = {
  variant: z.enum(['report', 'question']),
  space: z.enum(['apartment', 'building', 'surroundings', 'common-areas', 'other']).optional(),
}
const attachments = { documentIds: z.array(id).default([]), mediaIds: z.array(id).default([]) }

function ticketPath(a: { societyId: string; view: string; ticketId?: string }) {
  return `/${a.societyId}/ticket${a.view === 'board' ? '/board' : ''}${a.ticketId ? '/' + a.ticketId : ''}`
}
function categoryBody(a: { variant: string; space?: string }) {
  if (a.variant === 'report' && !a.space)
    throw new BoappaError('Choose a space for a fault report.')
  if (a.variant === 'question' && a.space) throw new BoappaError('Only fault reports use space.')
  return { variant: a.variant, space: a.space }
}

export const ticketsOperations = [
  read(
    'tickets',
    'List BRF tickets (ärenden or felanmälningar). Defaults to open tickets in the board inbox. Page starts at 0.',
    { ...society, view, ...filters, page },
    ({ societyId, view, status, ...query }) =>
      get(ticketPath({ societyId, view }), {
        ...query,
        status: status === 'all' ? 'open,closed' : status,
      }),
  ),
  read(
    'tickets.unread',
    'Count unread ticket conversations.',
    { ...society, ...filters },
    ({ societyId, status, ...query }) =>
      get(`/${societyId}/ticket/unread`, {
        ...query,
        status: status === 'all' ? 'open,closed' : status,
      }),
  ),
  read('tickets.get', 'Get one ticket by ID, including current assignee and status.', ticket, (a) =>
    get(ticketPath(a)),
  ),
  ...['messages', 'media', 'documents'].map((kind) =>
    read(
      `tickets.${kind}`,
      `Read ticket ${kind} without marking the ticket read. Defaults to board view.`,
      { ...ticket, page },
      (a) => get(`${ticketPath(a)}/${kind}`, { page: a.page }),
    ),
  ),
  write(
    'tickets.create',
    'Open a ticket. In board view supply the customerId of the member concerned. Reports require space.',
    {
      ...society,
      view,
      ...category,
      customerId: id.optional(),
      title: nonempty,
      message: nonempty,
      ...attachments,
    },
    (a) => {
      if ((a.view === 'board') !== !!a.customerId)
        throw new BoappaError('Specify customerId in board view only and always for that view.')
      return post(ticketPath(a), {
        ...categoryBody(a),
        title: a.title,
        message: a.message,
        customerId: a.customerId,
        mediaIds: a.mediaIds,
        documentIds: a.documentIds,
      })
    },
  ),
  write(
    'tickets.reply',
    'Send a reply to the member from the board inbox or to the board in resident view.',
    { ...ticket, message: nonempty.optional(), ...attachments },
    (a) => {
      if (!a.message && !a.documentIds.length && !a.mediaIds.length)
        throw new BoappaError('Supply a message or at least one attachment.')
      return post(`${ticketPath(a)}/messages`, {
        message: a.message,
        documents: a.documentIds.map((id) => ({ id })),
        media: a.mediaIds.map((id) => ({ id })),
      })
    },
  ),
  write(
    'tickets.assign',
    'Assign a board ticket to a user.',
    { ...society, ticketId: id, assignedUserId: id },
    (a) =>
      post(`/${a.societyId}/ticket/board/${a.ticketId}/assign`, {
        assignedUserId: a.assignedUserId,
      }),
  ),
  write(
    'tickets.status',
    'Close or reopen a board ticket.',
    { ...society, ticketId: id, status },
    (a) => post(`/${a.societyId}/ticket/board/${a.ticketId}/status`, { status: a.status }),
  ),
  write(
    'tickets.classify',
    'Change a ticket between question and fault report.',
    { ...society, ticketId: id, ...category },
    (a) => post(`/${a.societyId}/ticket/board/${a.ticketId}/variant`, categoryBody(a)),
  ),
  write('tickets.read', 'Mark a ticket conversation read.', { ...society, ticketId: id }, (a) =>
    post(`/${a.societyId}/ticket/${a.ticketId}/set-chat-read`),
  ),
]
