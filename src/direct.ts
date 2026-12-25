import { z } from 'zod'
import { BoappaError, request, requestUrl } from './api.js'
import { credentialKey, readOnly, type Options } from './operation.js'
import routes from './routes.json' with { type: 'json' }
import { authenticatedRequest, getSession, idPattern } from './session.js'

// These need multipart, streaming, or a short-lived credential exchange. Keep
// credentials and signed upload URLs inside the existing file workflows.
const helpers: Record<string, string> = {
  'POST /users/ephemeral-endpoint': 'exports.*',
  'POST /societies/:societyId/unit-import/sheet': 'imports.sheet',
  'POST /societies/:societyId/unit-import/preview': 'imports.preview',
  'POST /societies/upload/:societyId': 'imports.members',
  'POST /societies/upload-apartments/:societyId': 'imports.units',
  'POST /societies/:societyId/documents/upload-urls': 'documents.upload',
  'POST /societies/:societyId/documents/uploads': 'documents.upload',
  'POST /binder/documents/:societyId/:unitId': 'binders.upload',
  'POST /assistant/societies/:societyId/answer': 'assistant.ask',
}

const inventory = (['read', 'write'] as const).flatMap((access) =>
  routes[access].map((key) => {
    const [method, path] = key.split(' ') as [string, string]
    const via = helpers[key]
    return { method, path, write: access === 'write', ...(via && { via }) }
  }),
)

export function listRoutes(search = '', onlyReads = false) {
  const words = search.toLowerCase().trim().split(/\s+/)
  return inventory.filter((r) => {
    if (r.write && onlyReads) return false
    const text = `${r.method} ${r.path} ${r.via ?? ''}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
}

const query = z.record(
  z.string().regex(/^[A-Za-z0-9._-]+$/),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
)
export const apiRequest = z.strictObject({
  method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']),
  path: z
    .string()
    .min(1)
    .describe(
      'Boappa API path with actual IDs. A query string or a separate query object is accepted.',
    ),
  query: query.optional(),
  body: z
    .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
    .optional()
    .describe('Native JSON object or array, without a wrapper.'),
})

function parse(input: unknown) {
  const parsed = apiRequest.safeParse(input)
  if (!parsed.success)
    throw new BoappaError(
      'Expected method, path and optional query and body. See boappa api --help.',
    )
  const plan = parsed.data
  if (plan.path.includes('#')) throw new BoappaError('Fragments are not supported.')
  const split = plan.path.indexOf('?')
  if (split !== -1) {
    if (plan.query) throw new BoappaError('Use a query string or a query object, not both.')
    const params = new URLSearchParams(plan.path.slice(split + 1))
    const result = query.safeParse(Object.fromEntries(params))
    if (!result.success || Object.keys(result.data).length !== params.size)
      throw new BoappaError('Invalid or duplicate query keys.')
    plan.query = result.data
    plan.path = plan.path.slice(0, split)
  }
  if (plan.method === 'GET' && plan.body !== undefined)
    throw new BoappaError('GET takes query parameters only.')
  requestUrl(plan)
  // A JSON request must not be able to supply hidden credentials of its own.
  JSON.stringify(plan, (key, value: unknown) => {
    if (credentialKey(key))
      throw new BoappaError('Keep credentials out of requests. Use boappa login.')
    return value
  })
  const parts = plan.path.split('/')
  const route = inventory.find((r) => {
    if (r.method !== plan.method) return false
    const pattern = r.path.split('/')
    return (
      pattern.length === parts.length &&
      pattern.every((s, i) => (s.startsWith(':') ? idPattern.test(parts[i]!) : parts[i] === s))
    )
  })
  if (!route)
    throw new BoappaError(
      'Unknown Boappa method or path. Use boappa routes to look up the exact route.',
    )
  if (route.via) throw new BoappaError(`Use ${route.via} for this workflow.`)
  return { plan, route }
}

export async function direct(
  input: unknown,
  options: Options & { access?: 'read' | 'write'; preview?: boolean } = {},
) {
  const { plan, route } = parse(input)
  if (route.write && options.access === 'read')
    throw new BoappaError('This route changes data and cannot be called as a read.')
  if (!route.write && (options.access === 'write' || options.confirm))
    throw new BoappaError('This route only reads data.')
  if (options.preview && options.confirm) throw new BoappaError('Choose --yes or --dry-run.')
  if (options.preview || (route.write && options.confirm !== true))
    return { preview: true, write: route.write, request: plan }
  if (route.write && readOnly()) throw new BoappaError('Writes are disabled by BOAPPA_READ_ONLY.')
  const call = { ...plan, response: 'json' as const }
  if (plan.path === '/features') return request(call, undefined, options.signal)
  const auth = await getSession()
  if (
    plan.method === 'PATCH' &&
    route.path === '/users/user/:userId' &&
    plan.path !== '/users/user/' + auth.userId
  )
    throw new BoappaError('Only the signed-in profile can be changed.')
  return authenticatedRequest(auth, call, options.signal)
}
