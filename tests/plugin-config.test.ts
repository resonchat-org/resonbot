// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Host } from "../packages/core";
import { loadConfig } from "../packages/core/config";
import { State } from "../packages/storage";

function fixture() {
  const dir = mkdtempSync("/tmp/reson-config-");
  const state = new State(dir, "bot@test");
  const file = dir + "/config.toml";
  const hosts: Host[] = [];
  onTestFinished(async () => {
    for (const host of hosts) await host.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function create(plugins?: string[]) {
    await Bun.write(
      file,
      `jid = "bot@test"
owners = ["admin@test"]
${plugins ? "plugins = " + JSON.stringify(plugins) : ""}
[pq]
plugins = ["base"]
`,
    );
    const host = new Host(state, await loadConfig(file));
    hosts.push(host);
    return host;
  }
  return { dir, state, create };
}

test("only startup configuration loads modules, independent of legacy switches and PQ permissions", async () => {
  const { dir, state, create } = fixture();
  state.scope("enabled").set("base", false);
  state.scope("enabled").set("unused", true);
  await Bun.write(dir + "/unused.ts", 'throw Error("unlisted module loaded");');
  await Bun.write(
    dir + "/base.ts",
    'export default {id:"base",setup(ctx){ctx.services.register("value",42)}}',
  );
  await Bun.write(
    dir + "/dependent.ts",
    'export default {id:"dependent",dependencies:["base"],setup(ctx){ctx.services.register("answer",ctx.services.get("value"))}}',
  );
  const host = await create(["./dependent.ts", dir + "/base.ts"]);
  await host.start();
  expect([...host.active.keys()]).toEqual(["base", "dependent"]);
  expect(host.services.get("answer")).toBe(42);
  const next = await create([]);
  await expect(host.start()).rejects.toThrow("already started");
  expect(host.active.size).toBe(2);
  await host.close();
  await next.start();
  expect(next.active.size).toBe(0);
  await next.close();
  const empty = await create();
  await empty.start();
  expect(empty.plugins.size).toBe(0);
});

test("invalid plugin configurations abort startup and clean up partial setup", async () => {
  const { dir, create } = fixture();
  await Bun.write(
    dir + "/a.ts",
    'export default {id:"a",setup(ctx){ctx.services.register("a",1)}}',
  );
  await Bun.write(dir + "/bad.ts", 'export default {id:"bad"}');
  await Bun.write(
    dir + "/cycle.ts",
    'export default {id:"cycle",dependencies:["cycle"],setup(){}}',
  );
  await Bun.write(
    dir + "/fail.ts",
    'export default {id:"fail",dependencies:["a"],setup(ctx){ctx.feature("fail");throw Error("setup failed")}}',
  );
  for (const paths of [
    ["missing.ts"],
    ["bad.ts"],
    ["a.ts", "./a.ts"],
    ["cycle.ts"],
    ["fail.ts"],
    ["a.ts", "fail.ts"],
  ]) {
    const host = await create(paths);
    await expect(host.start()).rejects.toThrow();
    expect(host.active.size).toBe(0);
    expect(host.services.size).toBe(0);
    expect(host.features.size).toBe(0);
  }
});

test("cleanup failures do not mask startup errors or strand listeners", async () => {
  const { dir, create, state } = fixture();
  await Bun.write(
    dir + "/broken.ts",
    `export default {
    id:"broken",
    setup(ctx){
      this.storage=ctx.storage;
      ctx.events.on("message",()=>{});
      ctx.feature("test");
      throw Error("setup failed");
    },
    stop(){this.storage.set("stopped",true)}
  }`,
  );
  const host = await create(["broken.ts"]);
  host.advertise = (_, on) => {
    if (!on) throw Error("cleanup failed");
  };
  await expect(host.start()).rejects.toThrow(AggregateError);
  expect(host.listeners.size).toBe(0);
  expect(host.features.size).toBe(0);
  expect(state.scope("plugin/broken").get("stopped")).toBe(true);
});
