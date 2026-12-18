# ResonBot

ResonBot is an XMPP bot host for Bun. It runs trusted TypeScript plugins and uses
[XEP-0050](https://xmpp.org/extensions/xep-0050.html) for remote administration. Plugins
can use Pi Agent Core, Pi AI, conversation memory, document search, and decision models.
These Agent capabilities live in [the core](packages/agent/index.ts) and share the host
lifecycle. The [translation and antispam plugins](plugins/README.md) load from the
top-level `plugins` list in the configuration file. Both start disabled in each room.

## Run locally

Install Bun 1.4.5, pnpm 12.4.2, and Node.js 24. Node.js builds and tests the xmppts
submodule. The bot runs on Bun.

On a fresh checkout, initialize the submodules and build the application.

```sh
git submodule update --init --recursive
pnpm install --frozen-lockfile
pnpm run build
cp config.example.toml config.toml
```

Set `jid` to the bot's JID and `owners` to a nonempty array of bare JIDs in
`config.toml`. Set `XMPP_PASSWORD` in the environment, then run `pnpm start`. To use a
different config file, run `bun dist/main.js /path/to/config.toml`.

Verify the connection by running **System status** on the bot's full JID from an owner
account. See [remote administration](docs/operations.md#remote-administration) for
command discovery. Enable a loaded workflow in a room to start processing chat.

## Documentation

| Goal                            | Guide                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------- |
| Configure and operate a bot     | [Operations](docs/operations.md) · [Example configuration](config.example.toml) |
| Understand ownership and access | [Authorization](docs/authorization.md)                                          |
| Write a business workflow       | [Plugin development](docs/plugins.md)                                           |
| Change or test the host         | [Repository guide](docs/development.md)                                         |
