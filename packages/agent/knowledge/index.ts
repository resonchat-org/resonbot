// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdirSync } from "node:fs";
import { z } from "zod";
import { secret, type Config } from "../../core/config";
import { canUse, type Trust } from "../../core/trust";
import type { Scope } from "../index";
import { Local } from "./local";

export const modes = ["local", "global", "hybrid", "mix"] as const;

const graph = z.object({
  data: z.object({
    chunks: z.array(z.unknown()).default([]),
    entities: z.array(z.unknown()).default([]),
    relationships: z.array(z.unknown()).default([]),
    references: z.array(z.unknown()).default([]),
  }),
});

export class Knowledge {
  private local = new Map<string, Local>();
  private jobs = new Map<string, Promise<unknown>>();

  constructor(
    private cfg: Config,
    private signal: AbortSignal,
  ) {
    mkdirSync(cfg.data + "/knowledge", { recursive: true });
    for (const [name, c] of Object.entries(cfg.collections))
      if (c.type === "local") this.local.set(name, new Local(this.path(name)));
  }

  private path(name: string) {
    return this.cfg.data + "/knowledge/" + name + ".sqlite";
  }

  close() {
    for (const db of this.local.values()) db.db.close();
  }

  private documents(name: string) {
    const cfg = this.cfg.collections[name];
    const db = this.local.get(name);
    if (!db || cfg?.type !== "local" || this.jobs.has(name))
      throw TypeError("Collection unavailable");
    return { db, dir: cfg.dir };
  }

  sources(name: string) {
    return this.documents(name).db.sources();
  }

  read(name: string, path: string) {
    const { db, dir } = this.documents(name);
    return db.read(dir, path);
  }

  edit(name: string, path: string, body: string, expected: string) {
    const { db, dir } = this.documents(name);
    db.edit(dir, path, body, expected);
  }

  sync(name: string) {
    const cfg = this.cfg.collections[name];

    if (!Object.hasOwn(this.cfg.collections, name) || cfg.type !== "local")
      throw Error("Not a local collection");

    const running = this.jobs.get(name);

    if (running) return running;

    const job = new Promise((resolve, reject) => {
      this.signal.throwIfAborted();
      const worker = new Worker(
        new URL(
          import.meta.path.endsWith(".ts") ? "./worker.ts" : "./worker.js",
          import.meta.url,
        ),
      );

      const stop = () => {
        worker.terminate();
        this.signal.removeEventListener("abort", cancel);
      };

      const cancel = () => {
        stop();
        reject(Error("Index cancelled"));
      };

      this.signal.addEventListener("abort", cancel, { once: true });
      worker.onmessage = ({ data }) => {
        stop();
        if (data.error) reject(Error(data.error));
        else resolve(data.ok);
      };

      worker.onerror = cancel;
      worker.postMessage({ path: this.path(name), dir: cfg.dir });
    }).finally(() => this.jobs.delete(name));

    this.jobs.set(name, job);

    return job;
  }

  available(name: string, trust: Trust) {
    const c = this.cfg.collections[name];
    return (
      !!c &&
      (trust === "private" || c.trust === "public") &&
      (c.type === "local" || canUse(trust, c.locality))
    );
  }

  private allowed(s: Scope) {
    return s.collections().filter((name) => this.available(name, s.trust));
  }

  lookup(s: Scope, term: string, language = "") {
    return this.allowed(s).flatMap((collection) => {
      const hit = this.local.get(collection)?.lookup(term, language);
      return hit ? [{ collection, ...hit }] : [];
    });
  }

  get(s: Scope, collection: string, id: number) {
    if (!this.allowed(s).includes(collection)) throw Error("Collection denied");
    return this.local.get(collection)?.get("docs", id);
  }

  async search(s: Scope, query: string, mode = "local", signal?: AbortSignal) {
    const hits: unknown[] = [];

    for (const collection of this.allowed(s)) {
      if (!this.allowed(s).includes(collection)) continue;

      const db = this.local.get(collection);

      if (db) {
        hits.push(...db.search("docs", query).map((hit) => ({ collection, ...hit })));
        continue;
      }

      const c = this.cfg.collections[collection];

      if (c?.type !== "graph" || !modes.includes(mode as (typeof modes)[number]))
        throw Error("Invalid graph mode");

      const res = await fetch(c.url.replace(/\/$/, "") + "/query/data", {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(c.keyEnv ? { "X-API-Key": secret(c.keyEnv) } : {}),
        },
        body: JSON.stringify({ query, mode, top_k: 5, chunk_top_k: 5 }),
        signal: AbortSignal.any([
          this.signal,
          AbortSignal.timeout(10000),
          ...(signal ? [signal] : []),
        ]),
      });

      if (!res.ok) throw Error("Graph retrieval failed");

      hits.push({ collection, ...graph.parse(await res.json()).data });
    }

    const allowed = this.allowed(s);

    return hits.filter((h) =>
      allowed.includes((h as { collection: string }).collection),
    );
  }
}
