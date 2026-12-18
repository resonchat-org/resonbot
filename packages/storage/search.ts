// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Database } from "bun:sqlite";

// Short CJK words have no trigrams. Keep the fallback isolated to the selected scope.
export class Search {
  constructor(readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT,
        kind TEXT,
        source TEXT,
        body TEXT,
        payload TEXT
      );

      CREATE INDEX IF NOT EXISTS scope_idx ON entries (scope, kind, source);

      CREATE VIRTUAL TABLE IF NOT EXISTS idx USING fts5(
        body, content=entries, content_rowid=id, tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS add_entry AFTER INSERT ON entries BEGIN
        INSERT INTO idx(rowid, body) VALUES (new.id, new.body);
      END;

      CREATE TRIGGER IF NOT EXISTS del_entry AFTER DELETE ON entries BEGIN
        INSERT INTO idx(idx, rowid, body) VALUES ('delete', old.id, old.body);
      END;
    `);
  }

  add(scope: string, kind: string, source: string, body: string, payload: unknown) {
    return Number(
      this.db
        .query("insert into entries(scope,kind,source,body,payload) values(?,?,?,?,?)")
        .run(scope, kind, source, body, JSON.stringify(payload)).lastInsertRowid,
    );
  }

  search(scope: string, query: string, limit = 5) {
    const q = query.trim().slice(0, 256);

    if (!q) return [];

    const parts = q.split(/\s+/u);
    const small = parts.some((p) => [...p].length < 3);
    const rows = this.db.query<
      { id: number; kind: string; source: string; excerpt: string },
      [string, string, number]
    >(
      small
        ? `SELECT id, kind, source, substr(body, 1, 512) AS excerpt
           FROM entries
           WHERE scope = ? AND instr(lower(body), lower(?)) > 0
           ORDER BY id DESC
           LIMIT ?`
        : `SELECT id, kind, source, snippet(idx, 0, '', '', '…', 60) AS excerpt
           FROM idx JOIN entries ON entries.id = idx.rowid
           WHERE scope = ? AND idx MATCH ?
           ORDER BY rank
           LIMIT ?`,
    );

    return rows.all(
      scope,
      small ? q : parts.map((p) => '"' + p.replaceAll('"', '""') + '"').join(" AND "),
      Math.min(30, Math.max(1, limit)),
    );
  }

  get(scope: string, id: number) {
    const row = this.db
      .query<
        { payload: string; source: string; kind: string; body: string },
        [string, number]
      >("select payload,source,kind,body from entries where scope=? and id=?")
      .get(scope, id);
    if (row) return { ...row, payload: JSON.parse(row.payload) };
  }
}
