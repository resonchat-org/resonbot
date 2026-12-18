// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { plainReply, roomId } from "./reply";
import type { Actor } from "../control/identity";
import { RoomCrypto } from "./pq";
import { Client } from "xmppts";
import { Parser, type XMPPElement as El } from "xmppts/lib/ltx/index";
import Direct from "xmppts/lib/transport/tcp-direct";
import { Control, isCommand } from "../control/commands";
import { key } from "../storage";
import { secret, room } from "../core/config";
import type { Host, Event } from "../core";
import type { z } from "zod";

type Room = z.infer<typeof room>;

export function encrypted(x: El): boolean {
  return (
    ["encrypted", "encryption"].includes(x.localName) ||
    x.namespaceURI === "jabber:x:encrypted" ||
    Array.from(x.children).some(encrypted)
  );
}

export function identity(x: El) {
  if (encrypted(x)) return;
  return routing(x);
}

function routing(x: El) {
  const from = x.getAttribute("from") ?? "";
  const bare = from.split("/")[0];

  const type = x.getAttribute("type");

  if (!from || type === "error" || !["message", "presence", "iq"].includes(x.localName))
    return;

  const room = type === "groupchat";

  if (
    x.localName === "message" &&
    (x.getElementsByTagNameNS("urn:xmpp:delay", "delay").length ||
      x.getElementsByTagNameNS("urn:xmpp:forward:0", "forwarded").length)
  )
    return;

  const sid = room && roomId(x, bare);
  const stable = sid || x.getAttribute("id");
  const id = key(x.localName, sid ? bare : from, stable || crypto.randomUUID());

  return { from, conversation: bare, room, id };
}

export interface Moderation {
  ban(room: string, jid: string, reason: string): Promise<unknown>;
  retract(room: string, id: string, reason: string): Promise<unknown>;
}

export class Channel {
  client: Client;
  control: Control;
  private active = new Map<string, Promise<void>>();
  private inFlight = new Set<string>();
  // Keep live occupant evidence out of the durable inbox. A replay after restart
  // must never acquire the identity of a new occupant using the old nickname.
  private senders = new Map<string, Actor>();
  private captured = new WeakSet<El>();
  private draining = false;
  private closed = false;
  private pq?: RoomCrypto;
  private initializing = false;
  private rooms: import("../storage").Store;
  private sweep?: ReturnType<typeof setInterval>;

  constructor(private host: Host) {
    const { config: c, state } = host;

    this.rooms = state.scope("rooms");

    for (const r of c.rooms) if (!this.rooms.get(r.jid)) this.rooms.set(r.jid, r);
    const x = (this.client = new Client(c.jid, secret(c.passwordEnv), {
      host: c.host,
      port: c.port,
      tls: true,
      reconnect: true,
      reconnectMaxAttempts: Infinity,
    }));

    if (c.directTLS)
      x.registerTransport(
        "xmpp",
        ({ jid, password, sink, ...endpoint }) =>
          new Direct(jid, password, sink, endpoint),
      );
    else x.registerPlugin("XEP0368");

    if (c.pq?.enabled && c.rooms.some((r) => r.pq)) {
      this.pq = new RoomCrypto(x, host);
      this.initializing = true;
    }

    this.control = new Control(host, {
      room: this.room.bind(this),
      status: () => ({
        connected: x.isSessionActive,
        jid: x.jid.full,
        rooms: [...(x.XEP0045?.rooms.keys() ?? [])],
      }),
    });

    x.registerPlugin("XEP0030");
    x.registerPlugin("XEP0004");
    x.registerPlugin(
      "XEP0198",
      state.stream((xml) => {
        if (xml.localName === "message" || isCommand(xml)) {
          this.captured.add(xml);
          this.accept(xml);
        }
      }),
    );

    for (const name of [
      "XEP0045",
      "XEP0199",
      "XEP0410",
      "XEP0359",
      "XEP0421",
      "XEP0424",
      "XEP0425",
      "XEP0461",
      "XEP0308",
    ] as const)
      x.registerPlugin(name);

    host.services.set("xmpp.moderation", {
      ban: (room, jid, reason) => x.XEP0045!.ban(room, jid, reason),
      retract: (room, id, reason) => x.XEP0425!.moderateAsync(room, id, reason),
    } satisfies Moderation);

    host.identity.occupants = (jid) => {
      if (this.closed || !x.isSessionActive) return;
      const room = x.XEP0045?.rooms.get(jid);
      if (room?.selfNick && this.rooms.get(jid)) return room.occupants;
    };

    x.registerPlugin("XEP0050", {
      sessions: state.sessions(),
      commands: this.control.commands(),
      respond: async (xml, process) => {
        const result = await this.control.respond(xml, process);
        const id = identity(xml)?.id;

        if (id) state.ack(id);

        return result;
      },
    });

    x.on("message", (m) => {
      if (!this.captured.has(m.xml)) this.accept(m.xml);
      this.drain();
    });

    const ready = () => {
      this.initializing = !!this.pq;
      void this.ready()
        .catch(() => {
          if (!this.closed) state.audit("system", "ready", "error");
        })
        .finally(() => {
          this.initializing = false;
          this.drain();
        });
    };

    x.on("error", (e) => state.audit("system", "connection", e.name));
    x.on("session:start", ready);
    x.on("reconnected", ready);
  }

