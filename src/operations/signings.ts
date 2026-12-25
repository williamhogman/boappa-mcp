import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import { dataUrl, download, file } from '../files.js'
import { cursor, date, id, nonempty, read, report, row, society, write } from '../operation.js'

const signing = { signingId: id }
const signers = z
  .array(z.strictObject({ userId: id, role: z.enum(['member', 'board', 'admin']) }))
  .min(1)

export const signingsOperations = [
  read(
    'signings',
    'List document signatures. In board view choose ongoing, waiting, signed or mine. Resident view supports mine or myDone.',
    {
      ...society,
      view: z.enum(['board', 'resident']).default('board'),
      group: z.enum(['ongoing', 'waiting', 'signed', 'mine', 'myDone']).optional(),
      q: nonempty.optional(),
      cursor,
      limit: z.int().positive().max(100).default(10),
    },
    (a) => {
      const group = a.group ?? (a.view === 'board' ? 'ongoing' : 'mine')
      if (a.view === 'board' ? group === 'myDone' : !['mine', 'myDone'].includes(group))
        throw new BoappaError('Invalid signing group for this view.')
      return get('/signings', { ...a, group })
    },
  ),
  read('signings.get', 'Read a signing request, signers and action permissions.', signing, (a) =>
    get(`/signings/${a.signingId}`),
  ),
  read('signings.candidates', 'List eligible signers with their roles.', society, (a) =>
    get('/signings/candidates', a),
  ),
  report(
    'signings.download',
    'Download a PDF for review or the completed signed copy. CLI requires --output PATH.',
    signing,
    async (a, ctx) => {
      const item = row(await ctx.call(get('/signings/' + a.signingId)))
      return download(row(item.document).url, a.signingId + '.pdf', ctx.signal)
    },
  ),
  write(
    'signings.request-code',
    'Email a personal signing code to the signed-in user. Complete the signature in Boappa or with boappa sign in a private terminal.',
    signing,
    (a) => post('/signings/' + a.signingId + '/confirmation'),
  ),
  write(
    'signings.create',
    'Send a PDF for signature. Use signings.candidates to check signer identities and roles.',
    {
      ...society,
      title: nonempty,
      deadline: date.optional(),
      message: z.string().optional(),
      signers,
      file,
    },
    ({ file, ...body }) => {
      if (!file.filename.toLowerCase().endsWith('.pdf'))
        throw new BoappaError('Choose a PDF document for signing.')
      return post('/signings', { ...body, filename: file.filename, data: dataUrl(file) })
    },
  ),
  write('signings.remind', 'Send reminders to outstanding signers.', signing, (a) =>
    post(`/signings/${a.signingId}/remind`),
  ),
  write('signings.add', 'Add signers to a request.', { ...signing, signers }, (a) =>
    post(`/signings/${a.signingId}/signers`, { signers: a.signers }),
  ),
  write('signings.remove', 'Remove a signer.', { ...signing, userId: id }, (a) =>
    del(`/signings/${a.signingId}/signers/${a.userId}`),
  ),
  write(
    'signings.rename',
    'Change the title before signing begins.',
    { ...signing, title: nonempty },
    (a) => patch(`/signings/${a.signingId}`, { title: a.title }),
  ),
  write('signings.end', 'Cancel a signing in progress or delete a completed one.', signing, (a) =>
    del(`/signings/${a.signingId}`),
  ),
]
