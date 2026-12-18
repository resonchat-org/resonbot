// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { serialize, deserialize } from "node:v8";
import { resolve } from "node:path";
import {
  Manager,
  namespace,
  devicesNode,
  bundlesNode,
  canSend,
  deviceListXML,
  parseDeviceList,
  fallbackBody,
  emeName,
  type Store,
} from "@resonchat/pq-omemo-2";
import type { Client } from "xmppts";
import { Parser, XMPPElement as El } from "xmppts/lib/ltx/index";
import { Iq } from "xmppts/lib/stanza";
import { Pubsub } from "xmppts/lib/plugins/xep0060/pubsub";
import { Disco } from "xmppts/lib/plugins/xep0030/disco";
import { parentId, attachReply } from "./reply";
import type { Event, Host, ReplyOptions } from "../core";
import type { State } from "../storage";

const muc = "http://jabber.org/protocol/muc#user";
const eme = "urn:xmpp:eme:0";
const fail = (): never => {
  throw Error("PQ request rejected");
};

export function deviceStore(state: State): Store {
  const { db, account } = state;
  db.exec(
    "CREATE TABLE IF NOT EXISTS pq_records(account TEXT,k TEXT,v BLOB NOT NULL,PRIMARY KEY(account,k))",
  );
  const get = db.query<{ v: Uint8Array }, [string, string]>(
    "SELECT v FROM pq_records WHERE account=? AND k=?",
  );
  const put = db.query("INSERT OR REPLACE INTO pq_records VALUES(?,?,?)");
  const del = db.query("DELETE FROM pq_records WHERE account=? AND k=?");
  return {
    load(k) {
      const row = get.get(account, k);
      if (!row) return;
      const record = deserialize(row.v);
      if (!record || typeof record !== "object") throw new Error("Invalid PQ record");
      return record;
    },
    commit: db.transaction((records: ReadonlyMap<string, object | null>) => {
      for (const [k, v] of records)
        if (v) put.run(account, k, serialize(v));
        else del.run(account, k);
    }),
  };
}

function one(parent: El, name: string, ns: string) {
  const children = Array.from(parent.children);
  if (
    children.length !== 1 ||
    children[0].localName !== name ||
    children[0].namespaceURI !== ns
  )
    return fail();
  return children[0];
}

class Pep {
  constructor(private client: Client) {}

  private async query(iq: El, owner: string, missing = false) {
    const response = await this.client.sendAsync(iq);
    const from = response.getAttribute("from");
    if (from !== owner && !(owner === this.client.jid.bare && !from)) return fail();
    if (response.getAttribute("type") === "result") return response;
    if (
      missing &&
      Array.from(response.children).some(
        (e) =>
          e.localName === "error" &&
          Array.from(e.children).some(
            (c) =>
              c.localName === "item-not-found" &&
              c.namespaceURI === "urn:ietf:params:xml:ns:xmpp-stanzas",
          ),
      )
    )
      return;
    return fail();
  }

  async fetch(owner: string, node: string, id: string) {
    const reply = await this.query(
      Pubsub.createRetrieveItemsIq(owner, node, undefined, [id]),
      owner,
      node === devicesNode,
    );
    if (!reply) return;
    const items = one(one(reply, "pubsub", Pubsub.NS.BASE), "items", Pubsub.NS.BASE);
    if (items.getAttribute("node") !== node) return fail();
    if (!items.children.length && node === devicesNode) return;
    const item = one(items, "item", Pubsub.NS.BASE);
    if (item.getAttribute("id") !== id) return fail();
    return one(
      item,
      node === devicesNode ? "devices" : "bundle",
      namespace,
    ).toXMLString();
  }

  async devices(owner: string) {
    const xml = await this.fetch(owner, devicesNode, "current");
    return xml === undefined ? [] : parseDeviceList(xml);
  }

  async publish(node: string, id: string, xml: string) {
    const publish = El.createElement("publish", { node });
    publish
      .appendChild(El.createElement("item", { id }))
      .appendChild(Parser.parse(xml));
    const options = Pubsub.createPublishOptionsEl({
      accessModel: "open",
      ...(node === bundlesNode ? { maxItems: "max" as const } : {}),
    });
    const owner = this.client.jid.bare;
    await this.query(Pubsub.createPublishIq(publish, options, owner), owner);
  }

  async nonAnonymous(room: string) {
    const reply = await this.query(Iq.createIq("get", room, Disco.NS.DISCO_INFO), room);
    const query = one(reply!, "query", Disco.NS.DISCO_INFO);
    const features = new Set(
      Array.from(query.children)
        .filter(
          (c) => c.localName === "feature" && c.namespaceURI === Disco.NS.DISCO_INFO,
        )
        .map((c) => c.getAttribute("var")),
    );
    return (
      !query.getAttribute("node") &&
      features.has("muc_nonanonymous") &&
      !["muc_semianonymous", "muc_anonymous", "muc_fullyanonymous"].some((f) =>
        features.has(f),
      )
    );
  }
}