  private event(xml: El): Event | undefined {
    const info = identity(xml);

    if (!info || info.from.split("/")[0] === this.client.jid.bare) return;

    if (!info.room && info.from.includes("/") && this.rooms.get(info.conversation)) {
      // Private messages to an occupant never inherit the public room context.
      if (xml.localName === "presence") info.room = true;
      else info.conversation = info.from;
    }

    if (info.room) {
      const nick =
        this.client.XEP0045?.rooms.get(info.conversation)?.selfNick ??
        this.rooms.get<Room>(info.conversation)?.nick;
      if (!nick || info.from === info.conversation + "/" + nick) return;
    }

    const body =
      Array.from(xml.children).find((x) => x.localName === "body")?.textContent ??
      undefined;

    return {
      ...info,
      type: xml.localName as Event["type"],
      xml,
      body,
      reply: (text, options) => {
        if (options && info.room) {
          options.signal.throwIfAborted();
          this.client.send(plainReply(info.conversation, info.from, text, options));
          return;
        }
        this.client.sendMsg(
          info.room ? info.conversation : info.from,
          text,
          info.room ? "groupchat" : "chat",
        );
      },
    };
  }

  private accept(xml: El) {
    if (this.pq && xml.localName === "message") {
      this.pq.status(xml);
      if (encrypted(xml)) {
        const info = routing(xml);
        if (!info?.room) return;
        const stored = this.pq.capture(xml, info.from);
        if (stored) this.host.state.enqueue(info.id, stored.toXMLString());
        return;
      }
    }

    const event = this.event(xml);
    if (
      event &&
      this.host.state.enqueue(event.id, xml.toXMLString()) &&
      (event.room || this.rooms.get(event.from.split("/")[0])) &&
      this.senders.size < 4096
    )
      this.senders.set(event.id, this.host.identity.occupant(event.from));
  }

  private sender(event: Event, persisted: boolean) {
    const identity = this.host.identity;
    if (!event.room && !this.rooms.get(event.from.split("/")[0]))
      return identity.direct(event.from);
    if (!persisted) return identity.occupant(event.from);
    const actor = this.senders.get(event.id);
    this.senders.delete(event.id);
    return actor ?? identity.unknown();
  }

  private submit(
    event: Event | { id: string; conversation: string; sealed: El; receivedAt: number },
    persisted = false,
  ) {
    if (this.inFlight.has(event.id)) return;

    this.inFlight.add(event.id);
    const actor = "sealed" in event ? undefined : this.sender(event, persisted);
    const k = event.conversation;
    const job = (this.active.get(k) ?? Promise.resolve())
      .then(async () => {
        if (this.closed) return;

        try {
          // Check the live occupant when this message reaches the front of its queue.
          const item =
            "sealed" in event ? this.pq?.open(event.sealed, event.id) : event;
          if (item)
            await this.host.dispatch({ ...item, receivedAt: event.receivedAt }, actor);
        } catch {
          this.host.state.audit("system", "dispatch", "failed");
        }

        if (persisted) this.host.state.ack(event.id);
      })
      .finally(() => {
        if (this.active.get(k) === job) this.active.delete(k);

        this.inFlight.delete(event.id);
        this.drain();
      });

    this.active.set(k, job);
  }

