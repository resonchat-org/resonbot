// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Parser } from "xmppts/lib/ltx/index";
import { Runtime, lookupTool } from "../packages/agent";
import { FixtureHost } from "./fixtures/host";
import { config } from "../packages/core/config";
import { State } from "../packages/storage";
import { fake, models } from "./fixtures/agent";

const room = "test@muc";
const owner = "alice@host";
const recipients = [owner, "bob@host"];

async function fixture() {
  const dir = mkdtempSync("/tmp/rb-trust-");
  const cfg = config.parse({
    jid: "bot@host",
    owners: [owner],
    data: dir,
    pq: { enabled: true, plugins: ["test"] },
    models: {
      cloud: models.local,
      local: {
        provider: "openai-compatible",
        model: "test",
        baseUrl: "http://localhost/v1",
        locality: "local",
      },
    },
    decisions: { cloud: { url: "http://localhost", model: "laya" } },
    collections: { secret: { type: "local", dir, owner, trust: "private" } },
  });
  const state = new State(dir, cfg.jid);
  state.scope("rooms").set(room, { jid: room });
  const record: string[][] = [];
  const host = new FixtureHost(state, cfg, new Runtime(cfg.models, fake(0, record)));
  onTestFinished(async () => {
    await host.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  host.identity.occupants = (jid) =>
    jid !== room
      ? undefined
      : new Map([[room + "/alice", { jid: owner, affiliation: "owner" }]]);
  const actor = host.identity.direct(owner);
  const principal = host.identity.subject(room);
  const events: string[] = [];
  const factories: string[] = [];
  host.fixtures.push({
    id: "test",
    setup(ctx) {
      for (const name of ["external", "internal"]) {
        ctx.tools.register(
          name,
          () => {
            factories.push(name);
            return lookupTool(name, name, {}, [], () => 1);
          },
          name === "internal" ? "local" : undefined,
        );
      }
      ctx.events.on("message", (e) => {
        events.push(e.execution!.trust);
        e.agent.memory.note(e.body!);
      });
    },
  });
  await host.start();
  const selection = {
    model: "cloud",
    models: ["cloud", "local"],
    tools: ["internal", "external", "memory_search"],
    decision: "cloud",
  };
  const core = host.agent;
  core.models.allocate(actor, principal, selection);
  core.models.select(actor, "test", principal, selection);
  core.collections.share(actor, "secret", principal, true);
  core.collections.bind(actor, "test", principal, "secret", true);
  const agent = (to?: string[]) =>
    host.agent.forExecution(
      "test",
      {
        actor,
        principal,
        audience: principal,
        ...(to
          ? { trust: "private" as const, recipients: to }
          : { trust: "public" as const }),
      },
      new AbortController().signal,
    );
  return { dir, host, agent, events, record, factories, actor, principal, selection };
}

test("PQ execution persists only to the matching audience, including summaries", async () => {
  const { host, agent, events, dir } = await fixture();
  for (const encrypted of [false, true]) {
    await host.dispatch({
      type: "message",
      room: true,
      conversation: room,
      from: room + "/alice",
      id: String(encrypted),
      body: encrypted ? "secret note" : "public note",
      xml: Parser.parse("<message/>"),
      reply: () => {},
      pq: encrypted
        ? { sender: owner, recipients, deviceId: 1, fingerprint: "abc" }
        : undefined,
    });
  }
  expect(events).toEqual(["public", "private"]);
  const pub = agent().memory;
  const pubId = pub.search("public")[0].id;
  const priv = agent(recipients);
  expect(priv.memory.get(pubId)?.body).toBe("public note");
  expect(priv.memory.remove(pubId)).toBe(0);
  expect(() => priv.memory.note("replace", pubId)).toThrow();
  const note = priv.memory.search("secret")[0].id;
  const id = priv.memory.append({ role: "user", content: "秘密 secret", timestamp: 1 });
  expect(priv.memory.assemble()).toContain("秘密");
  await priv.compact("summarize");
  expect(priv.memory.assemble()).toContain("ok");
  await host.close();
  await host.start();
  for (const to of [undefined, [owner], [...recipients, "eve@host"]]) {
    const m = agent(to).memory;
    expect(m.get(note)).toBeUndefined();
    expect(m.remove(id)).toBe(0);
    expect(m.page()).toEqual([]);
    expect(m.search("秘密")).toEqual([]);
    expect(m.search("secret")).toEqual([]);
    expect(m.assemble()).toBe("");
  }
  const restored = agent([...recipients].reverse()).memory;
  expect(restored.get(note)?.body).toBe("secret note");
  expect(restored.page()[0].id).toBe(id);
  expect(restored.assemble()).toBe("ok");
  await Bun.write(dir + "/terms.json", JSON.stringify({ key: { en: "Key" } }));
  await Bun.write(dir + "/doc.md", "hidden document");
  await host.agent.knowledge.sync("secret");
  const k = agent(recipients).knowledge;
  const hits = (await k.search("hidden")) as { id: number }[];
  expect(k.lookup("key", "en")).toHaveLength(1);
  expect(k.get("secret", hits[0].id)?.body).toContain("hidden");
  const publicKB = agent().knowledge;
  expect(publicKB.lookup("key", "en")).toEqual([]);
  expect(await publicKB.search("hidden")).toEqual([]);
  expect(() => publicKB.get("secret", hits[0].id)).toThrow();
});

test("private tasks skip remote decisions and tools and never fall back to cloud", async () => {
  const { host, agent, record, factories, actor, principal, selection } =
    await fixture();
  const p = agent(recipients);
  expect(await p.decision("secret", {})()).toEqual({});
  expect(host.agent.decisions.stats.requests).toBe(0);
  await expect(p.run({ prompt: "secret", model: "cloud" })).rejects.toThrow();
  expect(record).toHaveLength(0);
  const task = { prompt: "test", policy: "Agent" as const, tools: selection.tools };
  await p.run(task);
  expect(factories).toEqual(["internal"]);
  expect(record[0]).toEqual(["internal", "memory_search"]);
  host.agent.models.allocate(actor, principal, { ...selection, models: ["cloud"] });
  await expect(p.run(task)).rejects.toThrow();
  p.memory.append({ role: "user", content: "secret", timestamp: 1 });
  await expect(p.compact("summary")).rejects.toThrow();
  expect(record).toHaveLength(1);
  await agent().run(task);
  expect(record[1]).toEqual(selection.tools);
});
