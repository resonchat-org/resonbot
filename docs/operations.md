# Operations

[Deployment](#deployment) · [Remote administration](#remote-administration) ·
[Agent setup](#agent-setup) · [Encrypted rooms](#pq-omemo2) ·
[Recovery](#recovery-and-delivery)

## Deployment

Follow the [local setup](../README.md#run-locally) and edit the
[example configuration](../config.example.toml). Change service URLs and credentials
locally and restart the bot.

The build uses Node.js 24 for xmppts and Bun for the application. The runtime image only
needs Bun. Give each instance its own writable data directory. SQLite files, write-ahead
logs, backups, and logs may contain message data. Limit access to the service account.
The databases are unencrypted by default.

Set the top-level `plugins` array to trusted local module paths. Relative paths resolve
from the directory containing the configuration file. In the runtime image the bundled
modules are under `/app/plugins/`. A configuration mounted elsewhere can use absolute
paths. Omit the list or set it to `[]` to load no business plugins. Restart after edits.
The global list is read only at startup. Legacy database switches are ignored. **System
status** lists loaded plugin IDs. The separate `[pq].plugins` list controls which loaded
IDs may receive decrypted messages.

## Remote administration

See [Authorization](authorization.md) for representative roles and resource ownership.

Set `owners` in the local configuration and restart after changes. Use `admins` to add
or remove administrators at runtime. Send commands from a direct account. For room
operations, the bot must be able to verify your real JID in the room.

### Run a command

Use XEP-0030 to query the `http://jabber.org/protocol/commands` node at the bot's online
**full JID**.

For changes, start the command with `execute`, submit the XEP-0004 form with `next`,
review the values, and send `complete`. Use `prev` to revise the form or `cancel` to
discard it. Keep the same client resource and `sessionid` throughout the exchange.

Every built-in node starts with `urn:resonbot:`.

| Node suffix | Command                      | Inputs                                                              |
| ----------- | ---------------------------- | ------------------------------------------------------------------- |
| `status`    | System status                | No inputs                                                           |
| `rooms`     | Manage rooms                 | `jid`, `nick`, and an action (`join`, `leave`, `auto`, or `manual`) |
| `admins`    | Manage bot administrators    | Bare user `jid` and `add` or `remove` (bot owners only)             |
| `models`    | Configure models             | `allocate` for the provider, `select` for the recipient             |
| `delegates` | Manage my delegates          | Bare user `jid` and `reader`, `editor` or `remove`                  |
| `contexts`  | Manage room contexts         | Host room `host`, participating room `jid` and action               |
| `knowledge` | Manage knowledge collections | One collection name in `collections` and an action                  |

For the bundled [room plugins](../plugins/README.md), discover the commands named
`translate — <room JID>` and `antispam — <room JID>`. Each opens that room's settings.

## Agent setup

Use a bare JID in `conversation` for the resource recipient. The bot recognizes its own
JID, known rooms and individual users. Register a room through the bot's room settings
before allocating resources.

### Allocate and select models

1. A bot operator chooses `allocate` in **Configure models**. Enter the recipient,
   comma-separated lists in `models` and `tools`, and an optional `decision` service.
   This replaces the available set for that recipient. Submit empty lists and no
   decision service to withdraw all resources.
2. The recipient chooses `select` with the same recipient JID, a `plugin` ID and a
   subset of the available resources. Set `model` for the default or use the first
   selected model. A room owner or admin selects on behalf of a room.

Optional `concurrency` and `dailyTokens` limits apply across the recipient's plugins.
Usage resets at midnight UTC. Provider-reported usage is charged after each model
response. The request that reaches the threshold and concurrent requests already in
progress can exceed it. Decisions and external service costs are outside this counter.

### Share a room context

In **Manage room contexts** use the same pair of room JIDs at every step.

1. The host room's MUC owner enters its JID in `host` and a guest room JID in `jid`,
   then chooses `invite`. Use `cancel` to withdraw an invitation.
2. The guest room's MUC owner chooses `accept` or `decline`.
3. The guest owner may `leave`. The host owner may `remove` a guest.

**Accepting exposes the host's existing history to the guest.** Check the
[context sharing rules](authorization.md#objects-and-authorization) before confirming.

### Manage a personal collection

Set `owner` to a user bare JID for each local or graph collection. Use **Manage my
delegates** to set `reader`, `editor` or `remove` for a user.

1. In **Manage knowledge collections**, choose `share` and enter the collection name and
   recipient JID. Skip this step for the owner's personal account.
2. From the recipient side, choose `bind` with the same collection and recipient plus
   the plugin ID.
3. Use `unbind` to stop use by one plugin or `revoke` to withdraw the share.

### Edit a local document

In **Manage knowledge collections**, choose `list` for indexed paths or `read` with a
`document` path. To change a source file, choose `edit`, submit the path with `next`,
then submit the multiline document with `complete`. The bot checks write access and the
source hash again and updates the search index immediately. Reopen the editor if the
file has changed. Run `sync` to reconcile the index after a crash.

LightRAG manages graph documents externally. Use a dedicated directory per local
collection. Remote edits replace the original file. The form supports regular UTF-8
Markdown, text and glossary files up to 32 KiB. For larger files, edit locally and sync.
Command forms travel over ordinary XMPP and may remain in the bot's temporary response
cache. Keep sensitive documents out of these forms.

### Index a local collection

Local collections accept Markdown, plain text, and JSON glossaries. A glossary can
contain language-specific entries and names shared across languages.

```json
{
  "key": { "en": "key", "fr": "clé" },
  "ResonBot": "ResonBot"
}
```

Define the collection in the config file. In **Manage knowledge collections**, run
`sync` to index the directory, then follow the sharing and binding steps above.

### Agent trust

[Authorization](authorization.md) determines which resources a workflow can use. The
host then applies the following limits to each event.

| Input                                | Agent services  | Readable data               | Memory writes and replies        |
| ------------------------------------ | --------------- | --------------------------- | -------------------------------- |
| Public (ordinary message)            | Local or remote | Public                      | Public context, ordinary reply   |
| Private (verified PQ-OMEMO2 message) | Local only      | Public and matching private | Private context, encrypted reply |

Set `locality = "local"` on each trusted model, decision endpoint or LightRAG service in
[the local configuration](../config.example.toml). Omitted locality means remote, even
for loopback URLs. A local model requires an explicit `baseUrl`. Include any upstream
models, embeddings, proxies and logging destinations when deciding whether a service
stays local. The bot trusts local disk and logs.

Private requests skip remote tools, graph endpoints and decision calls. If the default
model is remote, the first selected local model is used. Explicit remote requests and
requests without an eligible model fail. Set `trust = "private"` on a collection to
exclude it from public agent retrieval. Collections default to `public`. This setting
does not protect [command forms](#edit-a-local-document).

Within each shared context and plugin, private history, notes and summaries are keyed by
the exact set of eligible reply JIDs. A different recipient set cannot reuse them.
Private tasks can read public memory but only modify or summarize their own private
entries. Both levels persist locally.

## PQ-OMEMO2

Optional PQ-OMEMO2 support requires a Rust shared library, a non-anonymous room, and
explicit plugin access. It is disabled by default. The
[TypeScript binding](../vendor/pq-omemo-2/ts/BUILDING.md) also works independently of
the bot.

For a source checkout, install rustup and protoc, then run these commands from the
repository root. Cargo uses the toolchain pinned in the PQ submodule. Docker builds the
library automatically.

```sh
pnpm run build:pq
pnpm run test:pq
```

Set `[pq].enabled = true` and list the installed plugin IDs allowed to read decrypted
messages in `[pq].plugins`. Set `pq = true` in each permitted `[[rooms]]` entry. Restart
the bot. The TypeScript package loads its own native library relative to the module.
Leave `[pq].library` unset unless you supply a custom build of the TypeScript bridge.
The override must point to a Node-API addon with a `.node` extension.

The server must support PEP with open device lists and multiple bundle items. The bot
requires a non-anonymous MUC and a current real JID for the sender. After a room privacy
change, leave and rejoin to repeat discovery. Check the `pq` audit entries if
publication or discovery fails. The bot never retries an encrypted reply in plaintext.
Ordinary plaintext room messages are still accepted.

The bot trusts identities on first use and pins them locally. First contact is not
independently verified. Protect the SQLite database and backups as private keys. Run one
writer per account and keep its data directory across restarts. This release creates a
fresh device for a new database and does not import the Go bot's keys. Remove retired
devices using a trusted client. Avoid restoring stale ratchet state.

## Recovery and delivery

- The TOML room list seeds the database. On subsequent logins, the bot uses the stored
  auto-join settings. After a crash, the bot attempts to resume the stream within the
  server's recovery window. A clean shutdown logs out.
- The bot remembers stable message IDs for seven days and assigns local IDs when the
  sender omits them. It saves pending messages with the inbound stream cursor. Handlers
  should make external writes idempotent. The bot records handler failures in the audit
  log.
- IQ response caching and multi-step commands default to five minutes. Start a new
  command after expiration. SQLite commits and remote actions cannot be atomic across a
  crash.
- History replays, encrypted direct messages and unsupported encryption are ignored.
