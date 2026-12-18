# Repository guide

Start with the [local build](../README.md#run-locally). For business workflows, see
[Plugin development](plugins.md).

## Code map

[The application entry point](../apps/resonbot/main.ts) opens the account database,
starts the plugin host, then connects the XMPP channel. On shutdown it stops delivery
before closing plugins, agent services and storage.

| Package                         | Responsibility                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [core](../packages/core/)       | Configuration, plugin lifecycle and event dispatch                                                              |
| [xmpp](../packages/xmpp/)       | Transport, stream recovery, room membership and PQ-OMEMO2                                                       |
| [control](../packages/control/) | [Identity resolution](../packages/control/identity.ts) and [XEP-0050 commands](../packages/control/commands.ts) |
| [agent](../packages/agent/)     | Pi requests, tool budgets, decisions, memory and knowledge retrieval                                            |
| [storage](../packages/storage/) | Account state, durable inbox, audit records and full-text search                                                |

For changes to identity or resource access, see
[Extending the authorization model](authorization.md#extending-the-model).

## Development workflow

For development, run `pnpm dev` after the first build. Run `pnpm format` to apply
Prettier and `pnpm format:check` to check formatting without writing files. Both
commands exclude upstream code in `vendor/`.

The xmppts fork lives in a Git submodule. Preserve local edits before updating it. When
releasing changes to the fork, publish its commit before updating the parent
repository's submodule pointer.

## Verify a build

```sh
pnpm format:check
pnpm run check
pnpm test
pnpm run test:vendor
pnpm bench
```

The default suite covers command sessions, identity changes, request replay, tool
budgets, plugin shutdown, incremental indexing, and context isolation. Network tests are
opt-in. The upstream suite includes a public DNS lookup.

Set `BENCH_N` to change the synthetic workload. The benchmark measures parsing, inbox
and batch writes, indexing, event loop delay, search latency, memory use, and simulated
Pi calls. Hardware affects the results.

### Live XMPP tests

Use an isolated Prosody instance. The tests create a room and interrupt active sessions.

1. Create `robot@localhost` and `owner@localhost` with the same test password.
2. Enable disco, ping, smacks, and MUC. Use `localhost` as the host and `muc.localhost`
   as the room component. Enable public occupant JIDs and unlocked rooms for the room
   identity test.
3. Bind STARTTLS to port 15222 and Direct TLS to port 15223 on loopback only. Include
   `localhost` in the certificate's subject alternative names.
4. Build the application and run the suite with the test credentials.

```sh
NODE_EXTRA_CA_CERTS=/path/to/test-ca.pem RB_LIVE_PASSWORD=fixture-only pnpm test
```

For the encrypted room test, also enable PEP. The room settings are
`muc_room_default_public_jids = true` and `muc_room_locking = false`. Run
`pnpm run build:pq`, then add `RB_LIVE_PQ=1` to the test environment. Use disposable
accounts because this test publishes device lists and bundles.

The suite also starts a loopback HTTP server for Pi and TypeSafe client tests. It uses
fixture model responses and sample LightRAG results. Verify the actual providers and
graph workspace separately before deploying.
