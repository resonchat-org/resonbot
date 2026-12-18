// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Client } from "xmppts";
import { Parser } from "xmppts/lib/ltx/index";
import {
  Manager,
  MemoryStore,
  PQError,
  namespace,
  devicesNode,
  deviceListXML,
} from "@resonchat/pq-omemo-2";
import { Host } from "../packages/core";
import { config } from "../packages/core/config";
import { State } from "../packages/storage";
import { RoomCrypto, deviceStore } from "../packages/xmpp/pq";

const room = "room@muc.test",
  from = room + "/alice",
  bot = "bot@test";
const cfg = config.parse({
  jid: bot + "/bot",
  owners: ["admin@test"],
  rooms: [{ jid: room, nick: "bot", pq: true }],
  pq: { enabled: true },
});
function hasNativeLibrary() {
  try {
    new Manager({ jid: bot, store: new MemoryStore() });
    return true;
  } catch (error) {
    if (error instanceof PQError && error.kind === "BundledLibraryMissing")
      return false;
    throw error;
  }
}

const status = Parser.parse(
  `<message from="${room}" type="groupchat"><x xmlns="http://jabber.org/protocol/muc#user"><status code="173"/></x></message>`,
);

function fixture() {
  const dir = mkdtempSync("/tmp/rb-pq-");
  const state = new State(dir, bot);
  const client = new Client(cfg.jid, "fixture");
  const occupants = new Map([[from, { jid: "alice@test/mobile" }]]);
  Object.defineProperty(client, "isSessionActive", { value: true });
  Object.defineProperty(client, "XEP0045", {
    value: { rooms: new Map([[room, { selfNick: "bot", occupants }]]) },
  });
  const pq = new RoomCrypto(client, new Host(state, cfg));
  onTestFinished(async () => {
    await pq.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { pq, client, state, occupants };
}

const disco = (extra = "") =>
  Parser.parse(
    `<iq type="result" from="${room}"><query xmlns="http://jabber.org/protocol/disco#info"><feature var="muc_nonanonymous"/>${extra}</query></iq>`,
  );

describe("PQ room authorization", () => {
  for (const reason of ["conflicting discovery", "privacy change", "leave"]) {
    test("does not publish after " + reason, async () => {
      const { pq, client } = fixture();
      let count = 0;
      client.sendAsync = async () => {
        count++;
        return disco(
          reason === "conflicting discovery"
            ? '<feature var="muc_semianonymous"/>'
            : "",
        );
      };
      const pending = pq.join(room);
      if (reason === "privacy change") pq.status(status);
      if (reason === "leave") pq.leave(room);
      await pending;
      expect(count).toBe(1);
    });
  }

  test("does not overwrite a device list after an IQ error", async () => {
    const { pq, client, state } = fixture();
    let count = 0;
    client.sendAsync = async () =>
      ++count === 1
        ? disco()
        : Parser.parse(`<iq type="error" from="${bot}"><error type="auth"/></iq>`);
    await pq.join(room);
    expect(count).toBe(2);
    expect(deviceStore(state).load("local")).toBeUndefined();
  });
  test.skipIf(!hasNativeLibrary())(
    "rejects a reassigned nick and revokes capture on a privacy change",
    async () => {
      const { pq, client, state, occupants } = fixture();
      const store = deviceStore(state);
      const saved = new Manager({ store, jid: bot });
      client.sendAsync = async (iq) => {
        if (iq.getAttribute("to") === room) return disco();
        if (iq.getAttribute("type") === "set")
          return Parser.parse(`<iq type="result" from="${bot}"/>`);
        return Parser.parse(
          `<iq type="result" from="${bot}"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="${devicesNode}"><item id="current">${deviceListXML([saved.address.id])}</item></items></pubsub></iq>`,
        );
      };
      await pq.join(room);
      expect(
        new Manager({ store: deviceStore(state), jid: bot }).fingerprint(),
      ).toEqual(saved.fingerprint());
      const msg = Parser.parse(
        `<message><body>decoy</body><encrypted xmlns="${namespace}"/></message>`,
      );
      const sealed = pq.capture(msg, from)!;
      expect(sealed.toXMLString()).not.toContain("decoy");
      occupants.set(from, { jid: "other@test/new" });
      expect(pq.open(sealed, "1")).toBeUndefined();
      pq.status(status);
      expect(pq.capture(msg, from)).toBeUndefined();
    },
  );
});

test.skipIf(!hasNativeLibrary())(
  "PQ replies keep translation extensions and body inside encryption",
  async () => {
    const { pq, client, state } = fixture();
    const saved = new Manager({ store: deviceStore(state), jid: bot });
    const alice = new Manager({
      store: new MemoryStore(),
      jid: "alice@test",
      trustOnFirstUse: true,
    });
    client.sendAsync = async (iq) => {
      const owner = iq.getAttribute("to");
      if (owner === room) return disco();
      if (iq.getAttribute("type") === "set")
        return Parser.parse(`<iq type="result" from="${bot}"/>`);
      const id = owner === bot ? saved.address.id : alice.address.id;
      return Parser.parse(
        `<iq type="result" from="${owner}"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="${devicesNode}"><item id="current">${deviceListXML([id])}</item></items></pubsub></iq>`,
      );
    };
    await pq.join(room);
    const sent: string[] = [];
    client.send = (stanza) => {
      sent.push(typeof stanza === "string" ? stanza : stanza.toXMLString());
    };
    alice.buildSession(saved.address, saved.bundle());
    const payload = alice.encrypt({
      to: room,
      recipients: [bot],
      content: { body: "original" },
    });
    const msg = Parser.parse(
      `<message id="client"><stanza-id xmlns="urn:xmpp:sid:0" by="${room}" id="parent"/>${payload}</message>`,
    );
    const event = pq.open(pq.capture(msg, from)!, "local")!;
    expect(event.xml.getAttribute("id")).toBe("parent");
    await event.reply("> original\n\ntranslated", {
      parent: "parent",
      quoteLength: 11,
      language: "en",
      signal: new AbortController().signal,
      extra: [
        Parser.parse(
          '<x xmlns="urn:xmpp:langtrans"><translation destination_lang="en"/></x>',
        ),
        Parser.parse('<peertrans xmlns="urn:resonchat:peertrans:0" priority="3"/>'),
      ],
    });
    for (const raw of sent) {
      const stanza = Parser.parse(raw);
      const group = stanza.getAttribute("type") === "groupchat";
      const result = alice.decrypt({
        from: bot,
        to: group ? room : "alice@test",
        xml: stanza.getElementsByTagNameNS(namespace, "encrypted")[0].toXMLString(),
      });
      if (!group) continue;
      expect(raw).not.toMatch(/original|translated|langtrans|peertrans/);
      expect(stanza.getElementsByTagName("reply")[0].getAttribute("id")).toBe("parent");
      expect(result.content.body).toContain("translated");
      expect(result.content.language).toBe("en");
      expect(result.content.extra?.join("")).toContain("peertrans");
    }
    expect(sent.at(-1)).toContain("groupchat");
  },
);
