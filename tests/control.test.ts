// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Client } from "xmppts";
import { Parser } from "xmppts/lib/ltx/index";
import XEP0050 from "xmppts/lib/plugins/xep0050/index";
import { FixtureHost } from "./fixtures/host";
import { config } from "../packages/core/config";
import { Control } from "../packages/control/commands";
import { State } from "../packages/storage";
import { models } from "./fixtures/agent";

test("command lifecycle, binding scope, replay, revocation and audit", async () => {
  const dir = mkdtempSync("/tmp/rbctl-");
  const s = new State(dir, "robot");
  const h = new FixtureHost(
    s,
    config.parse({
      jid: "bot@host",
      owners: ["admin@host"],
      models,
      collections: { wiki: { type: "local", owner: "admin@host", dir } },
    }),
  );

  const ctl = new Control(h, { status: () => true, room: async () => {} });
  const client = new Client("bot@host", "unused");

  client.registerPlugin("XEP0030");
  const agent = new XEP0050(client, { sessions: s.sessions() });
  const { default: Disco } = await import("xmppts/lib/plugins/xep0030/index");

  Object.assign(client, { XEP0030: new Disco(client) });
  agent.init();

  const commands = ctl.commands();
  expect(commands.map((cmd) => cmd.name)).toEqual([
    "System status",
    "Manage rooms",
    "Manage my delegates",
    "Manage bot administrators",
    "Configure models",
    "Manage room contexts",
    "Manage knowledge collections",
  ]);

  for (const cmd of commands) agent.register(cmd);

  let count = 0;

  function call(
    group: string,
    action = "execute",
    sid = "",
    values?: Record<string, string>,
    from = "admin@host/r",
    id = String(++count),
  ) {
    const fields = Object.entries(values ?? {})
      .map(([k, v]) => '<field var="' + k + '"><value>' + v + "</value></field>")
      .join("");

    const x = Parser.parse(
      `<iq from="${from}" type="set" id="${id}"><command xmlns="http://jabber.org/protocol/commands" node="urn:resonbot:${group}" action="${action}" ${sid ? 'sessionid="' + sid + '"' : ""}>${values ? '<x xmlns="jabber:x:data" type="submit">' + fields + "</x>" : ""}</command></iq>`,
    );

    return ctl.respond(x, () => agent.handle(x));
  }

  async function change(
    group: string,
    values: Record<string, string>,
    from = "admin@host/r",
  ) {
    const sid = (
      await call(group, "execute", "", undefined, from)
    ).children[0].getAttribute("sessionid")!;

    const preview = await call(group, "next", sid, values, from);
    expect(preview.getAttribute("type")).toBe("result");
    expect(preview.toXMLString()).toContain("Confirm these changes");

    const id = String(++count);
    const complete = () => call(group, "complete", sid, undefined, from, id);

    const result = await complete();

    expect(result.getAttribute("type")).toBe("result");
    expect(result.toXMLString()).toContain("Changes saved.");
    expect((await complete()).toXMLString()).toBe(result.toXMLString());
  }

  try {
    h.fixtures.push({ id: "test", setup() {} });
    await h.start();
    expect((await call("plugins")).getAttribute("type")).toBe("error");
    expect(
      (
        await call("plugins", "complete", "old-session", {
          plugin: "test",
          action: "disable",
        })
      ).getAttribute("type"),
    ).toBe("error");
    expect(h.active.has("test")).toBe(true);
    const target = { plugin: "test", conversation: "admin@host" };

    await change("delegates", { jid: "helper@host", action: "reader" });
    const principal = h.identity.subject("admin@host");
    await change("models", {
      conversation: target.conversation,
      action: "allocate",
      models: "local",
    });
    await change("models", {
      ...target,
      action: "select",
      models: "local",
      model: "local",
    });
    await change("knowledge", { ...target, collections: "wiki", action: "bind" });
    expect(h.agent.models.selected("test", principal).model).toBe("local");
    expect(h.agent.scope("test", target.conversation).collections()).toEqual(["wiki"]);
    const helper = "helper@host/pc";
    const delegated = await call(
      "knowledge",
      "execute",
      "",
      undefined,
      helper,
      "delegated",
    );
    const helperSession = delegated.children[0].getAttribute("sessionid")!;
    expect(delegated.getAttribute("type")).toBe("result");
    await call(
      "knowledge",
      "next",
      helperSession,
      { conversation: "guest@host", collections: "wiki", action: "share" },
      helper,
    );
    expect(
      (
        await call("knowledge", "complete", helperSession, undefined, helper)
      ).getAttribute("type"),
    ).toBe("result");
    const guest = h.agent.scope("test", "guest@host");
    expect(guest.collections()).toEqual([]);
    const guestTarget = {
      plugin: "test",
      conversation: "guest@host",
      collections: "wiki",
    };
    const open = await call("knowledge", "execute", "", undefined, helper);
    const refused = await call(
      "knowledge",
      "next",
      open.children[0].getAttribute("sessionid")!,
      { ...guestTarget, action: "bind" },
      helper,
    );
    expect(refused.getAttribute("type")).toBe("error");
    await change("knowledge", { ...guestTarget, action: "bind" }, "guest@host/mobile");
    expect(guest.collections()).toEqual(["wiki"]);
    expect(h.agent.scope("other", "guest@host").collections()).toEqual([]);
    expect(() =>
      h.agent.collections.share(
        h.identity.direct("guest@host"),
        "wiki",
        principal,
        true,
      ),
    ).toThrow();
    await change("knowledge", {
      conversation: "guest@host",
      collections: "wiki",
      action: "revoke",
    });
    expect(guest.collections()).toEqual([]);
    await Bun.write(dir + "/guide.md", "  original text  ");
    await Bun.write(dir + "/terms.json", '{"key":"old"}');
    await change("knowledge", { collections: "wiki", action: "sync" });
    const document = async (action: string, name = "guide.md", from = helper) => {
      const start = await call("knowledge", "execute", "", undefined, from);
      const id = start.children[0].getAttribute("sessionid")!;
      const response = await call(
        "knowledge",
        "next",
        id,
        { collections: "wiki", document: name, action },
        from,
      );
      return {
        response,
        save: (body: string) => call("knowledge", "complete", id, { body }, from),
      };
    };
    expect((await document("list")).response.toXMLString()).toContain("terms.json");
    expect((await document("read")).response.toXMLString()).toContain("original text");
    for (const action of ["sync", "edit"])
      expect((await document(action)).response.getAttribute("type")).toBe("error");
    expect((await document("read", "../guide.md")).response.getAttribute("type")).toBe(
      "error",
    );
    const own = await document("edit", "terms.json", "admin@host/r");
    expect((await own.save('{"key":"new"}')).getAttribute("type")).toBe("result");
    const kb = h.agent.knowledge;
    const scope = h.agent.scope("test", "admin@host");
    expect(kb.lookup(scope, "key")[0]).toMatchObject({ body: "new" });
    const malformed = await document("edit", "terms.json", "admin@host/r");
    expect((await malformed.save('{"key":42}')).getAttribute("type")).toBe("error");
    expect(await Bun.file(dir + "/terms.json").text()).toBe('{"key":"new"}');
    expect(kb.lookup(scope, "key")[0]).toMatchObject({ body: "new" });

    await change("delegates", { jid: "helper@host", action: "editor" });
    const stale = await document("edit");
    await Bun.write(dir + "/guide.md", "changed externally");
    expect((await stale.save("overwritten")).getAttribute("type")).toBe("error");
    expect(await Bun.file(dir + "/guide.md").text()).toBe("changed externally");
    const editor = await document("edit");
    expect(editor.response.toXMLString()).toContain("changed externally");
    expect((await editor.save("  updated  \nsecond line")).getAttribute("type")).toBe(
      "result",
    );
    expect(await Bun.file(dir + "/guide.md").text()).toBe("  updated  \nsecond line");
    expect(await kb.search(scope, "updated")).toHaveLength(1);
    expect(await kb.search(scope, "original")).toHaveLength(0);
    await kb.sync("wiki");
    expect(await kb.search(scope, "updated")).toHaveLength(1);
    const pending = await document("edit");
    await change("delegates", { jid: "helper@host", action: "reader" });
    expect((await pending.save("denied")).getAttribute("type")).toBe("error");
    expect(await Bun.file(dir + "/guide.md").text()).toBe("  updated  \nsecond line");
    await change("delegates", { jid: "helper@host", action: "remove" });
    expect(
      (
        await call("knowledge", "execute", "", undefined, helper, "delegated")
      ).getAttribute("type"),
    ).toBe("error");
    const admin = { jid: "guest@host" };

    await change("admins", { ...admin, action: "add" });
    expect(
      commands.filter((c) => c.allowed("guest@host/r")).map((c) => c.name),
    ).toEqual([
      "System status",
      "Manage rooms",
      "Manage my delegates",
      "Configure models",
    ]);
    expect(
      (await call("admins", "execute", "", undefined, "guest@host/r")).getAttribute(
        "type",
      ),
    ).toBe("error");
    const cached = () =>
      call("status", "execute", "", undefined, "guest@host/r", "replay");
    expect((await cached()).getAttribute("type")).toBe("result");
    const session = (
      await call("models", "execute", "", undefined, "guest@host/r")
    ).children[0].getAttribute("sessionid")!;

    expect(
      (await call("models", "next", session, target, "guest@host/other")).getAttribute(
        "type",
      ),
    ).toBe("error");

    await change("admins", { ...admin, action: "remove" });
    expect(
      (await call("models", "next", session, target, "guest@host/r")).getAttribute(
        "type",
      ),
    ).toBe("error");

    expect((await cached()).getAttribute("type")).toBe("error");
    expect(s.scope("control").get("admins")).toBe(2);
    expect(s.scope("control").get("models")).toBe(2);
  } finally {
    await h.close();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
