export const origin = 'https://wapi.boappa.se'
export type Query = Record<string, string | number | boolean | string[] | undefined>

export interface RequestPlan {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  query?: Query
  body?: unknown
  response?: 'assistant' | 'json'
}

export const get = (path: string, query?: Query): RequestPlan => ({ method: 'GET', path, query })
export const post = (path: string, body?: unknown, query?: Query): RequestPlan => ({
  method: 'POST',
  path,
  body,
  query,
})
export const patch = (path: string, body: unknown): RequestPlan => ({ method: 'PATCH', path, body })
export const put = (path: string, body?: unknown): RequestPlan => ({ method: 'PUT', path, body })
export const del = (path: string, body?: unknown, query?: Query): RequestPlan => ({
  method: 'DELETE',
  path,
  body,
  query,
})

// Only these errors cross the CLI/MCP boundary. Fetch errors, response text and
// validation inputs can all contain credentials or personal information.
export class BoappaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export function messageOf(error: unknown): string {
  return error instanceof BoappaError ? error.message : 'Unexpected Boappa client error.'
}

export function errorJSON(error: unknown) {
  return JSON.stringify({
    error: messageOf(error),
    status: error instanceof BoappaError ? error.status : undefined,
  })
}

function failure(status: number, login: boolean): BoappaError {
  const hints: Record<number, string> = {
    400: 'Boappa rejected the parameters. Check the operation schema, IDs and date formats.',
    401: login
      ? 'Boappa rejected the login.'
      : 'Session missing or expired. Run boappa login again.',
    403: 'Boappa denied access. Check your role and association.',
    404: 'Boappa could not find this item or it is not visible to your account.',
    409: 'The data changed or conflicts with another entry. Read it again before retrying.',
    413: 'The upload exceeds the Boappa size limit.',
    422: 'Boappa could not validate the supplied fields.',
    429: 'Boappa rate limit reached. Try again later.',
  }
  return new BoappaError(`Boappa HTTP ${status}. ${hints[status] ?? 'Request failed.'}`, status)
}

export function requestUrl({ path, query }: RequestPlan): URL {
  // The host and headers are never supplied by a caller.
  if (
    !/^\/[a-zA-Z0-9._~/-]+$/.test(path) ||
    path.includes('//') ||
    path.split('/').some((s) => s === '.' || s === '..')
  ) {
    throw new BoappaError('Invalid Boappa API path.')
  }
  const url = new URL(path, origin)
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v))
  }
  return url
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) return Buffer.concat(chunks, size)
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new BoappaError('Boappa response too large. Narrow the request.')
    }
    chunks.push(value)
  }
}

export async function request(
  plan: RequestPlan,
  token?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const url = requestUrl(plan)
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  let body: BodyInit | undefined
  if (plan.body instanceof FormData) {
    body = plan.body
  } else if (plan.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(plan.body)
  }
  if (plan.response === 'assistant') headers.Accept = 'text/event-stream'
  const timeout = AbortSignal.timeout(
    plan.response === 'assistant' ? 180_000 : body ? 60_000 : 25_000,
  )
  const login = plan.path === '/users/login'
  try {
    const response = await fetch(url, {
      method: plan.method,
      headers,
      body,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw failure(response.status, login)
    }
    const raw = await readBytes(response, 32 * 1024 * 1024)
    if (plan.response === 'assistant') return assistantAnswer(raw.toString('utf8'))
    if (!raw.length && (response.status === 204 || response.status === 205)) return null
    const envelope: unknown = JSON.parse(raw.toString('utf8'))
    if (isObject(envelope) && envelope.ok === false) {
      throw failure(typeof envelope.code === 'number' ? envelope.code : response.status, login)
    }
    if (plan.response === 'json') return envelope
    if (
      isObject(envelope) &&
      envelope.ok === true &&
      !Object.hasOwn(envelope, 'data') &&
      plan.method !== 'GET'
    )
      return null
    if (!isObject(envelope) || !Object.hasOwn(envelope, 'data')) throw new SyntaxError()
    return envelope.data
  } catch (error) {
    if (error instanceof BoappaError) throw error
    if (signal?.aborted) throw new BoappaError('Request cancelled.')
    if (error instanceof SyntaxError)
      throw new BoappaError('Unexpected response format from Boappa.')
    const issue = timeout.aborted ? 'Boappa request timed out.' : 'Could not reach Boappa.'
    throw new BoappaError(`${issue} Check the current state before retrying a change.`)
  }
}

// The CLI and MCP tools return one completed answer. Preserve sources and
// proposals as data. A proposal is never acted on automatically.
function assistantAnswer(sse: string) {
  const answer: Record<string, unknown> = {}
  const chunks: string[] = []
  for (const block of sse.replace(/\r\n?/g, '\n').split('\n\n').slice(0, -1)) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5))
      .join('\n')
    if (!data) continue
    const event: unknown = JSON.parse(data)
    if (!isObject(event)) continue
    switch (event.type) {
      case 'conversation':
        answer.conversationId = event.conversationId
        break
      case 'text':
        if (typeof event.text === 'string') chunks.push(event.text)
        break
      case 'sources':
        answer.sources = event.sources
        break
      case 'proposal':
        answer.proposal = event.proposal
        break
      case 'done':
        return { ...answer, text: chunks.join('') }
      case 'error':
        throw new BoappaError(
          'Boappa Assistant reported an error. Check the conversation before retrying.',
        )
    }
  }
  throw new BoappaError('Assistant answer incomplete. Check your conversation history.')
}
