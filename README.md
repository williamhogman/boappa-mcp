# Boappa for BRF administrators

Use Boappa from a [Codex skill](skills/boappa/SKILL.md), a JSON CLI or a [Model Context Protocol](https://modelcontextprotocol.io/docs/develop/build-server) server. All three share a local login and a saved association per account. Start with short commands for board work. Use `boappa api` when you need Boappa's full JSON response or a field the command does not expose. The optional MCP server runs over stdio.

This is an unofficial integration with the [Boappa web app](https://app.boappa.se/login). Your account's access, BRF settings and subscription determine which requests Boappa accepts. See [compatibility and verification](docs/compatibility.md) for what has been tested.

## Get started

Use Node.js 24.15 or newer in the 24.x series, or another version listed in [package.json](package.json). Run these commands in the project directory. `npm ci` also builds the TypeScript code.

```sh
npm ci
./boappa login
./boappa doctor
./boappa use
./boappa overview
```

Enter your Boappa email and password in the terminal. The password prompt is masked. `use` checks the signed-in account's memberships. If you belong to one BRF, it remembers that BRF. If there are several, choose an ID or full name. An ambiguous name leaves the existing preference unchanged.

```sh
./boappa societies | jq '.[] | {id: ._id, name, isAdmin, boardRole}'
./boappa use "Brf Exempel"
./boappa current | jq '{societyId, name, source}'
./boappa tickets --status open | jq '.items[] | {id, title}'
./boappa requests
./boappa list felanmälan
./boappa help tickets reply
```

Use `./boappa use ID` to switch or `./boappa use --clear` to forget the saved BRF. For a single command, `--society ID` or an explicit JSON `societyId` or `societyIds` wins over `BOAPPA_SOCIETY_ID`, then the saved ID. Overrides leave the saved preference intact. A running MCP server picks up changes on the next call. Direct API requests always take explicit fields.

`overview` shows pending requests, invitation count, open tickets, ongoing signings, contract dates and upcoming board meetings. It shows up to five entries per section. A permission error in one section leaves the others available.

## Work with JSON and jq

The CLI prints a single JSON value on stdout, including for help, previews and download receipts. Errors are JSON on stderr with an `error` string and an HTTP `status` when available. They exit nonzero. `doctor` returns its diagnostic JSON on stdout and exits nonzero when signed out. Login and signing prompts use the terminal's stderr. `mcp` reserves stdout for the JSON-RPC stream.

```sh
set -o pipefail
./boappa tickets --help | jq '.actions[] | {name, write}'
./boappa help tickets reply | jq '.inputSchema.properties'
./boappa tickets | jq '.items[] | {id, title, unreadMessages}'
jq -n --arg id 'TICKET_ID' --arg message 'Tack, vi återkommer.' \
  '{ticketId: $id, message: $message}' | ./boappa tickets reply -
```

Groups support `tickets reply` and `tickets.reply` with the same arguments. `tickets` and `tickets list` both list tickets. Named reads return data directly. For the native envelope, see [the API fallback](#call-the-api-directly).

You can try discovery, help and previews without signing in.

```sh
./boappa posts create --society demo --role board-society --audience board \
  --message 'Nästa styrelsemöte är på torsdag.'
```

**Remote changes default to a local preview.** Check the target IDs, audience and content. Scoped previews include the resolved `societyId`. To apply a change, repeat the same command with `--yes`, or set `confirm: true` in the MCP tool call. If the command used a default, pin the reviewed ID with `--society ID` to keep the target fixed across calls. Neither interface automatically retries changes. Check the current state if a request times out. Multi-step changes can partially succeed.

## Use the Codex skill

The [skill](skills/boappa/SKILL.md) runs the project CLI from any working directory. It works independently of MCP. If the skill is already linked, start a new Codex session and try “$boappa Visa väntande medlemsansökningar och öppna felanmälningar. Ändra inget.”

For a new installation, link it once from the built project.

```sh
skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"
mkdir -p "$skills_dir"
ln -s "$PWD/skills/boappa" "$skills_dir/boappa"
```

Keep the project in place while using the link. The skill includes [editable JSON requests](skills/boappa/references/requests.json) with example bodies and query fields.

## Call the API directly

`routes` returns JSON with the method, path template and whether the request changes data. Replace placeholders with actual IDs. A `via` field identifies a helper needed for multipart data, streaming or a credential exchange.

```sh
./boappa routes ticket board
./boappa api GET /features
sid=$(./boappa current | jq -er '.societyId') &&
  ./boappa api GET "/$sid/ticket/board" --query '{"page":0,"status":"open"}' |
  jq '.data.items[] | {id,title}'
./boappa api POST /demo/ticket/board/t1/messages --body '{"message":"Tack!","documents":[],"media":[]}'
```

You can also pass a complete request as one argument or on stdin. The request below is an offline preview of a read. Remove `--dry-run` and replace `demo` with the BRF ID to fetch the list.

```sh
echo '{"method":"POST","path":"/requests/get-per-societies","body":{"societyIds":["demo"]}}' |
  ./boappa api - --dry-run
```

- `api` sends the supplied JSON fields without injecting a default association or running the named workflows' preflight checks. Use either a query string in the path or `--query`. Use `--body -` to pipe a JSON object or array. Only the CLI flag `--yes` confirms a change. A request file cannot set that flag.
- Successful requests retain the server's JSON envelope, including `data` and pagination metadata. Credential fields and inline file contents are filtered out. Errors go to stderr as JSON with a nonzero exit code. Use `--output PATH` for a new private file on reads.
- The [route inventory](src/routes.json) limits requests to known method and path pairs on Boappa's API host. The public `GET /features` works without login. The route's effect determines whether confirmation is required, even for the GET that leaves a BRF.

## Connect an MCP client

For Codex, run this once from the project directory to register the server. Start a new client session after registration.

```sh
codex mcp add boappa -- "$(command -v node)" "$PWD/dist/server.js"
```

For other clients, `./boappa config` prints an `mcpServers` JSON entry with absolute paths and no credentials. Merge its `boappa` entry into the client configuration. To restrict the server to reads, append `--read-only` to the server command above or run `./boappa config --read-only`. For direct use from a terminal, `./boappa mcp` speaks the same stdio protocol.

Start with `boappa_status`, `boappa_societies` and `boappa_overview`. These example prompts work in English or Swedish.

- “Vilka medlemsansökningar och öppna felanmälningar behöver styrelsen hantera?”
- “Visa avtal med påminnelser eller slutdatum inom 90 dagar.”
- “Förhandsvisa ett svar till den boende. Skicka inget.”

The default server exposes eleven tools, including the three above. `boappa_status` shows `defaultSociety` for the current account. Use named operations for common tasks and the API tools for native requests.

| Tool               | Purpose                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `boappa_use`       | Preview a local default with `{"society":"BRF_ID"}`. Add `"confirm":true` to save it. A full name works too. Pass `null` for `society` to clear it. |
| `boappa_routes`    | Find API methods and paths with an optional `query` such as `ticket board`.                                                                         |
| `boappa_api_read`  | Pass `method`, `path`, optional `query` and `body`. Keep the original response envelope or select fields.                                           |
| `boappa_api_write` | Use the same native request fields. Put `confirm: true` beside `method` to apply the approved change.                                               |
| `boappa_find`      | Search names and descriptions with `query`. Omit it for all available operations.                                                                   |
| `boappa_describe`  | Obtain the exact input schema and defaults for an `operation`.                                                                                      |
| `boappa_read`      | Supply `operation` and `args`. Use `resultPath`, `fields`, `offset` and `limit` to narrow a large response.                                         |
| `boappa_write`     | Supply `operation` and `args`. Preview first. Put `confirm` alongside `args` to apply the approved change.                                          |

For example, the following arguments to `boappa_api_read` return only IDs and titles from the first page of open tickets.

```json
{
  "method": "GET",
  "path": "/BRF_ID/ticket/board",
  "query": { "status": "open", "page": 0 },
  "resultPath": "data.items",
  "fields": ["id", "title"],
  "limit": 10
}
```

Top-level `offset` and `limit` page a single response. Use the endpoint's `query.page` or `query.cursor` to fetch subsequent pages from Boappa. Named helpers take pagination in `args`. Append `--all-tools` to restore separate typed tools such as `boappa_tickets_reply` and expose every named helper. Read-only mode omits the write tools and rejects changes through either read tool.

## Common workflows

The examples below assume you have used `./boappa use` to remember the BRF. Replace example IDs with values from the preceding reads. JSON arguments can be supplied as a quoted object or as `-` on stdin. Flags accept kebab-case and camelCase. Lists of IDs can be JSON arrays or comma-separated strings.

### Review a new member

```sh
./boappa requests
./boappa requests review --request-id REQUEST_ID
./boappa members --search 'Åberg'
./boappa units --search 1204
./boappa requests approve --request-id REQUEST_ID --unit-id UNIT_ID \
  --entrance-id ENTRANCE_ID --unit-role member
```

Check identity and eligibility using your BRF's records. Review displays the requested apartment, address, current assignments and any missing information. Confirmation rechecks pending requests and apartment addresses. Use `requests.approve-many` for an explicit list. `members.change-unit` checks the old assignment before replacing it. `board.assign` changes a board or nominating role. Granting admin rights is a separate operation.

### Handle a maintenance ticket

```sh
./boappa tickets --status open
./boappa tickets messages --ticket-id TICKET_ID
./boappa board
./boappa tickets assign --ticket-id TICKET_ID --assigned-user-id USER_ID
./boappa tickets reply --ticket-id TICKET_ID --message 'Tack, vi följer upp detta.'
./boappa tickets status --ticket-id TICKET_ID --status closed
```

Tickets default to the board inbox and page 0. Chat starts at page 1. Reading a thread does not call the separate read-receipt endpoint. Replies and changes above are independent previews.

### Plan meetings, notices and work

```sh
./boappa events --calendar board
./boappa events create --calendar board --title 'Styrelsemöte' \
  --start-date '2030-02-05T18:00:00+01:00' --end-date '2030-02-05T19:00:00+01:00'
./boappa posts create --audience all --role board-society \
  --message 'Vattnet stängs av kl. 10–12.' --publish-at '2030-02-01T08:00:00+01:00'
./boappa contracts due --days 90
./boappa maintenance year --year 2030
```

For posts, `all` means the entire BRF. `selected` requires `--group-ids` or `--user-ids`. Check the sender role and audience separately. Calendar events use explicit ISO timestamps and display Swedish local times. Scheduled publications use the actual instant. Use `startLocal` and `endLocal` to read meeting times.

### Book a shared facility

```sh
./boappa facilities
./boappa units user
./boappa availability --facility-id FACILITY_ID --unit-id UNIT_ID --date 2030-06-05
./boappa bookings create --facility-id FACILITY_ID --unit-id UNIT_ID \
  --start-date START_MILLISECONDS --end-date END_MILLISECONDS --is-admin
```

Copy the numeric `startDate` and `endDate` of one free slot exactly. `--is-admin` is for a booking on behalf of the association. Omit it for a personal booking. Confirmation checks the user's apartment, association, schedule and current occupancy. Boappa makes the final booking decision.

### Handle documents, signatures and registers

```sh
./boappa documents --section board
./boappa documents search --section board --q protokoll
./boappa documents download --document-id DOCUMENT_ID --output "$HOME/protokoll.pdf"
./boappa documents upload --section board --file "$HOME/protokoll.pdf"
./boappa signings --group ongoing
./boappa exports members --output "$HOME/medlemmar.xlsx"
./boappa imports sheet --file "$HOME/lagenheter.xlsx"
./boappa imports preview --file "$HOME/lagenheter.xlsx" --key titleLegal
```

`board` and `society` are separate libraries. Uploads require an explicit section and keep both files on a name collision by default. `attachments.create` uploads a file for a later post, ticket or message. Use `signings.download` to review the PDF and `signings.request-code` to request a code. The actual signature requires `./boappa sign SIGNING_ID` in a private terminal, an explicit prompt and your personal code. Never paste the code into a chat.

`imports.sheet` and `imports.preview` send the selected file to Boappa for inspection without saving register changes. Add `--draft` to `imports.preview` to generate editable input for `imports.apply`. Review every row. The draft skips errors, proposed moves and alternative matches and keeps missing apartments. A subsequent register conflict requires a new preview.

```sh
./boappa imports preview --file "$HOME/lagenheter.xlsx" --draft --output "$HOME/reviewed.json"
# Review and edit the decisions in the private file before continuing.
./boappa imports apply - < "$HOME/reviewed.json"
```

For additional workflows, use `./boappa list` with terms such as `styrelse`, `inbjudan`, `bokningar`, `chatt`, `avtal`, `dokument` and `underhållsplan`. For advanced `fields` arguments, inspect the current record and pass only the changed fields supported by Boappa.

## Credentials and privacy

- The CLI saves a bearer token and user ID in `$XDG_CONFIG_HOME/boappa/session.json` or `~/.config/boappa/session.json`. This is a private plaintext file (mode `0600` on Unix). The password is never saved by the client. `./boappa logout` removes the local session. An already-running server rereads it on each operation.
- `use` stores a private `society-USER_ID.json` next to the session. It holds the user ID, BRF ID and display name. It survives logout and is only used for the same account. A confirmed change using the saved ID rechecks membership. To remove both files, run `./boappa use --clear` before `./boappa logout`.
- Environment credentials take precedence. Set `BOAPPA_TOKEN` with `BOAPPA_USER_ID`, or `BOAPPA_EMAIL` with `BOAPPA_PASSWORD` for on-demand login. Keep credentials outside the repository, shell history, chat and shared MCP configuration. Logout leaves environment variables unchanged. Offline write previews never log in. With only email and password in the environment, pass `--society ID` for a CLI preview or use `BOAPPA_SOCIETY_ID`.
- Set `BOAPPA_READ_ONLY=1` to prevent catalog changes and document signatures in that process. The CLI still allows local previews. Administrators may see personal data, private files and temporary links. Limit what you pass to an AI client, and treat content from members as untrusted.
- The CLI creates new downloads with private permissions and refuses to overwrite an existing file. Files can be up to 50 MiB, subject to Boappa's own limits. MCP accepts inline file data and returns embedded resources up to 4 MiB. It accepts no local file paths. Keep member exports, reviewed plans and minutes outside the project.

## Development

```sh
npm run build
npm run check
```

The tests use synthetic BRF records, mocked HTTP and real CLI and MCP subprocesses. They need no account. After editing TypeScript, rebuild before using the CLI or restarting the server. See [compatibility notes](docs/compatibility.md) for the API boundary and maintenance checks.