export class RoomCrypto {
  private readonly pep: Pep;
  private readonly enabled: Set<string>;
  private readonly allowed = new Map<string, symbol>();
  private readonly checking = new Map<string, symbol>();
  private manager?: Manager;
  private publication?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private refresh = false;
  private generation = 0;

  constructor(
    private client: Client,
    private host: Host,
  ) {
    this.pep = new Pep(client);
    this.enabled = new Set(host.config.rooms.filter((r) => r.pq).map((r) => r.jid));
    client.on("connection:lost", () => this.reset());
    client.on("presence", (p) => {
      if (p.type === "unavailable" && p.muc?.statuses?.includes("110"))
        this.leave(p.from.bare);
    });
  }

  private audit(action: string) {
    this.host.state.audit("system", "pq", action);
  }

  reset() {
    this.checking.clear();
    this.allowed.clear();
    this.generation++;
    clearTimeout(this.timer);
  }

  leave(room: string) {
    this.checking.delete(room);
    this.allowed.delete(room);
    if (!this.allowed.size) clearTimeout(this.timer);
  }

  configured(room: string) {
    return this.enabled.has(room);
  }

  async join(room: string) {
    if (!this.configured(room)) return;
    const token = Symbol();
    this.allowed.delete(room);
    // A leave or a privacy change invalidates even an outstanding disco request.
    this.checking.set(room, token);
    try {
      if (!(await this.pep.nonAnonymous(room))) return this.audit("room-denied");
      if (
        this.checking.get(room) !== token ||
        !this.client.isSessionActive ||
        !this.client.XEP0045?.rooms.get(room)?.selfNick
      )
        return;
      this.allowed.set(room, token);
      await this.publish();
    } catch {
      this.audit("discovery-failed");
    } finally {
      if (this.checking.get(room) === token) this.checking.delete(room);
    }
  }

  status(xml: El) {
    const room = xml.getAttribute("from") ?? "";
    if (!this.configured(room) || xml.getAttribute("type") !== "groupchat") return;
    for (const x of Array.from(xml.children)) {
      if (x.localName !== "x" || x.namespaceURI !== muc) continue;
      if (
        Array.from(x.children).some(
          (c) =>
            c.localName === "status" &&
            ["104", "172", "173", "174"].includes(c.getAttribute("code") ?? ""),
        )
      )
        this.leave(room);
    }
  }

