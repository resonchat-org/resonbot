// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Parser } from "xmppts/lib/ltx/index";
import { FixtureHost } from "./fixtures/host";
import { config } from "../packages/core/config";
import { key, State } from "../packages/storage";
import { Runtime, lookupTool } from "../packages/agent";
import { identity } from "../packages/xmpp";
import { models, fake } from "./fixtures/agent";

const dirs: string[] = [];

const tmp = () => {
  const dir = mkdtempSync("/tmp/rbt-");

  dirs.push(dir);

  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const cfg = (dir: string) =>
  config.parse({
    jid: "bot@example.org",
    owners: ["owner@example.org"],
    models,
    data: dir,
    collections: { docs: { type: "local", owner: "owner@example.org", dir } },
  });

test("native Pi runs once, rejects parallel excess before dispatch and hides tools on final turn", async () => {
  for (const batch of [1, 2]) {
    const record: string[][] = [];
    const runtime = new Runtime(models, fake(batch, record));
    let called = 0;
    const tool = lookupTool(
      "knowledge_search",
      "search",
      { query: { type: "string" } },
      ["query"],
      () => {
        called++;
        return "doc";
      },
    );

    const promise = runtime.run(
      { prompt: "test", policy: "OneLookup", tools: [tool.name] },
      { model: "local", models: ["local"], tools: [tool], allowed: () => true },
    );

    if (batch === 1) {
      const r = await promise;

      expect(r.text).toBe("ok");
      expect(record).toEqual([[tool.name], []]);
      expect(called).toBe(1);
    } else {
      await expect(promise).rejects.toThrow();
      expect(called).toBe(0);
    }
  }
});

test("bound plugin retrieves, records and revokes across shared contexts", async () => {
  const dir = tmp();
  const c = cfg(dir);
  const s = new State(dir, c.jid);

  const host = new FixtureHost(s, c, new Runtime(models, fake(1)));
  let reply = "";

  host.fixtures.push({
    id: "fixture",

    setup(ctx) {
      ctx.events.on("message", async (e) => {
        expect(e.execution?.principal.type).toBe("room");
        const k = e.agent.knowledge;

        expect(k.lookup("key", "en")).toHaveLength(1);
        const result = await e.agent.run({
          prompt: e.body!,
          tools: ["knowledge_search"],
          policy: "OneLookup",
        });

        e.agent.memory.append(result.answer);
        e.reply(result.text);
      });
    },
  });

  await host.start();

  try {
    const k = host.agent.knowledge;
    const m = host.agent.memory;

    await Bun.write(dir + "/a.md", "# Documentation\nKey exchange 🔑 foo bar");
    await Bun.write(dir + "/terms.json", JSON.stringify({ key: { en: "Key" } }));
    await k.sync("docs");

    const members = ["a@muc", "b@muc"];
    host.identity.occupants = (jid) =>
      members.includes(jid)
        ? new Map([[jid + "/owner", { jid: "owner@host", affiliation: "owner" }]])
        : undefined;
    const owner = host.identity.direct("owner@host");
    for (const jid of members) s.scope("rooms").set(jid, { jid });
    const manager = host.identity.direct(c.owners[0]);
    const recipient = host.identity.subject(members[0]);
    const access = host.agent.collections;
    host.agent.contexts.change(owner, "invite", members[0], members[1]);
    host.agent.contexts.change(owner, "accept", members[0], members[1]);
    const resources = {
      models: ["local"],
      tools: ["knowledge_search"],
      model: "local",
    };
    host.agent.models.allocate(manager, recipient, resources);
    host.agent.models.select(owner, "fixture", recipient, resources);
    access.share(manager, "docs", recipient, true);
    access.bind(owner, "fixture", recipient, "docs", true);
    const a = host.agent.scope("fixture", "a@muc");
    const b = host.agent.scope("fixture", "b@muc");

    expect(a.memory).toBe(b.memory);
    expect(await k.search(a, "🔑")).toHaveLength(1);
    expect(await k.search(a, "foo")).toHaveLength(1);
    expect(await k.search(b, "🔑")).toHaveLength(0);
    await host.dispatch({
      type: "message",
      id: "1",
      from: "a@muc",
      conversation: "a@muc",
      room: true,
      xml: Parser.parse("<message/>"),
      body: "query",
      reply: (t) => {
        reply = t;
      },
    });

    expect(reply).toBe("ok");
    expect(m.assemble(b.memory)).toContain("ok");
    await host.agent
      .forExecution(
        "fixture",
        { trust: "public", actor: owner, principal: recipient, audience: recipient },
        new AbortController().signal,
      )
      .compact("Summarize");
    expect(m.page(b.memory, undefined, 10, "summary")).toHaveLength(1);
    expect(host.agent.runtime.stats.summaries).toBe(1);
    const note = m.note(a.memory, "important note");

    expect(m.search(b.memory, "note")).toHaveLength(1);
    expect(m.get("private", note)).toBeUndefined();
    expect(m.remove(a.memory, note)).toBe(1);
    expect(() =>
      m.append(
        a.memory,
        { role: "user", content: "private", timestamp: 1 },
        { restricted: true },
      ),
    ).toThrow();

    access.share(manager, "docs", recipient, false);
    expect(k.lookup(a, "key", "en")).toEqual([]);
    rmSync(dir + "/a.md");
    await k.sync("docs");
    access.share(manager, "docs", recipient, true);
    expect(await k.search(a, "foo")).toEqual([]);
    await host.close();
    expect(host.listeners.size).toBe(0);
  } finally {
    await host.close();
    s.close();
  }
});

test("reject encrypted and historical events, deduplicate stable IDs and persist incoming events", () => {
  const d = tmp();
  const xml = (body: string) =>
    Parser.parse(
      '<message from="user@x" id="ABC"><body>placeholder</body>' + body + "</message>",
    );

  for (const tag of [
    "<encrypted/>",
    "<encryption xmlns='urn:xmpp:eme:0'/>",
    "<delay xmlns='urn:xmpp:delay'/>",
  ])
    expect(identity(xml(tag))).toBeUndefined();

  const x = xml("");
  const id = identity(x)!.id;

  let s = new State(d, "bot");
  const snap = {
    jid: "bot@test/r",
    previd: "sm",
    max: 60000,
    inbound: 1,
    lastAck: 0,
    timestamp: Date.now(),
    unacked: [],
  };

  s.stream((el) => s.enqueue(id, el.toXMLString())).save(snap, x);
  s.close();
  s = new State(d, "bot");
  expect(s.enqueue(id, "duplicate")).toBe(false);
  expect(s.pending()).toHaveLength(1);
  expect(s.stream(() => {}).load()).toEqual(snap);
  expect(() =>
    s
      .stream(() => {
        throw Error();
      })
      .save({ ...snap, inbound: 2 }, x),
  ).toThrow();

  expect(s.stream(() => {}).load()?.inbound).toBe(1);
  s.ack(id);
  expect(s.pending()).toHaveLength(0);
  s.close();
});

test("agent tools, bindings and data survive business plugin shutdown and restart", async () => {
  const dir = tmp(),
    c = cfg(dir);
  const tools = [
    "memory_search",
    "memory_get",
    "knowledge_search",
    "knowledge_get",
    "glossary_lookup",
  ];

  const expectedKey = key(c.jid, "fixture", "user", c.owners[0]);
  await Bun.write(dir + "/guide.md", "shared keyword");
  for (const restarting of [false, true]) {
    const state = new State(dir, c.jid);
    const host = new FixtureHost(state, c);
    if (!restarting)
      host.fixtures.push({
        id: "fixture",
        setup(ctx) {
          ctx.events.on("message", (e) => {
            e.agent.memory.note("persisted");
          });
        },
      });
    try {
      await host.start();
      expect(host.active.size).toBe(restarting ? 0 : 1);
      expect(host.services.size).toBe(0);
      expect([...host.agent.tools.keys()]).toEqual(tools);
      const scope = host.agent.scope("fixture", c.owners[0]);
      expect(scope.memory).toBe(expectedKey);
      if (!restarting) {
        const actor = host.identity.direct(c.owners[0]);
        host.agent.collections.bind(actor, "fixture", actor.user!, "docs", true);
        await host.agent.knowledge.sync("docs");
        await host.dispatch({
          type: "message",
          id: "1",
          room: false,
          from: c.owners[0],
          conversation: c.owners[0],
          xml: Parser.parse("<message/>"),
          reply() {},
        });
      }
      expect(host.agent.memory.search(scope.memory, "persisted")).toHaveLength(1);
      expect(await host.agent.knowledge.search(scope, "keyword")).toHaveLength(1);
      const ctx = host.active.get("fixture");
      await host.close();
      if (!restarting) expect(ctx?.signal.aborted).toBe(true);
    } finally {
      await host.close();
      state.close();
    }
  }
});

test("room deduplication ignores empty stanza IDs and falls back to sender-scoped client IDs", () => {
  const message = (nick: string, extra = "") =>
    identity(
      Parser.parse(
        `<message type="groupchat" from="room@muc/${nick}" id="client">
      <stanza-id xmlns="urn:xmpp:sid:0" by="room@muc" id=""/>${extra}
    </message>`,
      ),
    )!.id;
  expect(message("a")).not.toEqual(message("b"));
  const valid = '<stanza-id xmlns="urn:xmpp:sid:0" by="room@muc" id="server"/>';
  expect(message("a", valid)).toBe(key("message", "room@muc", "server"));
});
