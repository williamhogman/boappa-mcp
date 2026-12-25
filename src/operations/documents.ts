import { z } from 'zod'
import { BoappaError, del, get, patch, post } from '../api.js'
import {
  bySociety,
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
  workflow,
  write,
  type Context,
} from '../operation.js'
import { dataUrl, download, file, upload } from '../files.js'

const section = z
  .enum(['board', 'society'])
  .describe('board for board-only documents or society for the member library')
const library = { ...society, section: section.default('board') }
const target = {
  ...society,
  section,
  parentId: id.optional().describe('Destination folder ID. Omit for root.'),
}
const document = { ...society, documentId: id }
const query = { q: z.string().trim().min(2).max(200), folderId: id.optional() }
const folderPath = (societyId: string, folderId: string) =>
  `/documents/get-per-societies/${societyId}/${folderId}`
const binder = { ...society, unitId: id }
const documentId = { documentId: id }
const notification = z.enum(['none', 'feed', 'notification+feed']).default('none')

async function getDocument(a: { societyId: string; documentId: string }, ctx: Context) {
  const found = rows(await ctx.call(get(folderPath(a.societyId, a.documentId)))).find(
    (doc) => doc._id === a.documentId,
  )
  if (!found) throw new BoappaError('Document unavailable in this BRF.')
  return found
}

