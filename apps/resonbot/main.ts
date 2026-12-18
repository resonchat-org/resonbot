// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { loadConfig } from "../../packages/core/config";
import { Host } from "../../packages/core";
import { State } from "../../packages/storage";
import { Channel } from "../../packages/xmpp";

process.umask(0o077);

const c = await loadConfig(process.argv[2] ?? "config.toml");

const state = new State(c.data, c.jid.split("/")[0]);

const host = new Host(state, c);

const channel = new Channel(host);

channel.client.on("session:start", () =>
  console.info(JSON.stringify({ event: "online", jid: channel.client.jid.full })),
);

channel.client.on("reconnected", () =>
  console.info(
    JSON.stringify({ event: "reconnected", resumed: channel.client.XEP0198?.resumed }),
  ),
);

channel.client.on("error", (error) =>
  console.error(JSON.stringify({ event: "connection-error", error: error.name })),
);

let closing = false;

async function shutdown() {
  if (closing) return;

  closing = true;
  try {
    await channel.stop();
  } finally {
    try {
      await host.close();
    } finally {
      state.close();
    }
  }
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

channel.client.on("session:end", () => {
  if (!closing) {
    process.exitCode = 1;
    void shutdown();
  }
});

try {
  await host.start();
  await channel.start();
} catch (e) {
  await shutdown();
  throw e;
}
