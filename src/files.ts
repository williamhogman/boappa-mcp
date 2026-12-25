import { extname } from 'node:path'
import { z } from 'zod'
import { BoappaError, readBytes } from './api.js'

export const maxFileSize = 50 * 1024 * 1024
export const file = z
  .strictObject({
    filename: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\\x00-\x1f]+$/)
      .refine((s) => s !== '.' && s !== '..'),
    base64: z
      .base64()
      .min(1)
      .max(4 * Math.ceil(maxFileSize / 3))
      .refine((value) => Buffer.byteLength(value, 'base64') <= maxFileSize, 'File exceeds 50 MiB.')
      .describe('Base64 file content, without data URL prefix'),
    mimeType: z
      .string()
      .regex(/^[\w+.-]+\/[\w+.-]+$/)
      .optional(),
  })
  .describe('In the CLI pass --file PATH. MCP accepts inline file data only.')
type Input = z.infer<typeof file>

const types: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

function mimeType(input: Input) {
  return (
    input.mimeType ?? types[extname(input.filename).toLowerCase()] ?? 'application/octet-stream'
  )
}
export function dataUrl(input: Input) {
  return `data:${mimeType(input)};base64,${input.base64}`
}
export function form(input: Input) {
  const data = new FormData()
  data.append(
    'file',
    new Blob([Buffer.from(input.base64, 'base64')], { type: mimeType(input) }),
    input.filename,
  )
  return data
}

export class Download {
  constructor(
    readonly bytes: Buffer,
    readonly mimeType: string,
    readonly filename: string,
  ) {}
}

// Only follow URLs returned by Boappa. Signed storage requests never receive
// a bearer header and may not redirect elsewhere.
function storageUrl(value: unknown, isExport = false): URL {
  const invalid = new BoappaError('Boappa returned an unrecognized file storage URL.')
  if (typeof value !== 'string' || !URL.canParse(value)) throw invalid
  const url = new URL(value)
  const domains = [
    'boappa.com',
    'boappa.se',
    'amazonaws.com',
    'digitaloceanspaces.com',
    'r2.cloudflarestorage.com',
    'blob.core.windows.net',
    'storage.googleapis.com',
  ]
  const allowed = isExport
    ? url.hostname === 'wapi.boappa.se'
    : domains.some((d) => url.hostname === d || url.hostname.endsWith('.' + d))
  if (!allowed || url.protocol !== 'https:' || url.username || url.password || url.port)
    throw invalid
  return url
}

function timeout(signal?: AbortSignal) {
  const timer = AbortSignal.timeout(90_000)
  return signal ? AbortSignal.any([signal, timer]) : timer
}

export async function upload(
  value: unknown,
  contentType: unknown,
  file: Input,
  signal?: AbortSignal,
) {
  const url = storageUrl(value)
  try {
    const response = await fetch(url, {
      method: 'PUT',
      body: Buffer.from(file.base64, 'base64'),
      redirect: 'error',
      signal: timeout(signal),
      headers: { 'Content-Type': typeof contentType === 'string' ? contentType : mimeType(file) },
    })
    await response.body?.cancel()
    if (!response.ok) throw new BoappaError(`File upload failed (HTTP ${response.status}).`)
  } catch (error) {
    if (error instanceof BoappaError) throw error
    throw new BoappaError('File upload failed or was cancelled.')
  }
}

export async function download(
  value: unknown,
  filename: string,
  signal?: AbortSignal,
  exportParams?: Record<string, string>,
): Promise<Download> {
  const url = storageUrl(value, !!exportParams)
  for (const [key, val] of Object.entries(exportParams ?? {})) url.searchParams.set(key, val)
  try {
    const response = await fetch(url, { redirect: 'error', signal: timeout(signal) })
    if (!response.ok) {
      await response.body?.cancel()
      throw new BoappaError(`File download failed (HTTP ${response.status}).`)
    }
    const type =
      response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ||
      'application/octet-stream'
    if (exportParams && (type === 'application/json' || type === 'text/html')) {
      await response.body?.cancel()
      throw new BoappaError('Boappa did not return the requested export file.')
    }
    return new Download(await readBytes(response, maxFileSize), type, filename)
  } catch (error) {
    if (error instanceof BoappaError) throw error
    throw new BoappaError('File download failed or was cancelled.')
  }
}
