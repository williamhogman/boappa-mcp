import pkg from '../package.json' with { type: 'json' }

function command(usage: string, description: string) {
  return { usage: 'boappa ' + usage, description }
}

export const commands: Record<string, ReturnType<typeof command>> = {
  login: command('login', 'Sign in privately in this terminal.'),
  logout: command('logout', 'Remove the local session. Saved BRF preferences remain.'),
  doctor: command('doctor', 'Check the live API, current account and default BRF.'),
  societies: command('societies', 'List your BRFs, IDs and roles.'),
  use: command(
    'use [ID | "Full BRF name" | --clear]',
    'Remember a BRF for this account. Omit the ID to select the only BRF. Use --clear to forget it.',
  ),
  current: command('current', 'Show the effective societyId and its source.'),
  overview: command(
    'overview [--society ID]',
    'Review pending requests, tickets, contracts, signings and board meetings.',
  ),
  list: command('list [words]', 'Find operations by name or search in Swedish or English.'),
  help: command('help GROUP [ACTION]', 'Show actions, fields and defaults. Dotted names work too.'),
  routes: command('routes [words]', 'Find API paths and their read or write classification.'),
  api: command(
    'api METHOD /path [--query JSON] [--body JSON|-] [--dry-run | --yes]',
    'Use native Boappa JSON without an implicit BRF.',
  ),
  sign: command(
    'sign SIGNING_ID',
    'Sign a reviewed document using a private code in the terminal.',
  ),
  config: command('config [--read-only] [--all-tools]', 'Print MCP client configuration.'),
  mcp: command('mcp [--read-only] [--all-tools]', 'Start the MCP server over stdio.'),
  version: command('version', 'Print the installed version.'),
}

export const version = { name: 'boappa', version: pkg.version }
export const help = {
  ...version,
  description: 'Boappa for BRF administrators',
  commands,
  examples: [
    'boappa use',
    'boappa overview',
    'boappa members --search Andersson',
    'boappa requests review --request-id REQUEST_ID',
    'boappa tickets --status open',
    'boappa tickets reply --ticket-id TICKET_ID --message "Tack!"',
    'boappa help tickets reply',
    'boappa routes ticket board',
    'boappa api GET /features',
  ],
  arguments: [
    'Use flags, a JSON object or - for JSON on stdin. Flags accept camelCase or kebab-case.',
    'For named commands, --society ID overrides BOAPPA_SOCIETY_ID and the saved BRF.',
    'Remote changes preview until you pass --yes. Use --file PATH to upload.',
    'Use --output PATH for a new private file. Downloads and exports require it.',
  ],
  output: { stdout: 'JSON result', stderr: 'JSON errors and interactive prompts' },
}

export const apiHelp = {
  ...commands.api,
  examples: [
    'boappa api GET /features',
    'boappa api \'{"method":"GET","path":"/features"}\'',
    'boappa api - < request.json',
  ],
  arguments: [
    'Find paths with boappa routes. Replace the colon-prefixed IDs.',
    'Supply query and body as JSON. Use - for one input on stdin.',
    'Changes preview by default. Only --yes applies them. Use --dry-run to inspect a read offline.',
    'Responses keep the original JSON envelope with credentials filtered out. Save reads with --output PATH.',
  ],
}
