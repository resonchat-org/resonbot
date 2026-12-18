// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect, test, onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { FixtureHost } from "./fixtures/host";
import { config } from "../packages/core/config";
import { Identity, type Occupant, roomSubject } from "../packages/control/identity";
import { State } from "../packages/storage";

const bot = "bot@host",
  alice = "alice@host",
  bob = "bob@host";
const a = roomSubject("a@muc.host");
const b = roomSubject("b@muc.host");
const cfg = config.parse({ jid: bot + "/test", owners: [alice, "eve@host"] });

function fixture() {
  const dir = mkdtempSync("/tmp/rbid-");
  const state = new State(dir, bot);
  const host = new FixtureHost(state, cfg);
  const room = new Map<string, Occupant>();
  host.identity.occupants = (jid) => (jid === a.jid ? room : undefined);
  onTestFinished(async () => {
    await host.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, state, room, identity: host.identity };
}

test("local owners delegate only bot administration, scoped to one account", () => {
  const { identity, state } = fixture();
  expect(config.safeParse({ jid: bot, owners: [] }).success).toBe(false);
  expect(config.safeParse({ jid: bot, owner: alice }).success).toBe(false);
  const user = identity.direct(bob + "/phone");
  expect(user.of(identity.bot).relation).toBe("none");
  expect(user.isOwner({ type: "user", jid: bob })).toBe(true);
  expect(user.isOwner({ type: "user", jid: alice })).toBe(false);
  expect(() => identity.setAdmin(bob, bob, true)).toThrow();
  identity.setAdmin(alice + "/pc", bob, true);
  expect(user.canManage(identity.bot)).toBe(true);
  expect(user.isOwner(identity.bot)).toBe(false);
  expect(user.canManage(a)).toBe(false);
  expect(() => identity.setAdmin(bob, "x@host", true)).toThrow();
  expect(() => identity.setAdmin(alice, "eve@host", false)).toThrow();
  expect(() => identity.setAdmin(alice, a.jid, true)).toThrow();
  const again = new State(state.dir, bot),
    other = new State(state.dir, "bot2@host");
  try {
    expect(new Identity(again, bot, cfg.owners).listAdmins()).toEqual([bob]);
    expect(new Identity(other, other.account, cfg.owners).listAdmins()).toEqual([]);
  } finally {
    again.close();
    other.close();
  }
  identity.setAdmin("eve@host", bob, false);
  expect(user.canManage(identity.bot)).toBe(false);
});

test("room representation follows live affiliation, independently of temporary role and bot rank", () => {
  const { identity, room } = fixture();
  const nick = a.jid + "/guest";
  const direct = identity.direct(alice + "/pc");
  expect(direct.isOwner(identity.bot)).toBe(true);
  expect(direct.of(a).relation).toBe("unknown");
  room.set(nick, { jid: alice + "/phone", affiliation: "member", role: "moderator" });
  const sender = identity.occupant(nick);
  expect(sender.of(a)).toMatchObject({ relation: "member", role: "moderator" });
  expect(sender.canManage(identity.bot)).toBe(false);
  expect(direct.canManage(a)).toBe(false);
  room.set(nick, { jid: alice, affiliation: "admin", role: "participant" });
  expect(direct.canManage(a)).toBe(true);
  expect(sender.canManage(a)).toBe(true);
  expect(sender.isOwner(a)).toBe(false);
  expect(direct.canManage(b)).toBe(false);
  room.set(nick, { jid: bob, affiliation: "owner" });
  expect(sender.user).toBeUndefined();
  expect(sender.isOwner(a)).toBe(false);
  expect(direct.canManage(a)).toBe(false);
  expect(identity.direct(nick).user).toBeUndefined();
  room.set(nick, { affiliation: "owner", role: "moderator" });
  const anonymous = identity.occupant(nick);
  expect(anonymous.of(a)).toMatchObject({ relation: "unknown", role: "moderator" });
  expect(anonymous.canManage(a)).toBe(false);
  room.set(nick, { jid: alice, affiliation: "owner" });
  room.set(a.jid + "/other", { jid: alice, affiliation: "member" });
  expect(direct.of(a).relation).toBe("unknown");
});

test("plugin commands use their declared subject for discovery and execution", async () => {
  const { host, room } = fixture();
  host.fixtures.push({
    id: "probe",
    setup(ctx) {
      for (const access of ["admin", "owner"] as const)
        ctx.commands.register({
          node: "urn:resonbot:probe:" + access,
          name: access,
          subject: a,
          access,
          run: (_, actor) => ({ note: actor.of(a).relation }),
        });
    },
  });
  await host.start();
  const [admin, owner] = [...host.commands.values()];
  const from = bob + "/pc";
  const request = {
    from,
    action: "execute" as const,
    node: admin.node,
    id: "1",
    sessionid: "x",
  };
  expect(admin.allowed(alice)).toBe(false);
  room.set(a.jid + "/bob", { jid: bob, affiliation: "admin" });
  expect(admin.allowed(from)).toBe(true);
  expect(owner.allowed(from)).toBe(false);
  expect(await admin.run(request)).toEqual({ note: "admin" });
  room.clear();
  expect(admin.allowed(from)).toBe(false);
  expect(() => admin.run(request)).toThrow();
});

test("personal delegates persist, never transitively inherit management and lose access on revocation", () => {
  const { identity, state } = fixture();
  const subject = { type: "user" as const, jid: alice };
  const proxy = identity.direct(bob);
  identity.setDelegate(alice + "/phone", bob, "editor");
  expect(proxy.of(subject).relation).toBe("editor");
  expect(proxy.isOwner(subject)).toBe(false);
  expect(proxy.canManage(subject)).toBe(true);
  expect(proxy.canManage(identity.bot)).toBe(false);
  identity.setDelegate(bob, "third@host", "reader");
  expect(identity.direct("third@host").canManage(subject)).toBe(false);
  expect(new Identity(state, bot, cfg.owners).direct(bob).canManage(subject)).toBe(
    true,
  );
  identity.setDelegate(alice, bob, "reader");
  expect(proxy.of(subject).relation).toBe("reader");
  expect(proxy.canManage(subject)).toBe(false);
  identity.setDelegate(alice, bob, "remove");
  expect(proxy.of(subject).relation).toBe("none");
  expect(proxy.canManage(subject)).toBe(false);
});

test("host and participant ownership are independent and context history stays with host", async () => {
  const { identity, state, host } = fixture();
  await host.start();
  const rooms = [a.jid, b.jid, "c@muc.host"];
  for (const jid of rooms) state.scope("rooms").set(jid, { jid });
  identity.occupants = (jid) =>
    rooms.includes(jid)
      ? new Map([
          [
            jid + "/owner",
            { jid: jid === rooms[0] ? alice : bob, affiliation: "owner" },
          ],
        ])
      : undefined;
  const first = identity.direct(alice),
    second = identity.direct(bob);
  const contexts = host.agent.contexts;
  const memory = (i: number) => host.agent.scope("workflow", rooms[i]).memory;
  const original = memory(1),
    stable = memory(0);
  host.agent.memory.note(stable, "existing history");
  const manager = identity.direct("eve@host");
  expect(() => contexts.change(manager, "invite", a.jid, b.jid)).toThrow();
  expect(() => contexts.change(second, "accept", a.jid, b.jid)).toThrow();
  contexts.change(first, "invite", a.jid, b.jid);
  expect(() => contexts.change(first, "accept", a.jid, b.jid)).toThrow();
  expect(memory(1)).toBe(original);
  contexts.change(second, "accept", a.jid, b.jid);
  expect(memory(1)).toBe(stable);
  expect(host.agent.scope("other", a.jid).memory).not.toBe(stable);
  expect(host.agent.memory.search(memory(1), "existing")).toHaveLength(1);
  expect(() => contexts.change(second, "invite", b.jid, rooms[2])).toThrow();
  const old = host.agent.forExecution(
    "workflow",
    { trust: "public", actor: second, principal: b, audience: b },
    new AbortController().signal,
  );
  contexts.change(second, "leave", a.jid, b.jid);
  expect(() => old.memory.assemble()).toThrow();
  expect(memory(1)).toBe(original);
  expect(memory(0)).toBe(stable);
  contexts.change(first, "invite", a.jid, b.jid);
  contexts.change(second, "accept", a.jid, b.jid);
  contexts.change(first, "remove", a.jid, b.jid);
  expect(memory(1)).toBe(original);
  expect(memory(0)).toBe(stable);
});

test("model allocation, plugin selection and per-recipient limits are independent", async () => {
  const { identity, state, host, room } = fixture();
  await host.start();
  state.scope("rooms").set(a.jid, { jid: a.jid });
  room.set(a.jid + "/mod", { jid: bob, affiliation: "admin" });
  const provider = identity.direct(alice),
    receiver = identity.direct(bob);
  const models = host.agent.models;
  const resources = {
    models: ["local"],
    tools: ["memory_search"],
    decision: "laya",
    dailyTokens: 5,
    concurrency: 1,
  };
  const selection = { ...resources, model: "local" };
  expect(() => models.allocate(receiver, a, resources)).toThrow();
  expect(() => models.select(receiver, "probe", a, selection)).toThrow();
  models.allocate(provider, a, resources);
  expect(models.selected("probe", a).models).toEqual([]);
  expect(() => models.select(provider, "probe", a, selection)).toThrow();
  expect(() =>
    models.select(receiver, "probe", a, { ...selection, tools: ["other"] }),
  ).toThrow();
  models.select(receiver, "probe", a, selection);
  expect(models.selected("probe", a).model).toBe("local");
  expect(models.selected("other", a).models).toEqual([]);
  await models.run(a, async (check, charge) => {
    check();
    await expect(models.run(a, async () => {})).rejects.toThrow();
    charge(5);
    expect(check).toThrow();
  });
  await expect(models.run(a, async (check) => check())).rejects.toThrow();
  models.allocate(provider, a, { models: [], tools: [] });
  expect(models.selected("probe", a)).toMatchObject({
    model: "",
    models: [],
    tools: [],
  });
  expect(models.selected("probe", a).decision).toBeUndefined();
  expect(() =>
    host.agent.forExecution(
      "probe",
      { trust: "public", actor: receiver, principal: a, audience: b },
      new AbortController().signal,
    ),
  ).toThrow();
});
