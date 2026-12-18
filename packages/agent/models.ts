// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Actor, Subject, Bot } from "../control/identity";
import { key, type State } from "../storage";

export interface Allocation {
  models: string[];
  tools: string[];
  decision?: string;
  dailyTokens?: number;
  concurrency?: number;
}
export interface Selection {
  model: string;
  models: string[];
  tools: string[];
  decision?: string;
}

export class Models {
  private allocations;
  private selections;
  private usage;
  private active = new Map<string, number>();
  constructor(
    state: State,
    private bot: Bot,
  ) {
    this.allocations = state.scope("modelAllocations");
    this.selections = state.scope("modelSelections");
    this.usage = state.scope("modelUsage");
  }

  recipients(): Subject[] {
    return this.allocations.list().map(([k]) => {
      const [type, jid] = JSON.parse(k);
      return { type, jid };
    });
  }

  allocation(recipient: Subject) {
    return this.allocations.get<Allocation>(key(recipient.type, recipient.jid));
  }

  allocate(actor: Actor, recipient: Subject, allocation: Allocation) {
    if (!actor.canManage(this.bot)) throw TypeError("Bot manager required");
    for (const value of [allocation.dailyTokens, allocation.concurrency])
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
        throw TypeError("Invalid quota");
    this.allocations.set(key(recipient.type, recipient.jid), allocation);
  }

  select(actor: Actor, plugin: string, recipient: Subject, selection: Selection) {
    const a = this.allocation(recipient);
    if (
      !actor.canManage(recipient) ||
      !a ||
      selection.models.some((m) => !a.models.includes(m)) ||
      selection.tools.some((t) => !a.tools.includes(t)) ||
      (selection.model && !selection.models.includes(selection.model)) ||
      (selection.decision && selection.decision !== a.decision)
    )
      throw TypeError("Selection denied");
    this.selections.set(key(plugin, recipient.type, recipient.jid), selection);
  }

  selected(plugin: string, recipient: Subject): Selection {
    const a = this.allocation(recipient);
    const s = this.selections.get<Selection>(
      key(plugin, recipient.type, recipient.jid),
    );
    const models = s?.models.filter((m) => a?.models.includes(m)) ?? [];
    return {
      models,
      model: s && models.includes(s.model) ? s.model : "",
      tools: s?.tools.filter((t) => a?.tools.includes(t)) ?? [],
      decision: s?.decision === a?.decision ? s?.decision : undefined,
    };
  }

  // Usage comes from the provider at the end of each request. Stop further
  // requests as soon as reported usage reaches the daily limit.
  async run<T>(
    recipient: Subject,
    fn: (check: () => void, charge: (tokens: number) => void) => Promise<T>,
  ) {
    const id = key(recipient.type, recipient.jid);
    const count = this.active.get(id) ?? 0;
    const quota = this.allocation(recipient);
    if (!quota || count >= (quota.concurrency ?? Infinity))
      throw Error("No model capacity");
    const today = () => new Date().toISOString().slice(0, 10);
    const consumed = () => {
      const row = this.usage.get<{ day: string; tokens: number }>(id);
      return row?.day === today() ? row.tokens : 0;
    };
    const check = () => {
      const a = this.allocation(recipient);
      if (!a || (a.dailyTokens !== undefined && consumed() >= a.dailyTokens))
        throw Error("Model quota exhausted");
    };
    this.active.set(id, count + 1);
    try {
      return await fn(check, (tokens) =>
        this.usage.set(id, { day: today(), tokens: consumed() + tokens }),
      );
    } finally {
      const n = this.active.get(id)! - 1;
      if (n) this.active.set(id, n);
      else this.active.delete(id);
    }
  }
}
