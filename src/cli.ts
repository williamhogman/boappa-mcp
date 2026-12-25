import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { json } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { BoappaError, get, post, isObject, errorJSON, request } from './api.js'
import { describe, publicResult, readOnly, type Operation } from './operation.js'
import { getSession, idPattern, logout, saveLogin } from './session.js'
import { currentSociety, statusWithSociety, useSociety } from './society.js'
import { apiHelp, commands, help, version } from './cli-help.js'
import { Download, maxFileSize } from './files.js'

function encode(data: unknown) {
  return JSON.stringify(publicResult(data), null, 2) + '\n'
}

function output(data: unknown) {
  process.stdout.write(encode(data))
}

function parseJSON(arg: string): unknown {
  try {
    return JSON.parse(arg)
  } catch {
    throw new BoappaError('Invalid JSON. Check your quotes, or pass "-" to read JSON from stdin.')
  }
}

async function jsonInput(value: string) {
  if (value !== '-') return parseJSON(value)
  try {
    return await json(process.stdin)
  } catch {
    throw new BoappaError('Expected JSON on stdin.')
  }
}

async function runApi(args: string[]) {
  if (!args.length) return output(apiHelp)
  const { direct } = await import('./direct.js')
  const options = {
    query: { type: 'string' },
    body: { type: 'string' },
    yes: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    output: { type: 'string' },
  } as const
  const flags = () => {
    try {
      return parseArgs({ args, options, allowPositionals: true, tokens: true })
    } catch {
      throw new BoappaError('Invalid API arguments. See boappa api --help.')
    }
  }
  const { values, positionals, tokens } = flags()
  const names = tokens.flatMap((t) => (t.kind === 'option' ? [t.name] : []))
  if (new Set(names).size !== names.length) throw new BoappaError('Duplicate API flag.')
  if (values.output !== undefined && !values.output) throw new BoappaError('Specify --output PATH.')
  const [first, second] = positionals
  let input: unknown
  if (positionals.length === 1 && values.query === undefined && values.body === undefined) {
    input = await jsonInput(first!)
  } else if (positionals.length === 2 && !(values.query === '-' && values.body === '-')) {
    input = {
      method: first!.toUpperCase(),
      path: second,
      ...(values.query !== undefined && { query: await jsonInput(values.query) }),
      ...(values.body !== undefined && { body: await jsonInput(values.body) }),
    }
  } else throw new BoappaError('Pass METHOD /path or a single JSON request. See boappa api --help.')
  const result = await direct(input, {
    confirm: values.yes,
    preview: values['dry-run'],
    access: values.output ? 'read' : undefined,
  })
  return deliver(result, values.output)
}

async function parseFile(path: string) {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > maxFileSize)
      throw new BoappaError('Expected a regular file up to 50 MiB.')
    return { filename: basename(path), base64: await readFile(path, 'base64') }
  } catch (error) {
    if (error instanceof BoappaError) throw error
    throw new BoappaError('Could not read the file.')
  }
}

async function parseFlags(op: Operation, argv: string[]) {
  const properties = describe(op).inputSchema.properties as Record<string, Record<string, unknown>>
  const input: Record<string, unknown> = Object.create(null)
  let confirm = false
  let preview = false
  const assign = (key: string, value: unknown) => {
    if (Object.hasOwn(input, key) || !Object.hasOwn(properties, key))
      throw new BoappaError(`Unknown or duplicate argument. See boappa help ${op.name}.`)
    input[key] = value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--yes') {
      confirm = true
      continue
    }
    if (arg === '--dry-run') {
      preview = true
      continue
    }
    if (arg === '-' || arg.trim().startsWith('{')) {
      const obj = await jsonInput(arg)
      if (!isObject(obj)) throw new BoappaError('Pass an object of arguments.')
      for (const [k, v] of Object.entries(obj)) assign(k, v)
      continue
    }
    const match = /^--([A-Za-z][A-Za-z0-9-]*)(?:=([\s\S]*))?$/.exec(arg)
    if (!match)
      throw new BoappaError(`Expected --field value or a JSON object. See boappa help ${op.name}.`)
    const key =
      match[1] === 'society'
        ? 'societyId'
        : match[1]!.replace(/-([a-z])/g, (_, s: string) => s.toUpperCase())
    if (!Object.hasOwn(properties, key))
      throw new BoappaError(`Unknown flag --${match[1]}. See boappa help ${op.name}.`)
    const type = properties[key]!.type
    let value = match[2]
    if (value === undefined && type === 'boolean' && !['true', 'false'].includes(argv[i + 1] ?? ''))
      value = 'true'
    value ??= argv[++i]
    if (value === undefined || (value.startsWith('--') && match[2] === undefined))
      throw new BoappaError(`Missing value for --${match[1]}.`)
    if (key === 'file') assign(key, await parseFile(value))
    else if (type === 'array' && !value.trimStart().startsWith('['))
      assign(
        key,
        value.split(',').map((s) => s.trim()),
      )
    else if (type === 'string') assign(key, value)
    else assign(key, parseJSON(value))
  }
  if (preview && confirm) throw new BoappaError('Choose --yes or --dry-run.')
  if ((preview || confirm) && !op.write) throw new BoappaError('This operation only reads data.')
  return { input, confirm }
}

