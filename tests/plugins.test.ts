// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect, test, onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Parser } from "xmppts/lib/ltx/index";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { Host, type Event } from "../packages/core";
import { config } from "../packages/core/config";
import { State } from "../packages/storage";
import { roomSubject, type Occupant } from "../packages/control/identity";
import { Runtime } from "../packages/agent";
import { plainReply } from "../packages/xmpp/reply";

const room = "one@muc.test",
  other = "two@muc.test",
  manager = "manager@test",
  owner = "botowner@test";
async function fixture(plugins = ["translate", "antispam"]) {
  const dir = mkdtempSync("/tmp/rb-plugins-");
  const c = config.parse({
    jid: "bot@test",
    owners: [owner],
    data: dir,
    plugins: plugins.map((name) => import.meta.dir + "/../plugins/" + name + ".ts"),
    pq: { enabled: true, plugins: ["translate", "antispam"] },
    models: {
      local: {
        provider: "openai-compatible",
        model: "test",
        locality: "local",
        baseUrl: "http://localhost:1234",
      },
    },
  });
  const state = new State(dir, c.jid);
  const prompts: string[] = [];
  const runtime = new Runtime(c.models, (_, ctx) => {
    prompts.push(JSON.stringify(ctx.messages));
    const stream = createAssistantMessageEventStream();
    const msg = fauxAssistantMessage(
      JSON.stringify({ source: "zh", text: "Hello & bye" }),
    );
    stream.push({ type: "start", partial: msg });
    stream.push({ type: "done", reason: "stop", message: msg });
    stream.end();
    return stream;
  });
  const host = new Host(state, c, runtime);
  onTestFinished(async () => {
    await host.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const occupants = new Map<string, Map<string, Occupant>>();
  for (const jid of [room, other]) {
    state.scope("rooms").set(jid, { jid, nick: "bot" });
    occupants.set(
      jid,
      new Map<string, Occupant>([
        [jid + "/m", { jid: manager, affiliation: "owner" }],
        [jid + "/a", { jid: "a@test/pc", affiliation: "member" }],
      ]),
    );
  }
  host.identity.occupants = (jid) => occupants.get(jid);
  const bans: string[] = [],
    ids: string[] = [],
    replies: string[] = [];
  host.services.set("xmpp.moderation", {
    ban: async (room: string, jid: string) => {
      bans.push(room + " " + jid);
    },
    retract: async (_: string, id: string) => {
      ids.push(id);
    },
  });
  await host.start();
  const actor = host.identity.direct(manager);
  const allocation = { models: ["local"], tools: [], concurrency: 1 };
  for (const jid of [room, other]) {
    const target = roomSubject(jid);
    host.agent.models.allocate(host.identity.direct(owner), target, allocation);
    host.agent.models.select(actor, "translate", target, {
      ...allocation,
      model: "local",
    });
  }
  function command(plugin: string, jid = room) {
    const node = "urn:resonbot:" + plugin + ":room:" + encodeURIComponent(jid);
    const cmd = host.commands.get(node)!;
    const request = { node, id: "iq", from: manager, sessionid: "session" };
    return { cmd, request };
  }
  async function configure(plugin: string, settings: object, jid = room) {
    const { cmd, request } = command(plugin, jid);
    const edit = await cmd.run({ ...request, action: "execute" });
    const confirm = await cmd.run({
      ...request,
      action: "next",
      state: edit.state,
      form: {
        type: "submit",
        fields: [
          {
            var: "settings",
            type: "text-multi",
            values: [JSON.stringify({ enabled: true, ...settings })],
          },
        ],
      },
    });
    await cmd.run({ ...request, action: "complete", state: confirm.state });
  }
  function event(body: string, id: string, jid = room): Event {
    const from = jid + "/a";
    return {
      room: true,
      conversation: jid,
      from,
      type: "message",
      body,
      id,
      xml: Parser.parse(
        `<message id="client"><origin-id xmlns="urn:xmpp:sid:0" id="origin"/><stanza-id xmlns="urn:xmpp:sid:0" by="${jid}" id="${id}"/></message>`,
      ),
      reply: (text, options) => {
        replies.push(
          options ? plainReply(jid, from, text, options).toXMLString() : text,
        );
      },
    };
  }
  return {
    host,
    actor,
    command,
    configure,
    event,
    occupants,
    prompts,
    bans,
    ids,
    replies,
  };
}

test("room commands recheck the direct room manager and reject stale confirmations", async () => {
  const { host, command, occupants, configure } = await fixture();
  const { cmd, request } = command("translate");
  expect(cmd.allowed(owner)).toBe(false);
  expect(cmd.allowed(room + "/m")).toBe(false);
  expect(cmd.allowed("a@test")).toBe(false);
  expect(cmd.allowed(manager)).toBe(true);
  const edit = await cmd.run({ ...request, action: "execute" });
  const confirm = await cmd.run({
    ...request,
    action: "next",
    state: edit.state,
    form: {
      type: "submit",
      fields: [{ var: "settings", type: "text-multi", values: ['{"enabled":true}'] }],
    },
  });
  const complete = () =>
    cmd.run({ ...request, action: "complete", state: confirm.state });
  const m = occupants.get(room)!.get(room + "/m")!;
  m.affiliation = "member";
  m.role = "moderator";
  expect(complete).toThrow("Forbidden");
  expect(command("antispam").cmd.allowed(manager)).toBe(false);
  m.affiliation = "admin";
  await configure("translate", { to: ["ja"] });
  expect(complete).toThrow("Stale");
  await expect(configure("translate", { priority: 10 })).rejects.toThrow();
  await host.close();
  expect(cmd.allowed(manager)).toBe(false);
  expect(command("translate").cmd).toBeUndefined();
  expect(command("antispam").cmd).toBeUndefined();
  expect(host.features.size).toBe(0);
});

test("peertrans wire, same language skip, opt-in agent history and context sharing", async () => {
  const { host, actor, event, configure, replies, prompts } = await fixture();
  await host.dispatch(event("ignored", "0"));
  expect(prompts).toHaveLength(0);
  for (const jid of [room, other])
    await configure("translate", { contextChars: 2000 }, jid);
  await host.dispatch(event("你好😀", "sid"));
  expect(replies).toHaveLength(1);
  const xml = Parser.parse(replies[0]);
  expect(xml.getElementsByTagName("reply")[0].getAttribute("id")).toBe("sid");
  expect(
    xml.getElementsByTagName("translation")[0].getAttribute("destination_lang"),
  ).toBe("en");
  expect(xml.getElementsByTagName("peertrans")[0].getAttribute("priority")).toBe("3");
  expect(xml.getElementsByTagName("body")[0].textContent).toBe(
    "> 你好😀\n\nHello & bye",
  );
  expect(xml.getElementsByTagName("fallback")[0].children[0].getAttribute("end")).toBe(
    "6",
  );
  await host.dispatch(event("second", "2", other));
  expect(prompts.at(-1)).not.toContain("你好");
  host.agent.contexts.change(actor, "invite", room, other);
  host.agent.contexts.change(actor, "accept", room, other);
  await host.dispatch(event("third", "3", other));
  expect(prompts.at(-1)).toContain("你好");
  expect(prompts.at(-1)).not.toContain("Hello");
  const before = prompts.length;
  await host.dispatch({ ...event("loop", "4"), xml });
  expect(prompts).toHaveLength(before);
});

test("private history follows the agent audience and stays out of public prompts", async () => {
  const { host, event, configure, prompts } = await fixture();
  await configure("translate", { to: ["en"], contextChars: 2000 });
  const pq = {
    sender: "a@test",
    deviceId: 1,
    fingerprint: "test",
    recipients: ["a@test"],
  };
  await host.dispatch({ ...event("secret", "1"), pq });
  await host.dispatch({ ...event("again", "2"), pq });
  expect(prompts.at(-1)).toContain("secret");
  await host.dispatch({
    ...event("other", "3"),
    pq: { ...pq, recipients: ["a@test", "b@test"] },
  });
  expect(prompts.at(-1)).not.toContain("secret");
  await host.dispatch(event("public", "4"));
  expect(prompts.at(-1)).not.toContain("secret");
});

test("filter loaded after translation warns, blocks before translation and retracts only room IDs", async () => {
  const { host, event, configure, replies, bans, ids, prompts } = await fixture();
  await configure("translate", { to: ["en"] });
  await configure("antispam", { maxRepeatCount: 2, retract: true, banAllRooms: true });
  await configure("antispam", {}, other);
  const first = event("abcdef", "1");
  first.xml = Parser.parse(
    '<message id="client"><stanza-id xmlns="urn:xmpp:sid:0" by="wrong" id="wrong"/></message>',
  );
  await host.dispatch(first);
  await host.dispatch(event("abcdeg", "2"));
  expect(replies.join(" ")).toContain("repetitive");
  await host.dispatch(event("abcdeg", "3"));
  expect(bans).toEqual([room + " a@test"]);
  expect(ids).toEqual(["2", "3"]);
  expect(prompts).toHaveLength(2);
});

test("nick bans require live identity, exempt admins and honor target-room consent", async () => {
  const { host, event, configure, bans, occupants } = await fixture();
  await configure("antispam", { banNicks: ["a"], banAllRooms: true });
  await configure("antispam", { acceptBansFrom: [room] }, other);
  const presence = {
    ...event("", "1"),
    type: "presence" as const,
    xml: Parser.parse("<presence/>"),
  };
  await host.dispatch(presence, host.identity.unknown());
  const a = occupants.get(room)!.get(room + "/a")!;
  a.affiliation = "admin";
  await host.dispatch(presence);
  expect(bans).toHaveLength(0);
  a.affiliation = "none";
  await host.dispatch(presence);
  expect(bans).toEqual([room + " a@test", other + " a@test"]);
});

test("cross-room moderation respects target affiliations and ambiguous evidence", async () => {
  const { host, event, configure, bans, occupants } = await fixture();
  await configure("antispam", { banAllRooms: true });
  await configure("antispam", { acceptBansFrom: [room] }, other);
  occupants.get(other)!.get(other + "/a")!.affiliation = "owner";
  const same = occupants.get(room)!;
  same.set(room + "/alias", { jid: "a@test", affiliation: "admin" });
  await host.dispatch(event("x".repeat(30), "1"));
  expect(bans).toHaveLength(0);
  same.delete(room + "/alias");
  await host.dispatch(event("x".repeat(30), "2"));
  expect(bans).toEqual([room + " a@test"]);
});

test("rate uses arrival time and private spam never triggers a public ban", async () => {
  const { host, event, configure, bans, replies, prompts } = await fixture();
  await configure("antispam", { maxFreqCount: 2, minEditSpeed: 0 });
  await configure("translate", { to: ["en"] });
  const pq = {
    sender: "a@test",
    deviceId: 1,
    fingerprint: "test",
    recipients: ["a@test"],
  };
  await host.dispatch({ ...event("x".repeat(30), "0"), pq });
  expect(prompts).toHaveLength(0);
  const now = Date.now();
  for (const offset of [0, 2000, 2100])
    await host.dispatch({ ...event("ok", String(offset)), receivedAt: now + offset });
  expect(replies.join(" ")).toContain("quickly");
  expect(bans).toHaveLength(0);
  await host.dispatch({ ...event("ok", "last"), receivedAt: now + 2200 });
  expect(bans).toHaveLength(1);
});

test("agent batches summaries only in the active translation context and respects revocation", async () => {
  const { host, configure, event, prompts, replies } = await fixture();
  await configure("translate", { to: ["en"], contextChars: 2000, summaryBatch: 2 });
  await host.dispatch(event("first", "1"));
  expect(prompts.length).toBe(1);
  await host.dispatch(event("second", "2"));
  expect(host.agent.runtime.stats.summaries).toBe(1);
  expect(prompts.length).toBe(3);
  host.agent.models.allocate(host.identity.direct(owner), roomSubject(room), {
    models: [],
    tools: [],
  });
  await host.dispatch(event("third", "3"));
  expect(prompts.length).toBe(3);
  expect(replies.length).toBe(2);
});

test("new rooms receive commands and either plugin works alone", async () => {
  const { host, occupants, configure, event, bans, command } = await fixture([
    "antispam",
  ]);
  const jid = "late@muc.test";
  occupants.set(
    jid,
    new Map<string, Occupant>([
      [jid + "/m", { jid: manager, affiliation: "admin" }],
      [jid + "/a", { jid: "a@test", affiliation: "none" }],
    ]),
  );
  host.state.scope("rooms").set(jid, { jid, nick: "bot" });
  for (const fn of host.roomListeners) fn(jid);
  expect(command("translate", jid).cmd).toBeUndefined();
  expect(command("antispam", jid).cmd.allowed(manager)).toBe(true);
  await configure("antispam", { banNicks: ["a"] }, jid);
  await host.dispatch(event("hello", "1", jid));
  expect(bans).toEqual([jid + " a@test"]);
  await host.close();
  expect(host.roomListeners.size).toBe(0);
  const trans = await fixture(["translate"]);
  expect(trans.command("antispam").cmd).toBeUndefined();
  await trans.configure("translate", { to: ["en"] });
  await trans.host.dispatch(trans.event("hello", "2"));
  expect(trans.prompts).toHaveLength(1);
});

test("changing room policy cancels pending moderation and clears old counters", async () => {
  const { host, configure, event, ids, replies } = await fixture(["antispam"]);
  await configure("antispam", { retract: true, announceBan: true });
  const pending = Promise.withResolvers<void>();
  let requests = 0;
  host.services.set("xmpp.moderation", {
    ban: () => {
      requests++;
      return pending.promise;
    },
    retract: async (_: string, id: string) => ids.push(id),
  });
  const first = host.dispatch(event("x".repeat(30), "1"));
  await host.dispatch(event("x".repeat(30), "2"));
  expect(requests).toBe(1);
  await configure("antispam", { enabled: false });
  pending.resolve();
  await first;
  expect(ids).toEqual([]);
  expect(replies).toEqual([]);
  await configure("antispam", {});
  await host.dispatch(event("x".repeat(30), "3"));
  expect(requests).toBe(2);
});

test("changing translation settings cancels all outstanding replies in that room", async () => {
  const { host, configure, event, prompts } = await fixture(["translate"]);
  await configure("translate", { to: ["en", "ja"] });
  const pending = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const send = (id: string) =>
    host.dispatch({
      ...event("hello", id),
      reply: async (_, options) => {
        signals.push(options!.signal);
        if (signals.length === 2) ready.resolve();
        await pending.promise;
      },
    });
  host.agent.models.allocate(host.identity.direct(owner), roomSubject(room), {
    models: ["local"],
    tools: [],
    concurrency: 2,
  });
  const work = Promise.all([send("1"), send("2")]);
  await ready.promise;
  await configure("translate", { enabled: false });
  pending.resolve();
  await work;
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  expect(prompts.length).toBe(2);
});
