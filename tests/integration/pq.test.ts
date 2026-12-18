// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Client } from "xmppts";
import { Parser, XMPPElement as El } from "xmppts/lib/ltx/index";
import { Pubsub } from "xmppts/lib/plugins/xep0060/pubsub";
import {
  Manager,
  MemoryStore,
  namespace,
  devicesNode,
  bundlesNode,
  deviceListXML,
  parseDeviceList,
} from "@resonchat/pq-omemo-2";
import { FixtureHost } from "../fixtures/host";
import { config } from "../../packages/core/config";
import { Channel } from "../../packages/xmpp";
import { State } from "../../packages/storage";

const password = process.env.RB_LIVE_PASSWORD;
describe("PQ-OMEMO2 on Prosody", () => {
  test.skipIf(!password || !process.env.RB_LIVE_PQ)(
    "PEP publication, MUC decryption, plugin isolation and encrypted replies",
    async () => {
      const dir = mkdtempSync("/tmp/reson-pq-");
      const room = "pq" + crypto.randomUUID() + "@muc.localhost";
      const cfg = config.parse({
        jid: "robot@localhost/bot",
        owners: ["owner@localhost"],
        host: "127.0.0.1",
        port: 15222,
        passwordEnv: "RB_LIVE_PASSWORD",
        data: dir,
        pq: { enabled: true, plugins: ["echo"] },
        rooms: [{ jid: room, nick: "bot", pq: true, auto: false }],
      });
      const state = new State(dir, "robot@localhost"),
        host = new FixtureHost(state, cfg);
      const channel = new Channel(host);
      const alice = new Client("owner@localhost/alice", password!, {
        host: cfg.host,
        port: cfg.port,
        tls: true,
        reconnect: false,
      });
      alice.registerPlugin("XEP0030");
      alice.registerPlugin("XEP0045");
      const manager = new Manager({
        jid: cfg.owners[0],
        store: new MemoryStore(),
        trustOnFirstUse: true,
      });
      const events: string[] = [];
      const online = (c: Client) =>
        new Promise<void>((ok, fail) => {
          c.once("session:start", ok);
          c.on("error", fail);
        });
      host.fixtures.push(
        ...["echo", "other"].map((id) => ({
          id,
          setup(ctx: import("../../packages/core").PluginContext) {
            ctx.events.on("message", async (e) => {
              if (e.conversation !== room || !e.body) return;
              events.push(id + ":" + e.body);
              if (e.pq && id === "echo") {
                expect(e.execution?.trust).toBe("private");
                expect(e.pq.recipients).toContain(cfg.owners[0]);
                expect(e.actor.user?.jid).toBe(cfg.owners[0]);
                expect(e.actor.canManage(ctx.bot)).toBe(false);
                expect(e.xml.toXMLString()).not.toContain("decoy");
                await e.reply("reply: " + e.body);
              }
            });
          },
        })),
      );
      try {
        await host.start();
        await Promise.all([
          online(alice),
          online(channel.client),
          channel.start(),
          alice.connect(),
        ]);
        alice.setPresence({});
        await channel.room(room, "bot", "join");
        expect(
          state.db.query("select result from audit where action='pq'").all(),
        ).toEqual([]);
        await alice.XEP0045!.join(room, "alice", { maxstanzas: 0 }, 3000);
        async function publish(node: string, id: string, value: string) {
          const el = El.createElement("publish", { node });
          el.appendChild(El.createElement("item", { id })).appendChild(
            Parser.parse(value),
          );
          const result = await alice.sendAsync(
            Pubsub.createPublishIq(
              el,
              Pubsub.createPublishOptionsEl({
                accessModel: "open",
                ...(node === bundlesNode ? { maxItems: "max" as const } : {}),
              }),
            ),
            3000,
          );
          expect(result.getAttribute("type")).toBe("result");
        }
        await publish(bundlesNode, String(manager.address.id), manager.bundle());
        await publish(devicesNode, "current", deviceListXML([manager.address.id]));
        const bot = "robot@localhost";
        async function read(node: string, id: string, tag: string) {
          const iq = Pubsub.createRetrieveItemsIq(bot, node, undefined, [id]);
          const result = await alice.sendAsync(iq, 3000);
          return result.getElementsByTagNameNS(namespace, tag)[0].toXMLString();
        }
        const ids = parseDeviceList(await read(devicesNode, "current", "devices"));
        const id = ids.at(-1)!;
        manager.buildSession(
          { jid: bot, id },
          await read(bundlesNode, String(id), "bundle"),
        );
        const received: string[] = [];
        alice.on("message", (msg) => {
          const encrypted = msg.xml.getElementsByTagNameNS(namespace, "encrypted")[0];
          if (
            !encrypted ||
            (![room + "/bot", bot].includes(msg.from.full) && msg.from.bare !== bot)
          )
            return;
          const group = msg.from.bare === room;
          if (group && msg.xml.toXMLString().includes("private")) received.push("leak");
          const result = manager.decrypt({
            from: bot,
            to: group ? room : cfg.owners[0],
            xml: encrypted.toXMLString(),
          });
          received.push(result.content.body ?? "completion");
        });
        const xml = manager.encrypt({
          to: room,
          recipients: [bot],
          content: { body: "private" },
        });
        for (const mid of ["one", "two"])
          alice.send(
            `<message type="groupchat" to="${room}" id="${mid}"><body>decoy</body>${xml}</message>`,
          );
        for (let i = 0; i < 100 && received.length < 2; i++) await Bun.sleep(40);
        expect(events).toEqual(["echo:private"]);
        expect(received).toEqual(["completion", "reply: private"]);
      } finally {
        alice.disconnect();
        await channel.stop();
        await host.close();
        state.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    15000,
  );
});