export const documentsOperations = [
  report(
    'documents',
    'Browse one folder in the board (default) or society library. Returns document IDs and filenames.',
    { ...library, folderId: id.optional(), limit, offset },
    async (a, ctx) => {
      let folderId = a.folderId
      if (!folderId) {
        const record = row(await ctx.call(get(`/societies/society/${a.societyId}`)))
        const root = id.safeParse(
          record[a.section === 'board' ? 'boardDocumentsRootFolderId' : 'documentsRootFolderId'],
        )
        if (root.success) folderId = root.data
      }
      const docs = rows(
        await ctx.call(
          folderId
            ? get(folderPath(a.societyId, folderId))
            : bySociety('/documents/get-per-societies', a.societyId),
        ),
      ).filter((doc) => doc.section === a.section)
      const folder = docs.find((doc) =>
        folderId ? doc._id === folderId : doc.filename === '/' && doc.type === 'folder',
      )
      if (!folderId && typeof folder?._id === 'string') folderId = folder._id
      if (!folderId) throw new BoappaError('No library root available for this section.')
      const children = docs
        .filter((doc) => doc.parentId === folderId)
        .map((doc) =>
          pick(
            doc,
            '_id',
            'name',
            'filename',
            'type',
            'description',
            'createdAt',
            'updatedAt',
            'size',
          ),
        )
      return {
        folderId,
        section: a.section,
        parentId: folder?.parentId,
        ...pageOf(children, a.offset, a.limit),
      }
    },
  ),
  read(
    'documents.search',
    'Search file and folder names under a folder or across the board or member library. Returns hits with paths.',
    { ...library, ...query },
    ({ societyId, ...q }) => get(`/societies/${societyId}/documents/name-search`, q),
  ),
  report(
    'documents.get',
    'Get document metadata and a private download link.',
    document,
    getDocument,
  ),
  report(
    'documents.download',
    'Download a library document by ID. CLI requires --output PATH. MCP returns a file resource.',
    document,
    async (a, ctx) => {
      const doc = await getDocument(a, ctx)
      if (doc.type === 'folder') throw new BoappaError('Choose a file, not a folder.')
      return download(doc.url, String(doc.filename ?? doc.name ?? a.documentId), ctx.signal)
    },
  ),
  read('documents.all', 'Raw file and folder tree across all permitted sections.', society, (a) =>
    bySociety('/documents/get-per-societies', a.societyId),
  ),
  read(
    'documents.collisions',
    'Check document upload paths for name conflicts.',
    { ...target, paths: z.array(nonempty).min(1).max(1000) },
    ({ societyId, ...body }) => post(`/societies/${societyId}/documents/upload-collisions`, body),
  ),
  write(
    'documents.folder',
    'Create a document folder. Choose board or society explicitly.',
    { ...target, name: nonempty, description: z.string().optional() },
    (a) =>
      post('/documents/document', {
        ...a,
        type: 'folder',
        filename: a.name,
        notificationSettings: 'none',
      }),
  ),
  write(
    'documents.update',
    'Rename, move or edit a document or folder using name, parentId, description or thumbnail.',
    { ...documentId, fields },
    (a) => patch(`/documents/document/${a.documentId}`, a.fields),
  ),
  write('documents.delete', 'Delete a document or folder and its contents.', documentId, (a) =>
    del(`/documents/document/${a.documentId}`),
  ),
  workflow(
    'documents.upload',
    'Upload a library file via Boappa storage. Choose the audience explicitly. Defaults to keeping both on duplicate names.',
    {
      ...target,
      file,
      name: nonempty.optional(),
      notificationSettings: notification,
      onNameTaken: z.enum(['keep-both', 'overwrite']).default('keep-both'),
    },
    ({ societyId, file, name, ...destination }) => {
      const prefix = `/societies/${societyId}/documents`
      const details = { name: file.filename, size: Buffer.byteLength(file.base64, 'base64') }
      return {
        preview: { societyId, ...destination, file: details, name },
        commit: async (ctx) => {
          const response = row(await ctx.call(post(prefix + '/upload-urls', { files: [details] })))
          const slot = rows(response.files)[0]
          if (!slot || slot.status === 'rejected' || typeof slot.token !== 'string')
            throw new BoappaError('Boappa rejected the file. Check its size and type.')
          await upload(slot.url, slot.contentType, file, ctx.signal)
          return ctx.call(
            post(prefix + '/uploads', {
              ...destination,
              files: [{ path: file.filename, token: slot.token, name }],
              descriptions: [],
            }),
          )
        },
      }
    },
  ),
  write(
    'attachments.create',
    'Upload an attachment and use its _id in a ticket, post, contract, event, chat or plan.',
    {
      file,
      name: nonempty.optional(),
      societyId: id.optional(),
      section: z
        .enum([
          'feed',
          'board',
          'society',
          'society-website',
          'event',
          'board-event',
          'ticket',
          'chat',
          'maintenance-plan',
          'contract',
        ])
        .optional(),
    },
    ({ file, name, ...options }) =>
      post('/documents/document', {
        ...options,
        filename: file.filename,
        name: name ?? file.filename,
        type: file.filename.split('.').pop(),
        data: dataUrl(file),
      }),
  ),
  write(
    'media.create',
    'Upload an image or video as an attachment. Set public only for public media.',
    { file, cat: z.enum(['image', 'video']), public: z.boolean().optional() },
    ({ file, ...body }) => post('/media/media', { ...body, data: dataUrl(file) }),
  ),
  write('media.delete', 'Delete an uploaded image or video.', { mediaId: id }, (a) =>
    del(`/media/media/${a.mediaId}`),
  ),
  read('binders', 'List household binders (bopärmar) in an association.', society, (a) =>
    get(`/binder/all/${a.societyId}`),
  ),
  read('binders.mine', 'Check household binder access.', society, (a) =>
    get(`/binder/userHasBinders/${a.societyId}`),
  ),
  read(
    'binders.folder',
    'Browse a household binder or a folder inside it.',
    { ...binder, folderId: id.optional() },
    (a) =>
      get(`/binder/getPerUnit/${a.societyId}/${a.unitId}${a.folderId ? '/' + a.folderId : ''}`),
  ),
  read(
    'binders.search',
    'Search binder names in one apartment.',
    { ...binder, ...query },
    ({ societyId, unitId, ...q }) =>
      get(`/societies/${societyId}/units/${unitId}/binder/name-search`, q),
  ),
  read('binders.document', 'Get a binder document.', document, (a) =>
    get(`/binder/document/${a.societyId}/${a.documentId}`),
  ),
  read(
    'binders.collisions',
    'Check household binder upload paths.',
    {
      ...society,
      unitIds: z.array(id).min(1),
      filePaths: z.array(nonempty).min(1),
      folderId: id.optional(),
    },
    ({ societyId, ...data }) => post(`/binder/fileCollisions/${societyId}`, { data }),
  ),
  write('binders.create', 'Create a binder for an apartment.', binder, (a) =>
    post(`/binder/create/${a.societyId}/${a.unitId}`),
  ),
  ...['publish', 'unpublish'].map((action) =>
    write(
      `binders.${action}`,
      `Change household binder visibility (${action}).`,
      { ...society, binderIds: z.array(id).min(1) },
      (a) => patch(`/binder/${action}/${a.societyId}`, { binderIds: a.binderIds }),
    ),
  ),
  write('binders.add', 'Add a binder folder or document record.', { ...society, fields }, (a) =>
    post(`/binder/document/${a.societyId}`, a.fields),
  ),
  write('binders.thumbnail', 'Set binder folder thumbnail data.', { ...society, fields }, (a) =>
    post(`/binder/document/thumbnail/${a.societyId}`, a.fields),
  ),
  write('binders.update', 'Update a binder document.', { ...documentId, fields }, (a) =>
    patch(`/binder/document/${a.documentId}`, a.fields),
  ),
  write('binders.move', 'Move a binder document to a new parent.', { ...documentId, fields }, (a) =>
    patch(`/binder/document/parent/${a.documentId}`, a.fields),
  ),
  write('binders.delete', 'Delete a binder document.', documentId, (a) =>
    del(`/binder/document/${a.documentId}`),
  ),
  workflow(
    'binders.upload',
    'Upload a file to a household binder. Keeps existing files with the same name.',
    {
      ...binder,
      file,
      name: nonempty.optional(),
      folderId: id.optional(),
      notificationSettings: z.enum(['none', 'notification']).default('none'),
    },
    ({ societyId, unitId, file, name, ...options }) => {
      const plan = post(`/binder/documents/${societyId}/${unitId}`, {
        ...options,
        onNameTaken: 'keep-both',
        data: [{ name: name ?? file.filename, filename: file.filename, type: '' }],
      })
      return {
        preview: plan,
        commit: async (ctx) => {
          const entry = rows(await ctx.call(plan))[0]
          if (!entry || !entry.url)
            throw new BoappaError(
              'No binder upload URL returned. Check the binder before retrying.',
            )
          try {
            await upload(entry.url, entry.mimeType, file, ctx.signal)
          } catch {
            throw new BoappaError(
              'Binder entry created but upload did not complete. Check the binder before retrying.',
            )
          }
          return { id: entry.id, filename: file.filename }
        },
      }
    },
  ),
]
