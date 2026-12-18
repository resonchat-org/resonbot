// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Client } from "xmppts";
import { FixtureHost } from "../fixtures/host";
import { config } from "../../packages/core/config";
import { State } from "../../packages/storage";
import { Channel } from "../../packages/xmpp";
import { models, fake } from "../fixtures/agent";
import { Runtime } from "../../packages/agent";

const pass = process.env.RB_LIVE_PASSWORD;

test.skipIf(!pass)(
  "Prosody STARTTLS, Direct TLS, rooms, discovery and commands",
  async () => {
    const dir = mkdtempSync("/tmp/reson-live-");
    const laya = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ answers: { docs: { type: "noul", noul: 0.99 } } }),
    });

    const cfg = config.parse({
      models,
      decisions: { local: { url: "http://127.0.0.1:" + laya.port, model: "laya" } },
      collections: { wiki: { type: "local", owner: "owner@localhost", dir } },
      jid: "robot@localhost/bot",
      owners: ["owner@localhost"],
      host: "127.0.0.1",
      port: 15222,
      passwordEnv: "RB_LIVE_PASSWORD",
      data: dir,
    });

    const state = new State(dir, "robot@localhost");
    const host = new FixtureHost(state, cfg, new Runtime(models, fake(1)));

    const channel = new Channel(host);
    const received: string[] = [];
    const room = {
      type: "room" as const,
      jid: "identity-" + crypto.randomUUID() + "@muc.localhost",
    };
    const nodeId = "urn:resonbot:probe:room";

    host.fixtures.push({
      id: "probe",

      setup(ctx) {
        ctx.commands.register({
          node: nodeId,
          name: "Room owner probe",
          subject: room,
          access: "owner",
          run: (_, actor) => ({ note: actor.of(room).relation }),
        });
        ctx.events.on("message", async (e) => {
          if (e.body === "query") {
            const notes = e.agent.memory;
            const term = e.agent.knowledge.lookup("key", "en");
            const decide = e.agent.decision(e.body, {
              docs: { type: "noul", instructions: "need documentation?" },
            });

            const route = e.agent.select(
              await decide(),
              {
                model: "local",
                models: ["local"],
                tools: ["knowledge_search"],
                sources: [],
              },
              { threshold: 0.8, tags: { knowledge_search: ["docs"] } },
            );

            const result = await e.agent.run({
              policy: "OneLookup",
              model: route.model,
              tools: route.tools,
              prompt: JSON.stringify([term, notes.assemble(), e.body]),
            });

            notes.append({
              role: "user",
              content: e.body,
              timestamp: Date.now(),
            });
            e.reply(result.text);

            return;
          }
          if (e.body) received.push(e.body);
        });
      },
    });

    const admin = new Client("owner@localhost/test", pass!, {
      host: cfg.host,
      port: cfg.port,
      tls: true,
      reconnect: false,
    });

    admin.registerPlugin("XEP0004");
    admin.registerPlugin("XEP0030");
    admin.registerPlugin("XEP0050");
    admin.registerPlugin("XEP0045");
    const online = (client: Client) =>
      new Promise<void>((resolve, reject) => {
        client.on("session:start", resolve);
        client.on("error", reject);
      });

    try {
      await host.start();
      const actor = host.identity.direct("owner@localhost");
      const selection = {
        models: ["local"],
        model: "local",
        tools: ["knowledge_search"],
        decision: "local",
      };
      host.agent.models.allocate(actor, actor.user!, selection);
      host.agent.models.select(actor, "probe", actor.user!, selection);
      host.agent.collections.bind(actor, "probe", actor.user!, "wiki", true);
      await Bun.write(dir + "/terms.json", '{"key":{"en":"Key"}}');
      await Bun.write(dir + "/intro.md", "Key exchange 🔑");
      await host.agent.knowledge.sync("wiki");
      await Promise.all([
        online(channel.client),
        online(admin),
        channel.start(),
        admin.connect(),
      ]);
      admin.setPresence({});

      for (const id of ["a", "a", "b"])
        admin.send(
          `<message to="${cfg.jid}" type="chat" id="${id}"><body>${id}</body></message>`,
        );

      admin.send(
        `<message to="${cfg.jid}" type="chat" id="private"><body>hidden</body><encrypted xmlns="urn:xmpp:omemo:2"/></message>`,
      );

      await Bun.sleep(200);
      expect(received).toEqual(["a", "b"]);
      const answer = new Promise<string>((resolve) =>
        admin.on("message", (m) => {
          if (m.body) resolve(m.body);
        }),
      );

      admin.sendMsg(cfg.jid, "query", "chat");
      expect(await answer).toBe("ok");
      expect(host.agent.runtime.stats.calls).toBe(1);
      expect(host.agent.decisions.stats).toEqual({
        requests: 1,
        failed: 0,
      });
      expect(
        host.agent.memory.assemble(host.agent.scope("probe", "owner@localhost").memory),
      ).toContain("query");

      const cmd = admin.XEP0050!;

      expect(await cmd.list(cfg.jid)).toHaveLength(6);
      expect(await channel.client.XEP0050!.list(cfg.jid)).toHaveLength(0);
      expect(
        (await cmd.execute(cfg.jid, "urn:resonbot:status")).getAttribute("status"),
      ).toBe("completed");

      const knowledgeNode = "urn:resonbot:knowledge";
      const editSession = (await cmd.execute(cfg.jid, knowledgeNode)).getAttribute(
        "sessionid",
      )!;
      const form = await cmd.execute(cfg.jid, knowledgeNode, "next", editSession, {
        type: "submit",
        fields: [
          { var: "action", values: ["edit"] },
          { var: "collections", values: ["wiki"] },
          { var: "document", values: ["intro.md"] },
        ],
      });
      expect(form.toXMLString()).toContain("Key exchange");
      await cmd.execute(cfg.jid, knowledgeNode, "complete", editSession, {
        type: "submit",
        fields: [
          {
            var: "body",
            type: "text-multi",
            values: ["# Revised", "", "中文 & <test>"],
          },
        ],
      });
      expect(await Bun.file(dir + "/intro.md").text()).toBe(
        "# Revised\n\n中文 & <test>",
      );
      await admin.XEP0045!.join(room.jid, "founder", { maxstanzas: 0 });
      await channel.room(room.jid, "testbot", "join");
      expect(await cmd.list(cfg.jid)).toHaveLength(8);
      expect((await cmd.execute(cfg.jid, nodeId)).toXMLString()).toContain(">owner<");
      const second = "second-" + crypto.randomUUID() + "@muc.localhost";
      await admin.XEP0045!.join(second, "founder", { maxstanzas: 0 });
      await channel.room(second, "testbot", "join");

      const memory = (jid: string) => host.agent.scope("probe", jid).memory;
      const contextCommand = async (action: string, jid: string) => {
        const node = "urn:resonbot:contexts";
        const start = await cmd.execute(cfg.jid, node);
        const session = start.getAttribute("sessionid")!;
        await cmd.execute(cfg.jid, node, "next", session, {
          type: "submit",
          fields: [
            { var: "host", values: [room.jid] },
            { var: "jid", values: [jid] },
            { var: "action", values: [action] },
          ],
        });
        await cmd.execute(cfg.jid, node, "complete", session);
      };
      await contextCommand("invite", second);
      expect(memory(second)).not.toBe(memory(room.jid));
      await contextCommand("accept", second);
      expect(memory(second)).toBe(memory(room.jid));
      await contextCommand("leave", second);
      expect(memory(second)).not.toBe(memory(room.jid));
      await channel.room(second, "testbot", "leave");
      await channel.room(room.jid, "testbot", "leave");
      expect(await cmd.list(cfg.jid)).toHaveLength(6);

      await expect(cmd.execute(cfg.jid, "urn:resonbot:plugins")).rejects.toThrow();
      expect(host.active.has("probe")).toBe(true);
      expect(host.agent.tools.has("memory_search")).toBe(true);
      await channel.room("test@muc.localhost", "testbot", "join");
      await channel.room("test@muc.localhost", "testbot", "leave");
      expect(state.stream(() => {}).load()?.previd).toBeTruthy();
      await channel.stop();
      const direct = new Channel(
        new FixtureHost(state, { ...cfg, directTLS: true, port: 15223 }),
      );

      try {
        await Promise.all([online(direct.client), direct.start()]);
        await direct.client.XEP0030!.getServerFeatures();
      } finally {
        await direct.stop();
      }
    } finally {
      laya.stop(true);
      admin.disconnect();
      await channel.stop();
      await host.close();
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);

