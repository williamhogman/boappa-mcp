import { BoappaError, get, isObject } from './api.js'
import {
  authenticatedRequest,
  checkConnection,
  getSession,
  idPattern,
  type Session,
} from './session.js'
import { readPrivate, removePrivate, writePrivate } from './storage.js'

type Society = { societyId: string; name?: string }
const unset = { societyId: null, source: null }

function filename(userId: string) {
  if (!idPattern.test(userId)) throw new BoappaError('Invalid Boappa user ID.')
  return `society-${userId}.json`
}

function environmentSociety() {
  const societyId = process.env.BOAPPA_SOCIETY_ID
  if (!societyId) return
  if (!idPattern.test(societyId)) throw new BoappaError('Invalid BOAPPA_SOCIETY_ID.')
  return { societyId, source: 'environment' as const }
}

function saved(value: Society) {
  return { societyId: value.societyId, name: value.name, source: 'saved' as const }
}

async function savedSociety(userId: string) {
  const data = await readPrivate(filename(userId), 'BRF preference')
  if (data === undefined) return
  if (
    !isObject(data) ||
    data.userId !== userId ||
    typeof data.societyId !== 'string' ||
    !idPattern.test(data.societyId) ||
    (data.name !== undefined && typeof data.name !== 'string')
  )
    throw new BoappaError('Invalid saved BRF. Run boappa use again or boappa use --clear.')
  return saved({ societyId: data.societyId, name: data.name })
}

export async function currentSociety() {
  return environmentSociety() ?? (await savedSociety((await getSession()).userId)) ?? unset
}

export async function statusWithSociety(readOnly: boolean, signal?: AbortSignal) {
  const status = await checkConnection(readOnly, signal)
  if (!('userId' in status)) return status
  const defaultSociety = environmentSociety() ?? (await savedSociety(status.userId))
  return { ...status, defaultSociety: defaultSociety ?? null }
}

export const memberships = (userId: string) => get(`/societies/get-user-societies/${userId}`)

async function choices(auth: Session, signal?: AbortSignal): Promise<Society[]> {
  const data = await authenticatedRequest(auth, memberships(auth.userId), signal)
  if (!Array.isArray(data)) throw new BoappaError('Expected a list of BRFs from Boappa.')
  return data.map((item: unknown) => {
    if (!isObject(item) || typeof item._id !== 'string' || !idPattern.test(item._id))
      throw new BoappaError('Boappa returned a BRF without a valid ID.')
    return { societyId: item._id, name: typeof item.name === 'string' ? item.name : undefined }
  })
}

// Use the very same account for preference lookup and execution. Another
// process may change the login or the saved BRF between requests.
export async function resolveDefault(
  access: 'preview' | 'read' | 'write',
  signal?: AbortSignal,
): Promise<{ societyId?: string; auth?: Session }> {
  const override = environmentSociety()
  if (override) return { societyId: override.societyId }
  const auth = access === 'preview' ? await getSession({ localOnly: true }) : await getSession()
  if (!auth) return {}
  const preference = await savedSociety(auth.userId)
  if (!preference) return { auth }
  const { societyId } = preference
  if (access === 'write' && !(await choices(auth, signal)).some((s) => s.societyId === societyId))
    throw new BoappaError(
      'Your saved BRF is no longer listed. Run boappa societies and boappa use again.',
    )
  return { auth, societyId }
}

function choose(items: Society[], target?: string): Society {
  if (!items.length) throw new BoappaError('No BRFs are available to this account.')
  if (target === undefined) {
    if (items.length === 1) return items[0]!
    throw new BoappaError('Several BRFs are available. Run boappa societies, then boappa use ID.')
  }
  const byId = items.find((s) => s.societyId === target)
  if (byId) return byId
  const normalize = (s: string) => s.trim().normalize('NFC').toLocaleLowerCase('sv-SE')
  const matches = items.filter((s) => s.name && normalize(s.name) === normalize(target))
  if (!matches.length)
    throw new BoappaError('No matching BRF. Use an ID or full name from boappa societies.')
  if (matches.length !== 1)
    throw new BoappaError('Several BRFs have that name. Use an ID from boappa societies.')
  return matches[0]!
}

// An omitted target selects the sole membership. Only an explicit null clears it.
export async function useSociety(target?: string | null, signal?: AbortSignal) {
  const override = environmentSociety()
  const auth = await getSession()
  const file = filename(auth.userId)
  if (target === null) {
    await removePrivate(file, 'BRF preference')
    return override ? { ...override, saved: null } : unset
  }
  if (target !== undefined && !target.trim())
    throw new BoappaError('Specify a BRF ID or full name.')
  const society = choose(await choices(auth, signal), target?.trim())
  await writePrivate(file, 'BRF preference', { userId: auth.userId, ...society })
  return override ? { ...override, saved: society } : saved(society)
}
