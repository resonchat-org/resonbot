# Plugin development

[Register a plugin](#register-a-plugin) · [Handle events](#handle-events) ·
[Add commands](#add-commands) · [Use agent services](#use-agent-services)

## Register a plugin

Export a single `Plugin` as the module's default export. Add the local file path to the
top-level `plugins` array in the bot configuration and restart. Relative paths resolve
from the configuration file's directory. A new module needs no changes to the
application or core. Plugins share the host process and its OS permissions. Only list
files you trust and protect their imported dependencies too.

Missing files, invalid exports, duplicate or reserved IDs, and missing or cyclic
dependencies fail startup. The host never searches a directory for plugins.

Use `dependencies` for other business plugins only. The host initializes Pi, memory,
knowledge retrieval and decision models before starting any plugin. Access them through
`event.agent`. They are available even when the business plugin list is empty.

Register capabilities in `setup`, start background work in `start`, and release
resources in `stop`. Avoid starting tasks in constructors. The host starts dependencies
first and stops them last.

Each plugin has separate `config` and `storage` namespaces. Validate your own
configuration fields. Use `ctx.scheduler.schedule(ms, callback, repeat)` to schedule
work. It returns a cancellation function.

Shutting down the host removes its listeners, tools, services, and commands. It also
cancels timers and agent tasks. Close any other resources in the plugin.

## Handle events

Save the following example as `plugins/example.ts`. With a configuration file in the
repository root, set `plugins = ["./plugins/example.ts"]`.

This example sends the current message, recent history, and a glossary match to a model.
Enable it only where the conversation participants allow such sharing. It is not
installed by default.

```ts
import type { Plugin } from "../packages/core";

const example: Plugin = {
  id: "example",
  setup(ctx) {
    ctx.events.on("message", async (event) => {
      if (event.pq || !event.body || !event.body.startsWith("demo ")) return;

      if (!event.execution) return;
      const { memory, knowledge } = event.agent;
      const term = knowledge.lookup(event.body.slice(5));

      const result = await event.agent.run({
        policy: "OneLookup",
        tools: ["knowledge_search"],
        prompt: JSON.stringify({
          history: memory.assemble(500),
          term,
          input: event.body,
        }),
      });

      await event.reply(result.text);
    });
  },
};

export default example;
```

Follow [Agent setup](operations.md#agent-setup) to bind a model, the `knowledge_search`
tool and a collection for the target conversation.

### Encrypted room events

Only IDs listed in `pq.plugins` receive decrypted messages. The host supplies
`event.body`, a sanitized message in `event.xml`, and `event.pq` containing the sender's
bare JID, device ID and classical fingerprint. The fingerprint alone does not establish
the sender's identity. The plugin runs in the same trusted process.

Use `await event.reply(text)` so encryption and delivery errors reach the handler.
Replies target the author and current occupants addressed by the parent message, plus
the bot's other eligible devices. If authorization changes or a recipient cannot be
reached securely, the reply fails. Never fall back to sending cleartext. See
[agent trust](operations.md#agent-trust) for model and storage rules.

Use `event.execution.trust` inside the handler. Trusted plugins must keep private data
and derived results within that execution's audience, including when using their own
storage, network clients or services. The host cannot police arbitrary in-process code.

## Add commands

Register commands in `setup(ctx)` with a fixed subject and an access check. Use
`ctx.bot` for the local Bot. The handler receives the actor as its second argument. See
[Authorization](authorization.md#subjects-and-representatives) for the relation checks.

```ts
const room = { type: "room" as const, jid: "dev@muc.example.org" };
ctx.commands.register({
  node: "urn:resonbot:example:room-status",
  name: "Room status",
  subject: room,
  access: "admin",
  run: (_request, actor) => ({ note: actor.of(room).relation }),
});
```

Set `access` to `"owner"` for `actor.isOwner(subject)`, `"admin"` for
`actor.canManage(subject)`, or a synchronous `(actor, subject) => boolean`. Check any
additional form targets before acting. Use `event.actor` directly in event handlers.
Never reconstruct a direct identity from a nickname or room-reported JID.

## Use agent services

### Conversations and memory

Check `event.execution` before accessing `event.agent`. Skip agent work when the host
cannot establish an [execution subject](authorization.md#execution), including private
occupant messages. Await all calls inside the handler. The agent handle expires on
return or plugin shutdown.

Use `event.agent.memory.append` for history, `event.agent.memory.note` for notes, and
`event.agent.compact(instructions)` for on-demand summaries. Summaries track their
source range. Removing source entries invalidates summaries.

The host does not automatically add messages or model outputs to long-term memory. Check
who shares the context before writing. Keep tool output, private reasoning, restricted
documents, and text derived from those sources out of shared memory. Passing
`{ restricted: true }` to `append` rejects the write.

### Knowledge access

Use `event.agent.knowledge.search(query)`, `get(collection, id)` and
`lookup(term, language)` for the current workflow.

A worker synchronizes local directories, updating each file in a transaction. Markdown
and text chunks use UTF-16 offsets. JSON glossaries use exact keys. LightRAG manages its
own index and workspace. Configure a separate endpoint for each external collection.

### Models and tools

| Policy      | Model requests | Tool rounds | Tool calls |
| ----------- | -------------: | ----------: | ---------: |
| `Direct`    |              1 |           0 |          0 |
| `OneLookup` |              2 |           1 |          1 |
| `Agent`     |              8 |           4 |          8 |

`Direct` uses Pi AI. Tool-enabled tasks use Pi Agent Core. Explicitly request the tools
your task needs. The host exposes only authorized tools.

Tasks default to 60 seconds, 2,048 output tokens, and 4,096 bytes of text per tool
result. Use `limits` to lower these ceilings. Tools should honor `AbortSignal`. Local
counters exclude calls and charges internal to external services.

Call `event.agent.decision(state, questions)` to get a lazy decision function. Calls
share one promise for that task. Missing configuration or a service failure yields an
empty result. Pass the answers, authorized candidates, and rules to
`event.agent.select`. Low-confidence answers keep the candidates available. The workflow
decides how to use routing and retrieval suggestions.

Register a Pi `AgentTool` factory with `ctx.tools.register(name, scope => tool)`. Tools
default to remote. Pass `"local"` as the third argument only if all processing stays
local. The factory receives `scope.trust` and the filtered `scope.collections()`.

## Room workflows

See the [bundled plugins](../plugins/README.md) for room settings and permissions. Use
`ctx.onRoom` to register a fixed-subject command for each known room and for rooms added
at runtime. Use `ctx.feature` to advertise a discovery feature for the plugin's
lifetime.

Pass `true` as the third argument to `ctx.events.on` to run a filter before ordinary
listeners regardless of module order. Calling `event.stopPropagation()` skips remaining
listeners for that event. For durable messages, `event.receivedAt` gives the original
enqueue time in milliseconds.
