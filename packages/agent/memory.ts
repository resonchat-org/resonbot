// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Message } from "@earendil-works/pi-ai";
import type { Scope } from "./index";
import { Search } from "../storage/search";

export class Memory extends Search {
  // Only reads span levels. Each write and summary stays in its own history.
  read(scope: Scope, check?: () => void) {
    const scopes = scope.publicMemory
      ? [scope.memory, scope.publicMemory]
      : [scope.memory];
    return {
      get: (id: number) => {
        check?.();
        for (const name of scopes) {
          const entry = this.get(name, id);
          if (entry) return entry;
        }
      },
      search: (query: string, limit = 5) => {
        check?.();
        return scopes
          .flatMap((name) => this.search(name, query, limit))
          .slice(0, Math.max(1, Math.min(30, limit)));
      },
      page: (before?: number, limit = 50, kind?: string) => {
        check?.();
        return scopes
          .flatMap((name) => this.page(name, before, limit, kind))
          .sort((a, b) => b.id - a.id)
          .slice(0, Math.max(1, Math.min(200, limit)));
      },
      assemble: (chars = 2000) => {
        check?.();
        return this.assemble(scopes, chars);
      },
    };
  }

  append(scope: string, message: Message, { restricted = false } = {}) {
    if (restricted || message.role === "toolResult" || message.role === "system")
      throw Error("Restricted or untrusted context");

    const body =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("\n");

    // Persist plain text only. Never replay tool calls, reasoning, images or provider metadata.
    return this.add(scope, "history", "", body, {
      role: message.role,
      timestamp: message.timestamp,
    });
  }

  note(scope: string, body: string, replace?: number) {
    return this.db.transaction(() => {
      if (
        replace &&
        !this.db
          .query("delete from entries where id=? and scope=? and kind='note'")
          .run(replace, scope).changes
      )
        throw Error("Unknown note");
      return this.add(scope, "note", "", body, {});
    })();
  }

  remove(scope: string, id: number) {
    return this.db.transaction(() => {
      const n = this.db
        .query("delete from entries where scope=? and id=?")
        .run(scope, id).changes;

      if (n)
        this.db
          .query("delete from entries where scope=? and kind='summary'")
          .run(scope);

      return n;
    })();
  }

  page(scope: string, before = Number.MAX_SAFE_INTEGER, limit = 50, kind = "history") {
    return this.db
      .query<
        { id: number; body: string; payload: string },
        [string, string, number, number]
      >(
        "select id,body,payload from entries where scope=? and kind=? and id<? order by id desc limit ?",
      )
      .all(scope, kind, before, Math.max(1, Math.min(limit, 200)));
  }

  assemble(scope: string | string[], chars = 2000) {
    const scopes = typeof scope === "string" ? [scope] : scope;
    const entries = scopes.flatMap((name) => {
      const summary = this.page(name, undefined, 1, "summary")[0];
      const end = summary ? JSON.parse(summary.payload).end : 0;
      const recent = this.page(name)
        .filter((x) => x.id > end)
        .map((x) => ({ id: x.id, body: JSON.parse(x.payload).role + ": " + x.body }));
      if (summary) recent.push({ id: end, body: summary.body });
      return recent;
    });
    return entries
      .sort((a, b) => a.id - b.id)
      .map((x) => x.body)
      .join("\n")
      .slice(-Math.max(1, chars));
  }

  async compact(
    scope: string,
    summarize: (input: string) => Promise<string>,
    minimum = 1,
  ) {
    if (!Number.isInteger(minimum) || minimum < 1 || minimum > 50)
      throw TypeError("Invalid summary batch size");
    const prev = this.page(scope, undefined, 1, "summary")[0];
    const start = prev ? JSON.parse(prev.payload).end : 0;
    const rows = this.db
      .query<{ id: number; body: string }, [string, number]>(
        "select id,body from entries where scope=? and kind='history' and id>? order by id limit 50",
      )
      .all(scope, start);

    if (rows.length < minimum) return;

    const result = await summarize(
      JSON.stringify([prev?.body, ...rows.map((r) => r.body)]),
    );

    if (
      this.page(scope, undefined, 1, "summary")[0]?.id !== prev?.id ||
      rows.some((r) => !this.get(scope, r.id))
    )
      throw Error("Context changed");

    return this.add(scope, "summary", "", result, {
      start: rows[0].id,
      end: rows.at(-1)!.id,
      previous: prev?.id,
    });
  }
}
