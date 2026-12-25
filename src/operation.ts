import { z } from 'zod'
import { BoappaError, isObject, post, type RequestPlan } from './api.js'
import { authenticatedRequest, getSession, idPattern, type Session } from './session.js'
import { resolveDefault } from './society.js'

export const id = z.string().regex(idPattern, 'Expected a Boappa ID')
export const ids = z.array(id).min(1)
export const societyId = id.describe('BRF ID from societies')
export const society = { societyId }
export const nonempty = z.string().trim().min(1)
export const cursor = nonempty.optional()
export const date = z.iso.date()
export const instant = z.iso
  .datetime({ offset: true })
  .describe('ISO 8601 timestamp including UTC offset')
export const notification = z
  .enum(['none', 'feed', 'notification', 'notification+feed'])
  .default('none')
export const page = z.int().min(0).default(0).describe('Zero-based page')
export const limit = z.int().min(1).max(200).default(50)
export const offset = z.int().nonnegative().default(0)
export const fields = z
  .record(nonempty, z.unknown())
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field')
export const bySociety = (path: string, societyId: string) =>
  post(path, { societyIds: [societyId] })

export interface Context {
  userId: string
  call: (plan: RequestPlan) => Promise<unknown>
  signal?: AbortSignal
}

export interface Options {
  confirm?: boolean
  signal?: AbortSignal
}

export interface Operation {
  name: string
  description: string
  write: boolean
  schema: z.ZodObject
  run(input: unknown, options?: Options): Promise<unknown>
}

export function readOnly(): boolean {
  const value = process.env.BOAPPA_READ_ONLY
  return !!value && !['0', 'false', 'no'].includes(value.toLowerCase())
}

type Shape = z.ZodRawShape
type Args<S extends Shape> = z.output<z.ZodObject<S>>
type Plan<S extends Shape> = (args: Args<S>, userId: string) => RequestPlan

type Execution = Options & { auth?: Session }

async function context({ signal, auth: resolved }: Execution): Promise<Context> {
  const auth = resolved ?? (await getSession())
  return { userId: auth.userId, call: (plan) => authenticatedRequest(auth, plan, signal), signal }
}

function invalid(name: string, error: z.ZodError): never {
  const details = error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'arguments'} – ${issue.message}`)
  throw new BoappaError(`Invalid arguments for ${name}. ${details.join('. ')}`)
}

function operation<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  write: boolean,
  run: (args: Args<S>, options: Execution) => Promise<unknown>,
): Operation {
  const schema = z.strictObject(shape)
  const scoped = Object.hasOwn(shape, 'societyId')
  const required = scoped && !z.safeParse(shape.societyId!, undefined).success
  // MCP validates tool input before calling us. Allow an omitted ID there,
  // then enforce the original schema after resolving the account preference.
  const inputSchema: z.ZodObject = scoped
    ? schema.extend({
        societyId: id
          .optional()
          .describe(
            required
              ? 'BRF ID. Required unless BOAPPA_SOCIETY_ID or a saved BRF is available.'
              : 'Optional BRF ID. Defaults to BOAPPA_SOCIETY_ID or the saved BRF.',
          ),
      })
    : schema
  return {
    name,
    description,
    write,
    schema: inputSchema,
    async run(input, options = {}) {
      if (write && options.confirm && readOnly())
        throw new BoappaError('Writes are disabled by BOAPPA_READ_ONLY.')
      let auth: Session | undefined
      if (
        scoped &&
        isObject(input) &&
        input.societyId === undefined &&
        input.societyIds === undefined
      ) {
        const check = inputSchema.safeParse(input)
        if (!check.success) invalid(name, check.error)
        const access = !write ? 'read' : options.confirm === true ? 'write' : 'preview'
        const resolved = await resolveDefault(access, options.signal)
        auth = resolved.auth
        if (resolved.societyId) input = { ...input, societyId: resolved.societyId }
        else if (required)
          throw new BoappaError(
            'Specify societyId (--society ID) or save a default BRF with boappa use.',
          )
      }
      const result = schema.safeParse(input)
      if (!result.success) invalid(name, result.error)
      return run(result.data, { ...options, auth })
    },
  }
}

export function report<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  handler: (args: Args<S>, context: Context) => Promise<unknown>,
): Operation {
  return operation(name, description, shape, false, async (args, options) =>
    handler(args, await context(options)),
  )
}

export function read<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  plan: Plan<S>,
): Operation {
  return report(name, description, shape, (args, ctx) => ctx.call(plan(args, ctx.userId)))
}

// Preparing a write is pure. Even workflows with several HTTP calls only run
// after confirmation. A preview never authenticates, uploads or sends data.
export function workflow<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  prepare: (
    args: Args<S>,
    userId: string,
  ) => { preview: unknown; commit: (ctx: Context) => Promise<unknown> },
): Operation {
  return operation(name, description, shape, true, async (args, options) => {
    const target = isObject(args) ? pick(args, 'societyId') : {}
    if (options.confirm !== true)
      return {
        preview: true,
        operation: name,
        ...target,
        change: prepare(args, 'CURRENT_USER').preview,
      }
    const ctx = await context(options)
    const result = await prepare(args, ctx.userId).commit(ctx)
    return { applied: true, operation: name, ...target, result }
  })
}

export function write<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  plan: Plan<S>,
): Operation {
  return workflow(name, description, shape, (args, userId) => {
    const change = plan(args, userId)
    return { preview: change, commit: (ctx) => ctx.call(change) }
  })
}

export function describe(op: Operation) {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(op.schema, { io: 'input' })
  return { name: op.name, description: op.description, write: op.write, inputSchema }
}

export type Row = Record<string, unknown>
export function row(data: unknown): Row {
  if (!isObject(data))
    throw new BoappaError('Expected an object from Boappa. Check the API version.')
  return data
}
export function rows(data: unknown): Row[] {
  if (!Array.isArray(data))
    throw new BoappaError('Expected a list from Boappa. Check the API version.')
  return data.map(row)
}

export function pick(data: Row, ...keys: string[]): Row {
  return Object.fromEntries(keys.filter((k) => Object.hasOwn(data, k)).map((k) => [k, data[k]]))
}

export function pageOf<T>(items: T[], offset: number, limit: number) {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  }
}

export function searchRows(items: Row[], search: string | undefined, ...keys: string[]) {
  if (!search) return items
  const term = search.toLocaleLowerCase('sv-SE')
  return items.filter((item) =>
    keys.some((key) =>
      String(item[key] ?? '')
        .toLocaleLowerCase('sv-SE')
        .includes(term),
    ),
  )
}

export function credentialKey(key: string) {
  return /^(?:(?:old|new|current)?password(?:hash)?|(?:access|refresh|session|bearer|device|auth)?token|authorization|cookie|resetcode|confirmationcode)$/i.test(
    key.replace(/[-_]/g, ''),
  )
}

// Strip session material even if a future API version adds it to user records.
export function publicResult(data: unknown): unknown {
  return JSON.parse(
    JSON.stringify(data ?? null, (key, value: unknown) => {
      if (credentialKey(key)) return undefined
      if (key === 'base64' && typeof value === 'string') return '[file contents omitted]'
      if (typeof value === 'string' && /^data:[^,]*;base64,/.test(value))
        return '[file contents omitted]'
      if (value instanceof FormData) return '[multipart file]'
      return value
    }),
  )
}