async function signIn() {
  let { BOAPPA_EMAIL: email, BOAPPA_PASSWORD: secret } = process.env
  if (!email || !secret) {
    if (!process.stdin.isTTY)
      throw new BoappaError(
        'Run boappa login in a terminal or set BOAPPA_EMAIL and BOAPPA_PASSWORD.',
      )
    const { input, password } = await import('@inquirer/prompts')
    try {
      email ||= await input({ message: 'Boappa email', required: true }, { output: process.stderr })
      secret ||= await password(
        { message: 'Boappa password', mask: true },
        { output: process.stderr },
      )
    } catch {
      throw new BoappaError('Login cancelled.')
    }
  }
  const userId = await saveLogin(email, secret)
  output({ signedIn: true, userId })
}

async function main([command, ...args]: string[]) {
  if (!command || command === '--help' || command === '-h' || (command === 'help' && !args.length))
    return output(help)
  const wantsHelp = command === 'help' || args.includes('--help') || args.includes('-h')
  if (command === 'help') command = args.shift()!
  if (wantsHelp) {
    args = args.filter((arg) => arg !== '--help' && arg !== '-h')
    if (command === 'api') return output(apiHelp)
    if (Object.hasOwn(commands, command) && !['societies', 'overview'].includes(command))
      return output(commands[command])
  }
  if (
    ['doctor', 'login', 'logout', 'current', 'version', '--version'].includes(command) &&
    args.length
  )
    throw new BoappaError(`${command} takes no arguments.`)
  if (command === 'version' || command === '--version') return output(version)
  if (command === 'current') return output(await currentSociety())
  if (command === 'use') {
    const [target] = args
    if (args.length > 1 || (target?.startsWith('-') && target !== '--clear'))
      throw new BoappaError('Usage: ' + commands.use!.usage)
    return output(await useSociety(target === '--clear' ? null : target))
  }
  if (command === 'mcp') {
    const { start } = await import('./mcp.js')
    await start(args)
    return
  }
  if (command === 'config') {
    if (args.some((arg) => !['--read-only', '--all-tools'].includes(arg)))
      throw new BoappaError('Usage: boappa config [--read-only] [--all-tools]')
    const { fileURLToPath } = await import('node:url')
    if (readOnly() && !args.includes('--read-only')) args.push('--read-only')
    return output({
      mcpServers: {
        boappa: {
          command: process.execPath,
          args: [fileURLToPath(new URL('./server.js', import.meta.url)), ...args],
          ...(process.env.XDG_CONFIG_HOME && {
            env: { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME },
          }),
        },
      },
    })
  }
  if (command === 'sign') {
    const [signingId] = args
    if (readOnly()) throw new BoappaError('Writes are disabled by BOAPPA_READ_ONLY.')
    if (!signingId || !idPattern.test(signingId) || args.length !== 1 || !process.stdin.isTTY)
      throw new BoappaError(
        'Use boappa sign SIGNING_ID in a terminal after reviewing the PDF. Never pass a code in the command.',
      )
    const { token } = await getSession()
    const path = '/signings/' + signingId
    const record = await request(get(path), token)
    if (
      !isObject(record) ||
      !isObject(record.actions) ||
      !record.actions.sign ||
      record.id !== signingId
    )
      throw new BoappaError('This document is unavailable for your signature.')
    const { password, confirm } = await import('@inquirer/prompts')
    // Display untrusted text as a JSON string so it cannot emit terminal control sequences.
    const title = JSON.stringify(record.title)
    const prompt = { output: process.stderr }
    if (
      !(await confirm(
        { message: `I have reviewed ${title} (${signingId}) and want to sign it.`, default: false },
        prompt,
      ))
    )
      return output({ signingId, accepted: false })
    const code = await password(
      { message: 'Personal signing code from Boappa', mask: true },
      prompt,
    )
    if (!/^\d{6}$/.test(code)) throw new BoappaError('Expected a six-digit signing code.')
    const receipt = await request(post(path + '/sign', { platform: 'web', code }), token)
    if (!isObject(receipt) || receipt.id !== signingId)
      throw new BoappaError('Unexpected signature receipt. Check signings.get before trying again.')
    return output({ signingId, accepted: true, status: receipt.status })
  }
  if (command === 'api') return runApi(args)
  if (command === 'routes') {
    const { listRoutes } = await import('./direct.js')
    return output(listRoutes(args.join(' '), readOnly()))
  }
  if (command === 'login') return signIn()
  if (command === 'logout') {
    await logout()
    return output({
      localSessionRemoved: true,
      environmentCredentials: !!(process.env.BOAPPA_TOKEN || process.env.BOAPPA_EMAIL),
    })
  }
  if (command === 'doctor') {
    const status = await statusWithSociety(readOnly())
    output(status)
    if (!status.authenticated) process.exitCode = 1
    return
  }
  const { findOperation, searchOperations, operations } = await import('./catalog.js')
  if (command === 'list') return output(searchOperations(args.join(' '), readOnly()))

  // Both "tickets reply" and "tickets.reply" resolve to one catalog entry.
  // Never interpret a misspelled action as a request to the API.
  if (args[0] && /^[a-z][a-z0-9-]*$/.test(args[0])) {
    const action = args.shift()!
    if (action !== 'list' || !operations.some((op) => op.name === command && !op.write))
      command += '.' + action
  }
  if (wantsHelp || (!args.length && !operations.some((op) => op.name === command))) {
    const actions = operations
      .filter((op) => op.name.startsWith(command + '.') && (!readOnly() || !op.write))
      .map(({ name, description, write }) => ({ name, description, write }))
    const base = operations.find((op) => op.name === command)
    if (!base && actions.length) return output({ name: command, actions })
    return output({
      ...describe(base ?? findOperation(command)),
      ...(actions.length && { actions }),
    })
  }
  const op = findOperation(command)
  let destination: string | undefined
  const fileOperation = command.endsWith('.download') || command.startsWith('exports.')
  const outputIndex = args.indexOf('--output')
  if (outputIndex !== -1) {
    if (op.write) throw new BoappaError('--output is available only on read operations.')
    destination = args.splice(outputIndex, 2)[1]
    if (!destination || destination.startsWith('--'))
      throw new BoappaError('Specify --output PATH.')
  }
  if (fileOperation && (!destination || destination.startsWith('--')))
    throw new BoappaError('Specify --output PATH for this download.')
  const { input, confirm } = await parseFlags(op, args)
  const data = await op.run(input, { confirm })
  return deliver(data, destination)
}

async function deliver(data: unknown, destination?: string) {
  if (destination) {
    const file =
      data instanceof Download
        ? data
        : new Download(Buffer.from(encode(data)), 'application/json', destination)
    try {
      await writeFile(destination, file.bytes, { flag: 'wx', mode: 0o600 })
    } catch {
      throw new BoappaError(
        'Could not create the output file. Choose a new path in a writable directory.',
      )
    }
    output({ path: destination, bytes: file.bytes.length, mimeType: file.mimeType })
  } else output(data)
}

main(process.argv.slice(2)).catch((error) => {
  console.error(errorJSON(error))
  process.exitCode = 1
})
