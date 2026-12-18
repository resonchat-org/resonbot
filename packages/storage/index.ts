// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import type { Snapshot, StreamStore } from "xmppts/lib/plugins/xep0198/index";
import type { Session, SessionStore } from "xmppts/lib/plugins/xep0050/index";
import type { XMPPElement } from "xmppts/lib/ltx/index";

export function open(path: string) {
  const db = new Database(path, { create: true, strict: true });

  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON");

  return db;
}

export const key = (...parts: string[]) => JSON.stringify(parts);

export class State {
  db: Database;

  constructor(
    readonly dir: string,
    readonly account: string,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = open(dir + "/resonbot.sqlite");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        scope TEXT,
        k TEXT,
        v TEXT,
        PRIMARY KEY (scope, k)
      );

      CREATE TABLE IF NOT EXISTS inbox (
        seq INTEGER PRIMARY KEY,
        account TEXT,
        id TEXT,
        xml TEXT,
        created INTEGER,
        UNIQUE (account, id)
      );

      CREATE INDEX IF NOT EXISTS pending_idx
        ON inbox (account, seq)
        WHERE xml IS NOT NULL;

      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY,
        account TEXT,
        created INTEGER,
        actor TEXT,
        action TEXT,
        result TEXT
      );

      PRAGMA user_version = 1;
    `);
  }

  scope(name: string) {
    const db = this.db;
    const scope = key(this.account, name);

    return {
      get<T>(k: string): T | undefined {
        const row = db
          .query<{ v: string }, [string, string]>(
            "select v from kv where scope=? and k=?",
          )
          .get(scope, k);

        return row ? JSON.parse(row.v) : undefined;
      },

      set(k: string, v: unknown) {
        db.query("insert or replace into kv values(?,?,?)").run(
          scope,
          k,
          JSON.stringify(v),
        );
      },

      delete(k: string) {
        db.query("delete from kv where scope=? and k=?").run(scope, k);
      },

      list<T>(): [string, T][] {
        return db
          .query<{ k: string; v: string }, [string]>("select k,v from kv where scope=?")
          .all(scope)
          .map((r) => [r.k, JSON.parse(r.v)]);
      },
    };
  }

  audit(actor: string, action: string, result: string) {
    this.db
      .query("insert into audit(account,created,actor,action,result) values(?,?,?,?,?)")
      .run(this.account, Date.now(), actor, action, result);
  }

  sessions(): SessionStore {
    const store = this.scope("sessions");

    return {
      get: (id) => store.get<Session>(id),
      set: (id, s) => store.set(id, s),
      delete: (id) => store.delete(id),
    };
  }

  stream(accept: (x: XMPPElement) => void): StreamStore {
    const state = this.scope("stream");

    return {
      load: () => state.get<Snapshot>("sm"),
      save: this.db.transaction((snapshot: Snapshot, event?: XMPPElement) => {
        if (event) accept(event);
        state.set("sm", snapshot);
      }),
      clear: this.db.transaction((lost: string[]) => {
        state.delete("sm");
        if (lost.length) this.audit("system", "unconfirmed", String(lost.length));
      }),
    };
  }

  enqueue(id: string, xml: string) {
    return !!this.db
      .query("insert or ignore into inbox(account,id,xml,created) values(?,?,?,?)")
      .run(this.account, id, xml, Date.now()).changes;
  }

  pending(limit = 256) {
    return this.db
      .query<{ id: string; xml: string; created: number }, [string, number]>(
        "select id,xml,created from inbox where account=? and xml is not null order by seq limit ?",
      )
      .all(this.account, limit);
  }

  ack(id: string) {
    this.db
      .query("update inbox set xml=null where account=? and id=?")
      .run(this.account, id);
  }

  sweep() {
    this.db
      .query("delete from inbox where account=? and xml is null and created<?")
      .run(this.account, Date.now() - 7 * 86400000);
    for (const ns of ["sessions", "responses"])
      this.db
        .query("delete from kv where scope=? and json_extract(v,'$.expires')<?")
        .run(key(this.account, ns), Date.now());
  }

  close() {
    this.db.close();
  }
}

export type Store = ReturnType<State["scope"]>;
