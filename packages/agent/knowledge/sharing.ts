// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Config } from "../../core/config";
import {
  sameSubject,
  type Actor,
  type Subject,
  type User,
} from "../../control/identity";
import { key, type State } from "../../storage";

export class Collections {
  private shares;
  private bindings;
  constructor(
    state: State,
    private catalog: Config["collections"],
  ) {
    this.shares = state.scope("collectionShares");
    this.bindings = state.scope("collectionBindings");
  }

  owner(name: string): User {
    if (!Object.hasOwn(this.catalog, name)) throw TypeError("Unknown collection");
    return { type: "user", jid: this.catalog[name].owner };
  }

  canShare(actor: Actor, name: string) {
    const { relation } = actor.of(this.owner(name));
    return relation === "self" || relation === "reader" || relation === "editor";
  }

  private id(name: string) {
    return key(this.owner(name).jid, name);
  }

  recipients(name: string) {
    return this.shares.get<Subject[]>(this.id(name)) ?? [];
  }

  usable(name: string, recipient: Subject) {
    if (!Object.hasOwn(this.catalog, name)) return false;
    return (
      (recipient.type === "user" && recipient.jid === this.owner(name).jid) ||
      this.recipients(name).some((s) => sameSubject(s, recipient))
    );
  }

  share(actor: Actor, name: string, recipient: Subject, enabled: boolean) {
    if (!this.canShare(actor, name))
      throw TypeError("Collection owner or delegate required");
    const others = this.recipients(name).filter((s) => !sameSubject(s, recipient));
    if (enabled) others.push(recipient);
    this.shares.set(this.id(name), others);
  }

  bind(
    actor: Actor,
    plugin: string,
    recipient: Subject,
    name: string,
    enabled: boolean,
  ) {
    if (!actor.canManage(recipient) || (enabled && !this.usable(name, recipient)))
      throw TypeError("Cannot bind collection");
    const id = key(plugin, recipient.type, recipient.jid);
    const names = new Set(this.bindings.get<string[]>(id));
    if (enabled) names.add(name);
    else names.delete(name);
    this.bindings.set(id, [...names]);
  }

  active(plugin: string, recipient: Subject) {
    const names =
      this.bindings.get<string[]>(key(plugin, recipient.type, recipient.jid)) ?? [];
    return names.filter((name) => this.usable(name, recipient));
  }
}
