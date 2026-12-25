import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { BoappaError, isObject } from './api.js'

function configPath(filename: string) {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'boappa', filename)
}

// A missing preference is normal. An unsafe or corrupt one must never silently
// broaden a request to all associations.
export async function readPrivate(filename: string, label: string): Promise<unknown> {
  try {
    const file = await open(
      configPath(filename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const info = await file.stat()
      if (
        !info.isFile() ||
        info.size > 64 * 1024 ||
        (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.()))
      )
        throw new BoappaError(`The ${label} must be a private file owned by you.`)
      return JSON.parse(await file.readFile('utf8'))
    } finally {
      await file.close()
    }
  } catch (error) {
    if (isObject(error) && error.code === 'ENOENT') return undefined
    if (error instanceof BoappaError) throw error
    throw new BoappaError(`No readable Boappa ${label}.`)
  }
}

export async function writePrivate(filename: string, label: string, value: unknown) {
  const path = configPath(filename)
  const temp = path + '.' + randomUUID()
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(value))
    } finally {
      await file.close()
    }
    await rename(temp, path)
  } catch {
    await unlink(temp).catch(() => undefined)
    throw new BoappaError(
      `Could not save your Boappa ${label}. Check your configuration directory.`,
    )
  }
}

export async function removePrivate(filename: string, label: string) {
  try {
    await unlink(configPath(filename))
  } catch (error) {
    if (!isObject(error) || error.code !== 'ENOENT')
      throw new BoappaError(`Could not remove the saved Boappa ${label}.`)
  }
}
