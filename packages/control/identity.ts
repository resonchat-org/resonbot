// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Protection } from "../core/trust";
import type { State } from "../storage";

export type Delegation = "reader" | "editor";
export type User = { readonly type: "user"; readonly jid: string };
export type Room = { readonly type: "room"; readonly jid: string };
export function roomSubject(jid: string): Room {
  return { type: "room", jid };
}
export type Bot = { readonly type: "bot"; readonly jid: string };
export type Subject = User | Room | Bot;
export type Affiliation = "owner" | "admin" | "member" | "none" | "outcast";
export type Role = "moderator" | "participant" | "visitor" | "none";
export interface Occupant {
  jid?: string;
  affiliation?: Affiliation;
  role?: Role;
}

export type Representation = { readonly role?: Role | "unknown" } & (
  | { subject: User; relation: "self" | Delegation | "none" }
  | { subject: Bot; relation: "owner" | "admin" | "none" }
  | { subject: Room; relation: Affiliation | "unknown" }
  | { subject: Subject; relation: "unknown" }
);

export const bareJid = /^[^@/\s]+@[^@/\s]+$/;
const bare = (from: string) => from.split("/")[0];

export class Identity {
  readonly bot: Bot;
  readonly owners: ReadonlySet<string>;
  private readonly admins;
  // The transport supplies only live, joined rooms. Never infer a JID from a nick.
  occupants: (room: string) => ReadonlyMap<string, Occupant> | undefined = () =>
    undefined;

  constructor(
    private state: State,
    jid: string,
    owners: string[],
  ) {
    this.bot = { type: "bot", jid: bare(jid) };
    this.owners = new Set(owners);
    this.admins = state.scope("admins");
    // Promoting a delegated admin to a local owner replaces the delegation.
    for (const owner of this.owners) this.admins.delete(owner);
  }

  listAdmins() {
    return this.admins.list().map(([jid]) => jid);
  }

  setAdmin(from: string, jid: string, enabled: boolean) {
    if (
      !this.direct(from).isOwner(this.bot) ||
      !bareJid.test(jid) ||
      this.owners.has(jid) ||
      jid === this.bot.jid ||
      (enabled && this.isRoom(jid))
    )
      throw TypeError("Invalid administrator change");
    if (enabled) this.admins.set(jid, true);
    else this.admins.delete(jid);
  }

  delegates(user: string) {
    return this.state.scope("delegates").get<Record<string, Delegation>>(user) ?? {};
  }

  setDelegate(from: string, delegate: string, mode: Delegation | "remove") {
    const user = this.direct(from).user?.jid;
    if (
      !user ||
      !bareJid.test(delegate) ||
      user === delegate ||
      delegate === this.bot.jid ||
      !["reader", "editor", "remove"].includes(mode) ||
      (mode !== "remove" && this.isRoom(delegate))
    )
      throw TypeError("Invalid delegate");
    const delegates = this.delegates(user);
    if (mode === "remove") delete delegates[delegate];
    else delegates[delegate] = mode;
    this.state.scope("delegates").set(user, delegates);
  }

  subject(jid: string): Subject {
    if (!bareJid.test(jid)) throw TypeError("Expected bare JID");
    if (jid === this.bot.jid) return this.bot;
    return this.isRoom(jid) ? roomSubject(jid) : { type: "user", jid };
  }

  private isRoom(jid: string) {
    return !!this.state.scope("rooms").get(jid) || !!this.occupants(jid);
  }

  // Bot control IQs must originate from a user account, never a MUC alias.
  direct(from: string) {
    const jid = bare(from);
    return this.actor(() =>
      bareJid.test(jid) && jid !== this.bot.jid && !this.isRoom(jid) ? jid : undefined,
    );
  }

  occupant(from: string) {
    const room = bare(from);
    const current = () => this.occupants(room)?.get(from);
    const initial = current();
    const jid = bare(initial?.jid ?? "");
    return this.actor(
      () => (bareJid.test(jid) && bare(current()?.jid ?? "") === jid ? jid : undefined),
      from,
      initial,
    );
  }

  unknown() {
    return this.actor(() => undefined);
  }

  // Room-local evidence about a moderation target confers no direct authority.
  roomMembership(subject: Room, jid: string): Representation {
    const room = this.occupants(subject.jid);
    if (!room || !bareJid.test(jid)) return { subject, relation: "unknown" };
    const matches = [...room.values()].filter((item) => bare(item.jid ?? "") === jid);
    const first = matches[0];
    if (!first) return { subject, relation: "unknown" };
    return {
      subject,
      relation: matches.every((m) => m.affiliation === first.affiliation)
        ? (first.affiliation ?? "unknown")
        : "unknown",
      role: matches.every((m) => m.role === first.role)
        ? (first.role ?? "unknown")
        : "unknown",
    };
  }

  private actor(
    current: () => string | undefined,
    occupant?: string,
    initial?: Occupant,
  ): Actor {
    const of = (subject: Subject): Representation => {
      const jid = current();
      if (subject.type === "room") {
        const target = subject.jid;
        if (occupant) {
          const room = this.occupants(target);
          if (!room) return { subject, relation: "unknown" };
          if (bare(occupant) !== target) return { subject, relation: "unknown" };
          const item = room.get(occupant);
          return {
            subject,
            relation: jid ? (item?.affiliation ?? "unknown") : "unknown",
            role: jid || item === initial ? (item?.role ?? "unknown") : "unknown",
          };
        }
        if (!jid) return { subject, relation: "unknown" };
        return this.roomMembership(subject, jid);
      }
      // A room cannot authenticate a direct user or a bot administrator.
      if (occupant || !jid || !bareJid.test(subject.jid))
        return { subject, relation: "unknown" };
      switch (subject.type) {
        case "user":
          return {
            subject,
            relation:
              subject.jid === jid
                ? "self"
                : (this.delegates(subject.jid)[jid] ?? "none"),
          };
        case "bot":
          if (subject.jid !== this.bot.jid) return { subject, relation: "unknown" };
          return {
            subject,
            relation: this.owners.has(jid)
              ? "owner"
              : this.admins.get(jid) === true
                ? "admin"
                : "none",
          };
      }
    };
    return {
      get user() {
        const jid = current();
        return jid ? { type: "user" as const, jid } : undefined;
      },
      of,
      isOwner(subject) {
        const { relation } = of(subject);
        return relation === "self" || relation === "owner";
      },
      canManage(subject) {
        const { relation } = of(subject);
        return (
          relation === "self" ||
          relation === "editor" ||
          relation === "owner" ||
          relation === "admin"
        );
      },
    };
  }
}

export interface Actor {
  readonly user: User | undefined;
  of(subject: Subject): Representation;
  isOwner(subject: Subject): boolean;
  canManage(subject: Subject): boolean;
}

export type Execution = Protection & {
  readonly actor: Actor;
  readonly principal: Subject;
  readonly audience: Subject;
};

export function sameSubject(a: Subject, b: Subject) {
  return a.type === b.type && a.jid === b.jid;
}
