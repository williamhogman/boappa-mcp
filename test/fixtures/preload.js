// Preloaded in subprocess tests before any server or CLI module. No test
// process is allowed to contact Boappa or a real file host.
import { offline, ok } from './api.js'
const respond = offline()
globalThis.fetch = async (url, options) => {
  if (
    process.env.BOAPPA_TEST_SOCIETIES &&
    url.pathname.startsWith('/societies/get-user-societies/')
  )
    return ok(JSON.parse(process.env.BOAPPA_TEST_SOCIETIES))
  if (url.pathname === '/users/user/large')
    return ok({ items: Array.from({ length: 250 }, (_, i) => ({ id: i, notes: 'x'.repeat(310) })) })
  return respond(url, options)
}