  // Coalesce one-time key replenishment with periodic rotation. Only one
  // publish IQ may be in flight, so an older bundle cannot win the race.
  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (this.allowed.size) this.timer = setTimeout(() => void this.publish(), ms);
  }

  private publish() {
    if (this.publication) {
      this.refresh = true;
      return this.publication;
    }
    const generation = this.generation;
    const valid = () =>
      generation === this.generation &&
      this.allowed.size &&
      this.client.isSessionActive;
    this.refresh = false;
    let delay = 86400000;
    this.publication = (async () => {
      const jid = this.client.jid.bare;
      if (!this.manager) {
        const store = deviceStore(this.host.state);
        const reservedDeviceIds = store.load("local")
          ? []
          : await this.pep.devices(jid);
        if (!valid()) return;
        const { library } = this.host.config.pq!;
        this.manager = new Manager({
          store,
          jid,
          reservedDeviceIds,
          library: library ? resolve(library) : undefined,
          trustOnFirstUse: true,
        });
      }
      const m = this.manager;
      await this.pep.publish(bundlesNode, String(m.address.id), m.bundle());
      if (!valid()) return;
      const ids = await this.pep.devices(jid);
      if (!valid()) return;
      if (!ids.includes(m.address.id)) {
        ids.push(m.address.id);
        await this.pep.publish(devicesNode, "current", deviceListXML(ids));
      }
      if (valid()) m.registerDevices(jid, ids);
    })()
      .catch(() => {
        this.audit("publish-failed");
        delay = 60000;
      })
      .finally(() => {
        this.publication = undefined;
        this.schedule(this.refresh ? 1000 : delay);
      });
    return this.publication;
  }

  private sender(from: string) {
    const [room] = from.split("/");
    const current = this.client.XEP0045?.rooms.get(room);
    if (
      !this.client.isSessionActive ||
      !this.allowed.has(room) ||
      !current?.selfNick ||
      from === room + "/" + current.selfNick
    )
      return;
    const real = current.occupants.get(from)?.jid?.split("/")[0].toLowerCase();
    if (
      real &&
      /^[^@\s]+@[^@\s]+$/.test(real) &&
      real !== this.client.jid.bare.toLowerCase()
    )
      return real;
  }

  // Bind the queued ciphertext to the observed occupant, never to a wire-supplied JID.
  capture(xml: El, from: string) {
    const real = this.sender(from);
    if (!real || !this.manager) return;
    const all = Array.from(xml.getElementsByTagName("encrypted"));
    const payload = all[0];
    if (
      all.length !== 1 ||
      payload.namespaceURI !== namespace ||
      !Array.from(xml.children).includes(payload)
    )
      return;
    const markers = Array.from(xml.getElementsByTagName("encryption"));
    if (
      markers.length > 1 ||
      markers.some(
        (m) => m.namespaceURI !== eme || m.getAttribute("namespace") !== namespace,
      )
    )
      return;
    const stored = El.createElementNS("jabber:client", "message", {
      from,
      type: "groupchat",
      "pq-sender": real,
    });
    const parent = parentId(xml, from.split("/")[0]);
    if (parent) stored.setAttribute("id", parent);
    stored.appendChild(payload.cloneNode(true));
    return stored;
  }

  private send(
    to: string,
    type: "chat" | "groupchat",
    xml: string,
    reply?: { from: string; options: ReplyOptions },
  ) {
    const message = El.createElementNS("jabber:client", "message", {
      to,
      type,
      id: crypto.randomUUID(),
    });
    if (type === "groupchat")
      message.appendChild(El.createElement("body")).textContent = fallbackBody;
    message.appendChild(
      El.createElementNS(eme, "encryption", { namespace, name: emeName }),
    );
    message.appendChild(Parser.parse(xml));
    if (reply) attachReply(message, reply.from, reply.options);
    message.appendChild(El.createElementNS("urn:xmpp:hints", "store"));
    this.client.send(message);
  }

  open(xml: El, id: string): Event | undefined {
    const from = xml.getAttribute("from")!,
      room = from.split("/")[0];
    const real = this.sender(from),
      m = this.manager,
      token = this.allowed.get(room);
    if (!m || !token || !real || real !== xml.getAttribute("pq-sender")) return;
    const result = m.decrypt({
      from: real,
      to: room,
      xml: one(xml, "encrypted", namespace).toXMLString(),
    });
    if (result.republishBundle) this.schedule(1000);
    if (!canSend(result.trust)) return;
    if (result.completionDue || result.heartbeatDue) {
      try {
        this.send(real, "chat", m.encryptKeyTransport(result.sender));
      } catch {
        this.audit("completion-failed");
      }
    }
    const { body, language, extra } = result.content;
    if (
      !body ||
      extra?.some((raw) => {
        const e = Parser.parse(raw);
        return (
          e.localName === "peertrans" && e.namespaceURI === "urn:resonchat:peertrans:0"
        );
      })
    )
      return;
    const clean = El.createElementNS("jabber:client", "message", {
      from,
      type: "groupchat",
    });
    const parent = xml.getAttribute("id");
    if (parent) clean.setAttribute("id", parent);
    const text = clean.appendChild(El.createElement("body"));
    if (language) text.setAttribute("xml:lang", language);
    text.textContent = body;

    const check = () => {
      if (this.allowed.get(room) !== token || this.sender(from) !== real) fail();
    };
    const owners = new Set([...result.owners, real]);
    const audience = new Set<string>();
    for (const occupant of this.client.XEP0045!.rooms.get(room)!.occupants.keys()) {
      const jid = this.sender(occupant);
      if (jid && owners.has(jid)) audience.add(jid);
    }

    return {
      type: "message",
      room: true,
      from,
      conversation: room,
      xml: clean,
      id,
      body,
      pq: {
        recipients: Object.freeze([...audience].sort()),
        sender: real,
        deviceId: result.sender.id,
        fingerprint: result.fingerprint,
      },
      reply: (value, options) => {
        const job = this.reply(
          room,
          value,
          audience,
          check,
          options && { from, options },
        );
        void job.catch(() => this.audit("reply-failed"));
        return job;
      },
    };
  }

  private async reply(
    room: string,
    text: string,
    audience: Set<string>,
    check: () => void,
    reply?: { from: string; options: ReplyOptions },
  ) {
    const m = this.manager!;
    const validate = () => {
      reply?.options.signal.throwIfAborted();
      check();
      const present = new Set(
        Array.from(this.client.XEP0045!.rooms.get(room)!.occupants.keys(), (k) =>
          this.sender(k),
        ),
      );
      if (!audience.size || Array.from(audience).some((j) => !present.has(j))) fail();
    };
    // The parent can narrow the audience, never expand it beyond current real occupants.
    for (const owner of [...audience, m.address.jid]) {
      validate();
      const ids = await this.pep.devices(owner);
      validate();
      const { needSession } = m.registerDevices(owner, ids);
      for (const id of needSession) {
        const bundle = await this.pep.fetch(owner, bundlesNode, String(id));
        validate();
        if (!bundle) return fail();
        m.ensureSession({ jid: owner, id }, bundle);
      }
    }
    validate();
    this.send(
      room,
      "groupchat",
      m.encrypt({
        to: room,
        recipients: [...audience],
        content: {
          body: text,
          language: reply?.options.language,
          extra: reply?.options.extra.map((el) => el.toXMLString()),
        },
      }),
      reply,
    );
  }

  async close() {
    this.reset();
    await this.publication;
  }
}