  private drain() {
    if (this.closed || this.draining || this.inFlight.size >= 256) return;

    this.draining = true;
    queueMicrotask(() => {
      this.draining = false;
      if (this.closed || !this.client.isSessionActive) return;

      for (const { id, xml, created } of this.host.state.pending()) {
        if (this.inFlight.has(id)) continue;

        const stanza = Parser.parse(xml);

        if (isCommand(stanza)) continue;

        if (encrypted(stanza)) {
          if (this.initializing) continue;
          const info = routing(stanza);
          if (this.pq && info?.room)
            this.submit(
              {
                id,
                conversation: info.conversation,
                sealed: stanza,
                receivedAt: created,
              },
              true,
            );
          else this.host.state.ack(id);
        } else {
          const event = this.event(stanza);
          if (event) this.submit({ ...event, id, receivedAt: created }, true);
          else {
            this.senders.delete(id);
            this.host.state.ack(id);
          }
        }

        if (this.inFlight.size >= 256) break;
      }
    });
  }

  private async ready() {
    const x = this.client;
    const cmd = x.XEP0050!;

    this.host.advertise = (feature, on) => {
      if (on) x.XEP0030!.addFeature(feature);
      else x.XEP0030!.removeFeature(feature);
    };
    for (const feature of this.host.features) this.host.advertise(feature, true);
    if (!this.host.registerCommand) {
      // Register after XEP-0045 so the actor snapshot sees this presence.
      for (const kind of ["iq", "presence"] as const)
        x.on(kind, (e) => {
          if (isCommand(e.xml)) return;

          const item = this.event(e.xml);

          if (item && this.inFlight.size < 256) this.submit(item);
        });

      this.host.registerCommand = (c) => cmd.register(c);
      for (const ctx of this.host.active.values()) ctx.attach();
    }

    const resumed = x.XEP0198?.resumed;

    this.host.state.audit("system", "session", resumed ? "resumed" : "bound");
    if (!resumed) x.setPresence({});

    for (const [jid, r] of this.rooms.list<Room>()) {
      if (this.closed || !x.isSessionActive) return;

      if (!r.auto && (!resumed || !this.host.state.scope("joined").get(jid))) continue;

      // A restored process has no MUC occupant table. Rejoin to obtain
      // current real JIDs before relying on room identities.
      if (resumed && !x.XEP0045!.rooms.get(jid)?.selfNick) {
        await this.room(jid, r.nick, "join").catch(() =>
          this.host.state.audit("system", "join", "failed"),
        );
        continue;
      }

      if (resumed) {
        try {
          await x.XEP0199!.ping(jid + "/" + r.nick, 5000);
          if (!x.XEP0045!.rooms.get(jid)?.selfNick) continue;
          await this.pq?.join(jid);
          continue;
        } catch {}
      }

      if (r.auto)
        await this.room(jid, r.nick, "join").catch(() =>
          this.host.state.audit("system", "join", "failed"),
        );
    }

    if (this.closed || !x.isSessionActive) return;

    for (const { id, xml } of this.host.state.pending(10000)) {
      const stanza = Parser.parse(xml);
      if (isCommand(stanza)) {
        const result = await this.control.respond(stanza, () => cmd.handle(stanza));

        x.send(result);
        this.host.state.ack(id);
      }
    }

    this.drain();
  }

  async room(jid: string, nick: string, action: string) {
    const m = this.client.XEP0045!;
    const joined = this.host.state.scope("joined");

    const old = this.rooms.get<Room>(jid);
    const r = room.parse({
      jid,
      nick: nick || old?.nick,
      auto: action === "join" ? (old?.auto ?? true) : action === "auto",
      passwordEnv: old?.passwordEnv,
      pq: old?.pq,
    });

    if (m.rooms.get(jid)?.selfNick && old && old.nick !== r.nick)
      throw TypeError("Leave before changing nick");

    if (action === "leave") {
      this.pq?.leave(jid);
      if (m.rooms.get(jid)?.selfNick) await m.leave(jid);
      joined.delete(jid);
    }

    if (action === "join" || action === "auto") {
      if (!m.rooms.get(jid)?.selfNick)
        await m.join(jid, r.nick, {
          maxstanzas: 0,
          password: r.passwordEnv ? secret(r.passwordEnv) : undefined,
        });
      joined.set(jid, true);
      await this.pq?.join(jid);
    }

    this.rooms.set(jid, r);
    if (!old) for (const fn of this.host.roomListeners) fn(jid);
  }

  async start() {
    this.host.state.sweep();
    this.sweep = setInterval(() => this.host.state.sweep(), 3600000);
    await this.client.connect();
  }

  async stop() {
    if (this.closed) return;

    this.closed = true;
    clearInterval(this.sweep);
    this.client.disconnect();
    await this.pq?.close();
    await Promise.allSettled(this.active.values());
  }
}
