import { BoappaError } from './api.js'
import { type Operation } from './operation.js'
import { associationOperations } from './operations/association.js'
import { registerOperations } from './operations/register.js'
import { helpOperations } from './operations/help.js'
import { contentOperations } from './operations/content.js'
import { maintenanceOperations } from './operations/maintenance.js'
import { bookingsOperations } from './operations/bookings.js'
import { eventsOperations } from './operations/events.js'
import { transfersOperations } from './operations/transfers.js'
import { signingsOperations } from './operations/signings.js'
import { documentsOperations } from './operations/documents.js'
import { ticketsOperations } from './operations/tickets.js'
import { postsOperations } from './operations/posts.js'
import { chatOperations } from './operations/chat.js'

export const operations: Operation[] = [
  ...associationOperations,
  ...registerOperations,
  ...helpOperations,
  ...contentOperations,
  ...maintenanceOperations,
  ...bookingsOperations,
  ...eventsOperations,
  ...transfersOperations,
  ...signingsOperations,
  ...documentsOperations,
  ...ticketsOperations,
  ...postsOperations,
  ...chatOperations,
]
const index = new Map(operations.map((op) => [op.name, op]))
if (index.size !== operations.length) throw new Error('Duplicate Boappa operation name')

export function findOperation(name: string): Operation {
  const operation = index.get(name)
  if (!operation)
    throw new BoappaError('Unknown operation. Use boappa list to see available operations.')
  return operation
}

// Match common terms used in the Swedish app as well as command names.
const terms: Record<string, string> = {
  styrelse: 'board',
  styrelsearbete: 'board',
  styrelsen: 'board',
  medlemmar: 'members',
  medlemsregister: 'members',
  register: 'register',
  boende: 'resident',
  förfrågningar: 'requests',
  inbjudan: 'invites',
  lägenheter: 'units',
  lägenhet: 'units',
  adresser: 'entrances',
  felanmälan: 'tickets',
  ärenden: 'tickets',
  ärende: 'tickets',
  inlägg: 'posts',
  flöde: 'feed',
  bokningar: 'bookings',
  tvättstuga: 'facilities',
  avtal: 'contracts',
  underhållsplan: 'maintenance',
  dokument: 'documents',
  protokoll: 'documents',
  signering: 'signings',
  kalender: 'events',
  chatt: 'chat',
  förening: 'society',
  kontakt: 'contacts',
  ordningsregler: 'rules',
  omröstning: 'polls',
}

export function searchOperations(query = '', onlyReads = false) {
  const words = query.toLocaleLowerCase('sv-SE').trim().split(/\s+/)
  return operations
    .filter((op) => {
      if (onlyReads && op.write) return false
      const haystack = `${op.name} ${op.description}`.toLocaleLowerCase('sv-SE')
      return words.every(
        (w) => haystack.includes(w) || (Object.hasOwn(terms, w) && haystack.includes(terms[w]!)),
      )
    })
    .map(({ name, description, write }) => ({ name, description, write }))
}
