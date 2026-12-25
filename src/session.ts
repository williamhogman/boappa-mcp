import { readPrivate, removePrivate, writePrivate } from './storage.js'
import { BoappaError, get, isObject, messageOf, post, request, type RequestPlan } from './api.js'

export interface Session {
  token: string
  userId: string
}

export const idPattern = /^[a-zA-Z0-9_-]{1,128}$/

function session(token: unknown, userId: unknown): Session {
  if (
    typeof token !== 'string' ||
    !/^[A-Za-z0-9._~+\/=-]+$/.test(token) ||
    typeof userId !== 'string' ||
    !idPattern.test(userId)
  ) {
    throw new BoappaError(
      'Invalid Boappa session. Run boappa login or set BOAPPA_TOKEN and BOAPPA_USER_ID together.',
    )
  }
  return { token, userId }
}

async function login(email: string, password: string, signal?: AbortSignal): Promise<Session> {
  const result = await request(
    post('/users/login', { email: email.trim().toLowerCase(), password }),
    undefined,
    signal,
  )
  if (!isObject(result) || !isObject(result.user))
    throw new BoappaError('Boappa did not return a session. Check your login.')
  return session(result.token, result.user._id)
}

const sessionFile = 'session.json'

// Re-read the file per operation, so login and logout also affect a running MCP server.
let pendingLogin: Promise<Session> | undefined
export function getSession(): Promise<Session>
export function getSession(options: { localOnly: true }): Promise<Session | undefined>
export async function getSession({ localOnly = false } = {}): Promise<Session | undefined> {
  const {
    BOAPPA_TOKEN: token,
    BOAPPA_USER_ID: userId,
    BOAPPA_EMAIL: email,
    BOAPPA_PASSWORD: password,
  } = process.env
  if (token || userId) return session(token, userId)
  if (email || password) {
    if (!email || !password) throw new BoappaError('Set BOAPPA_EMAIL and BOAPPA_PASSWORD together.')
    if (localOnly) return pendingLogin
    pendingLogin ??= login(email, password).catch((error) => {
      pendingLogin = undefined
      throw error
    })
    return pendingLogin
  }
  const data = await readPrivate(sessionFile, 'session')
  if (data === undefined) {
    if (localOnly) return undefined
    throw new BoappaError('No readable Boappa session. Run boappa login in a terminal first.')
  }
  return session(isObject(data) && data.token, isObject(data) && data.userId)
}

// Never replay a request with an uncertain result. On a rejected login session,
// let the next separate operation refresh environment-based credentials.
export async function authenticatedRequest(auth: Session, plan: RequestPlan, signal?: AbortSignal) {
  const cached = pendingLogin
  try {
    return await request(plan, auth.token, signal)
  } catch (error) {
    if (
      error instanceof BoappaError &&
      error.status === 401 &&
      cached &&
      cached === pendingLogin &&
      (await cached) === auth
    ) {
      pendingLogin = undefined
    }
    throw error
  }
}

export async function checkConnection(readOnly: boolean, signal?: AbortSignal) {
  await request(get('/features'), undefined, signal)
  const status = { api: 'reachable', readOnly }
  try {
    const auth = await getSession()
    const me = await authenticatedRequest(auth, get('/users/user/' + auth.userId), signal)
    if (!isObject(me) || me._id !== auth.userId)
      throw new BoappaError('Boappa returned an unexpected profile. Sign in again.')
    return { ...status, authenticated: true, userId: auth.userId }
  } catch (error) {
    if (signal?.aborted) throw error
    return { ...status, authenticated: false, reason: messageOf(error) }
  }
}

export async function saveLogin(email: string, password: string): Promise<string> {
  const value = await login(email, password)
  await writePrivate(sessionFile, 'session', value)
  return value.userId
}

export async function logout(): Promise<void> {
  await removePrivate(sessionFile, 'session')
}