test.skipIf(!pass)(
  "restore SM after ungraceful child exit, reject an unknown stream",
  async () => {
    const dir = mkdtempSync("/tmp/reson-resume-");
    const child = Bun.spawn([process.execPath, "tests/fixtures/crash.ts", dir], {
      stderr: "inherit",
    });

    expect(await child.exited).toBe(42);
    await Bun.sleep(150);
    const cfg = config.parse({
      jid: "robot@localhost/crash",
      owners: ["owner@localhost"],
      host: "127.0.0.1",
      port: 15222,
      passwordEnv: "RB_LIVE_PASSWORD",
      data: dir,
    });

    const state = new State(dir, "robot@localhost");
    const store = state.stream(() => {});

    const snapshot = store.load()!;

    try {
      for (const valid of [true, false]) {
        if (!valid) store.save({ ...snapshot, previd: "missing-stream" });

        const ch = new Channel(new FixtureHost(state, cfg));
        const ready = new Promise<void>((resolve, reject) => {
          ch.client.on("session:start", resolve);
          ch.client.on("error", reject);
        });

        try {
          await Promise.all([ready, ch.start()]);
          await Bun.sleep(150);
          expect(ch.client.XEP0198!.resumed).toBe(valid);
          expect(store.load()?.previd === snapshot.previd).toBe(valid);
        } finally {
          await ch.stop();
        }

        expect(store.load()).toBeUndefined();
      }
    } finally {
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20000,
);

test.skipIf(!pass)(
  "built Bun process reads TOML, logs in, handles SIGTERM and clears SM",
  async () => {
    const dir = mkdtempSync("/tmp/reson-dist-");

    await Bun.write(
      dir + "/config.toml",
      `jid="robot@localhost/dist"
owners=["owner@localhost"]
host="127.0.0.1"
port=15222
passwordEnv="RB_LIVE_PASSWORD"
data="${dir}"`,
    );

    const child = Bun.spawn([process.execPath, "dist/main.js", dir + "/config.toml"], {
      stderr: "inherit",
    });

    try {
      for (
        let i = 0;
        i < 50 && !(await Bun.file(dir + "/resonbot.sqlite").exists());
        i++
      )
        await Bun.sleep(50);

      const state = new State(dir, "robot@localhost");

      try {
        for (let i = 0; i < 80 && !state.stream(() => {}).load(); i++)
          await Bun.sleep(50);
        expect(state.stream(() => {}).load()?.previd).toBeTruthy();
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
        expect(state.stream(() => {}).load()).toBeUndefined();
      } finally {
        state.close();
      }
    } finally {
      if (child.exitCode === null) child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  12000,
);
