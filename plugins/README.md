# Room plugins

[Translation](translate.ts) and [antispam](antispam.ts) load independently. Both start
with every room disabled.

## Control and permissions

List trusted local files at the top level of `config.toml`, before any table headers.

```toml
plugins = ["./plugins/translate.ts", "./plugins/antispam.ts"]
```

Remove a path to omit that plugin or set `plugins = []` to omit both. Relative paths
start at the configuration file's directory. Restart the process to apply changes. Saved
room settings persist across restarts. XMPP commands cannot load or unload plugins. The
separate `[pq].plugins` setting takes plugin IDs for private message access.

A room Owner or Admin opens **translate — room@service** or **antispam — room@service**
as a direct XEP-0050 command to the bot. The bot must be able to match the account to a
live occupant. Bot management rights alone and the temporary moderator role grant no
room configuration rights. Edit the JSON form, review the resulting settings and
confirm. Submitting a partial object resets omitted fields to defaults. Set `enabled` to
`false` to stop just this room. Settings persist per bot, plugin and room.

## translate

1. [Allocate and select a model](../docs/operations.md#allocate-and-select-models) for
   the room using plugin ID `translate`. Use a model that can return JSON.
2. Check who can receive the conversation through model requests and shared memory.
3. Submit settings such as the following in the room command.

```json
{
  "enabled": true,
  "from": "auto",
  "to": ["zh-CN", "ja", "en"],
  "priority": 3,
  "contextChars": 2000,
  "summaryBatch": 20,
  "lookup": true
}
```

The plugin uses the agent's selected model, budgets and provider credentials. The old
provider-specific configuration and direct DeepL API are unsupported. It translates one
target at a time, skips matching primary languages and sends peertrans replies with
priority 0–9. Existing translations and messages without a parent ID are ignored.

`contextChars` defaults to zero. Positive values persist originals, nicknames and
message references in agent memory and include up to that many characters of prior
context. [Room context sharing](../docs/operations.md#share-a-room-context) applies.
Turning context off leaves stored entries intact. `summaryBatch` defaults to zero. With
context enabled, set it to 1–50 to request a summary once that many new entries have
accumulated. Summaries consume the room's model quota.

`lookup` defaults to false. Enable it for one optional agent lookup using authorized
`glossary_lookup`, `knowledge_search` or, with context enabled, `memory_search`.
Allocate and select the tools and bind any
[shared collections](../docs/operations.md#manage-a-personal-collection) to `translate`.
Only original messages and agent summaries enter history.

## antispam

```json
{
  "enabled": true,
  "maxFreqCount": 3,
  "sendInterval": 0.6,
  "maxTypingSpeed": 8,
  "resetLimit": 60,
  "maxRepeatCount": 3,
  "minEditSpeed": 0.6,
  "repeatRatio": 20,
  "banNicks": ["Spammer"],
  "cleanCache": 3600,
  "retract": true,
  "reason": "Spam",
  "announceBan": false,
  "banAllRooms": false,
  "acceptBansFrom": []
}
```

Give the bot the MUC rights needed for bans and moderation. Checks use the live bare JID
in each room. Missing or conflicting affiliations and room Owners and Admins are exempt.
A nickname or account localpart containing a listed substring can trigger an immediate
ban. The same applies when characters per distinct character exceed `repeatRatio`.

Rapid sends and similar consecutive texts warn one violation before the configured
limit. Times are seconds, typing speed is characters per second, and `minEditSpeed` is
the maximum normalized edit distance. Zero disables similarity checks. Above 2048 UTF-16
units only exact repeats match. Customize `tooFastWarning`, `repeatWarning` and `banLog`
with `%v` for the nickname and a second `%v` for the JID in the ban log. Announcing a
ban may disclose the user's JID.

A ban verdict stops subsequent handlers, including translation. Retraction uses only
room-issued stanza IDs. Cross-room bans require `banAllRooms` at the source and the
source room JID in the enabled target's `acceptBansFrom`. The user must also be a
verified ordinary occupant in the target. Only trust rooms whose moderation decisions
you accept.

## Encrypted messages

Follow the [PQ setup](../docs/operations.md) and add each permitted plugin ID
independently to `pq.plugins`. Translation uses eligible local models and the agent's
audience-scoped private memory. The body and translation extensions stay encrypted. The
outer stanza carries reply and fallback metadata. Private spam checks use separate
counters per audience. They can warn privately and suppress processing without publicly
banning, retracting or announcing based on private content.
