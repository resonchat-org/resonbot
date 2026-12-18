// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { State } from "../storage";
import { bareJid, roomSubject, type Actor } from "../control/identity";

// A room's own context always exists. A participant can temporarily use
// the host's history without copying or merging either room's records.
export class Contexts {
  private invitations;
  private participation;
  constructor(private state: State) {
    this.invitations = state.scope("invitations");
    this.participation = state.scope("participation");
  }

  owner(room: string) {
    return this.participation.get<string>(room) ?? room;
  }

  visible(actor: Actor) {
    const owns = (jid: string) => actor.isOwner(roomSubject(jid));
    return {
      invitations: this.invitations
        .list<string[]>()
        .flatMap(([host, rooms]) =>
          rooms
            .filter((room) => owns(host) || owns(room))
            .map((room) => ({ host, room })),
        ),
      participants: this.participation
        .list<string>()
        .filter(([room, host]) => owns(host) || owns(room))
        .map(([room, host]) => ({ host, room })),
    };
  }

  change(actor: Actor, action: string, host: string, room: string) {
    const rooms = this.state.scope("rooms");
    if (
      !bareJid.test(host) ||
      !bareJid.test(room) ||
      host === room ||
      !rooms.get(host) ||
      !rooms.get(room)
    )
      throw TypeError("Invalid rooms");
    const target = ["accept", "decline", "leave"].includes(action) ? room : host;
    if (!actor.isOwner(roomSubject(target))) throw TypeError("Room owner required");
    this.state.db.transaction(() => {
      const pending = new Set(this.invitations.get<string[]>(host));
      switch (action) {
        case "invite":
          if (this.owner(host) !== host || this.owner(room) === host)
            throw TypeError("Cannot invite");
          pending.add(room);
          break;
        case "accept":
        case "decline":
        case "cancel":
          if (!pending.delete(room)) throw TypeError("Missing invitation");
          if (action === "accept") {
            if (
              this.owner(room) !== room ||
              this.owner(host) !== host ||
              this.participation.list<string>().some(([, parent]) => parent === room)
            )
              throw TypeError("Nested contexts are not allowed");
            this.invitations.delete(room);
            this.participation.set(room, host);
          }
          break;
        case "remove":
        case "leave":
          if (this.owner(room) !== host) throw TypeError("Not participating");
          this.participation.delete(room);
          return;
        default:
          throw TypeError("Unknown context action");
      }
      this.invitations.set(host, [...pending]);
    })();
  }
}
