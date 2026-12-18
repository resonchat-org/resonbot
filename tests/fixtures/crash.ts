// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { State } from "../../packages/storage";
import { config } from "../../packages/core/config";
import { Host } from "../../packages/core";
import { Channel } from "../../packages/xmpp";

const cfg = config.parse({
  jid: "robot@localhost/crash",
  owners: ["owner@localhost"],
  host: "127.0.0.1",
  port: 15222,
  passwordEnv: "RB_LIVE_PASSWORD",
  data: process.argv[2],
});

const state = new State(cfg.data, "robot@localhost");

const channel = new Channel(new Host(state, cfg));

await channel.start();

for (let i = 0; i < 100; i++) {
  if (state.stream(() => {}).load()?.previd) {
    await Bun.sleep(100);
    process.exit(42);
  }
  await Bun.sleep(50);
}

process.exit(2);
