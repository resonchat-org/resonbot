// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { unified } from "unified";
import remarkParse from "remark-parse";
import {
  realpathSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { Search } from "../../storage/search";
import { open, key } from "../../storage";

const maxDocumentBytes = 32 * 1024;
const markdown = unified().use(remarkParse);

export class Local extends Search {
  constructor(path: string) {
    super(open(path));
    this.db.exec("create table if not exists sources(path text primary key,hash text)");
  }

  lookup(term: string, language = "") {
    return this.db
      .query(
        "select id,source,body from entries where kind='term' and scope in (?,?) order by scope=? desc limit 1",
      )
      .get(
        key(term.toLowerCase(), language),
        key(term.toLowerCase(), ""),
        key(term.toLowerCase(), language),
      );
  }

  private remove(path: string) {
    this.db.query("delete from entries where source=?").run(path);
    this.db.query("delete from sources where path=?").run(path);
  }

  private index(path: string, text: string, hash: string) {
    const headings = path.endsWith(".md")
      ? markdown
          .parse(text)
          .children.filter((n) => n.type === "heading")
          .map((n) => n.position!.start.offset!)
      : [];

    const offsets = [...new Set([0, ...headings, text.length])];

    this.remove(path);
    if (path.endsWith(".json")) {
      const obj = JSON.parse(text);

      if (!obj || Array.isArray(obj) || typeof obj !== "object")
        throw Error("Expected glossary object");

      for (const [term, value] of Object.entries(obj)) {
        if (
          typeof value !== "string" &&
          (value === null || typeof value !== "object" || Array.isArray(value))
        )
          throw TypeError("Invalid glossary");
        for (const [lang, translation] of Object.entries(
          typeof value === "string" ? { "": value } : (value as Record<string, string>),
        )) {
          if (typeof translation !== "string") throw Error("Invalid glossary");
          this.add(key(term.toLowerCase(), lang), "term", path, translation, {
            term,
            lang,
          });
        }
      }
    } else
      for (let i = 0; i < offsets.length - 1; i++) {
        for (let start = offsets[i]; start < offsets[i + 1];) {
          let end = Math.min(start + 1400, offsets[i + 1]);

          if (end < offsets[i + 1] && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;

          this.add("docs", "chunk", path, text.slice(start, end), { start, end });
          start = end;
        }
      }

    this.db.query("insert into sources values(?,?)").run(path, hash);
  }

  sources() {
    return this.db
      .query<{ path: string }, []>("select path from sources order by path")
      .all()
      .map((row) => row.path);
  }

  // Only expose indexed files. Refuse links, aliases and unindexed paths even
  // when they point to a readable file under the configured directory.
  private source(dir: string, path: string) {
    if (
      !/\.(md|txt|json)$/.test(path) ||
      path.includes("\\") ||
      path.split("/").some((part) => !part || part.startsWith("."))
    )
      throw TypeError("Invalid document path");
    const root = realpathSync(dir);
    const file = join(root, path);
    if (
      !this.db.query("select 1 from sources where path=?").get(path) ||
      !file.startsWith(root + sep) ||
      realpathSync(file) !== file
    )
      throw TypeError("Unknown source");
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > maxDocumentBytes)
      throw TypeError("Invalid document");
    const bytes = readFileSync(file);
    return {
      file,
      mode: info.mode & 0o777,
      body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      hash: Bun.CryptoHasher.hash("sha256", bytes, "hex"),
    };
  }

  read(dir: string, path: string) {
    const { body, hash } = this.source(dir, path);
    return { body, hash };
  }

  edit(dir: string, path: string, body: string, expected: string) {
    if (Buffer.byteLength(body) > maxDocumentBytes)
      throw TypeError("Document too large");
    const { file, hash, mode } = this.source(dir, path);
    if (hash !== expected) throw TypeError("Document changed");
    const temp = file + "." + crypto.randomUUID() + ".tmp";
    let staged = false;
    try {
      this.db.transaction(() => {
        this.index(path, body, Bun.CryptoHasher.hash("sha256", body, "hex"));
        writeFileSync(temp, body, { flag: "wx", mode });
        staged = true;
        if (this.source(dir, path).hash !== expected)
          throw TypeError("Document changed");
        renameSync(temp, file);
        staged = false;
      })();
    } finally {
      if (staged) unlinkSync(temp);
    }
  }

  async sync(dir: string) {
    const root = await realpath(dir);
    const missing = new Set(
      this.db
        .query<{ path: string }, []>("select path from sources")
        .all()
        .map((r) => r.path),
    );

    let changed = 0;

    for await (const path of new Bun.Glob("**/*.{md,txt,json}").scan({
      cwd: root,
      onlyFiles: true,
      followSymlinks: false,
    })) {
      const file = await realpath(join(root, path));

      if (!file.startsWith(root + sep)) throw Error("Path escape");

      const text = await Bun.file(file).text();
      const hash = Bun.CryptoHasher.hash("sha256", text, "hex");

      missing.delete(path);
      if (
        this.db.query("select 1 from sources where path=? and hash=?").get(path, hash)
      )
        continue;

      this.db.transaction(() => this.index(path, text, hash))();
      changed++;
    }

    this.db.transaction(() => missing.forEach((path) => this.remove(path)))();

    return { changed, deleted: missing.size };
  }
}
