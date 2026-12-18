// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtempSync, rmSync } from "node:fs";
import { Parser } from "xmppts/lib/ltx/index";
import { State } from "../../packages/storage";
import { identity } from "../../packages/xmpp";
import { Knowledge } from "../../packages/agent/knowledge";
import { config } from "../../packages/core/config";
import { Runtime, lookupTool } from "../../packages/agent";
import { fake, models } from "../fixtures/agent";

const dir = mkdtempSync("/tmp/reson-bench-");

const cfg = config.parse({
  jid: "bot@localhost",
  owners: ["admin@localhost"],
  data: dir,
  collections: { local: { type: "local", owner: "owner@example.org", dir } },
});

const store = new State(dir, cfg.jid);

const knowledge = new Knowledge(cfg, new AbortController().signal);

const scope = {
  conversation: "a",
  plugin: "bench",
  trust: "public" as const,
  memory: "a",
  collections: () => ["local"],
};

const sample =
  '<message from="test@muc.localhost/guest" type="groupchat" id="abc"><body>hello</body></message>';

const n = Number(process.env.BENCH_N ?? 2000);

const metrics: Record<string, unknown> = {
  startupMs: process.uptime() * 1000,
  rssStart: process.memoryUsage().rss,
};

function bench(name: string, run: (i: number) => void) {
  const samples = [];
  const start = Bun.nanoseconds();

  for (let i = 0; i < n; i++) {
    const t = Bun.nanoseconds();

    run(i);
    samples.push((Bun.nanoseconds() - t) / 1e6);
  }

  const perSecond = (n * 1e9) / (Bun.nanoseconds() - start);

  samples.sort((a, b) => a - b);
  metrics[name] = {
    perSecond,
    p50ms: samples[n >> 1],
    p99ms: samples[Math.floor(n * 0.99)],
  };
}

try {
  bench("parse", () => identity(Parser.parse(sample)));
  bench("receive", (i) => {
    store.enqueue(String(i), sample);
    store.ack(String(i));
  });

  store.db.transaction(() => bench("batch", (i) => store.enqueue("b" + i, sample)))();
  await Bun.write(
    dir + "/docs.md",
    Array.from(
      { length: n },
      (_, i) => "# heading " + i + "\nKey exchange keywords " + i,
    ).join("\n"),
  );

  let last = performance.now();
  let lag = 0;

  const timer = setInterval(() => {
    const now = performance.now();

    lag = Math.max(lag, now - last - 5);
    last = now;
  }, 5);

  const indexed = performance.now();

  await knowledge.sync("local");
  metrics.indexMs = performance.now() - indexed;
  clearInterval(timer);
  metrics.maxLoopLagMs = lag;
  const start = performance.now();

  for (let i = 0; i < 100; i++) await knowledge.search(scope, "heading " + (i + 100));
  metrics.searchMeanMs = (performance.now() - start) / 100;
  const rt = new Runtime(models, fake(1));

  await rt.run(
    { prompt: "test", tools: ["knowledge_search"], policy: "OneLookup" },
    {
      model: "local",
      models: ["local"],
      tools: [
        lookupTool(
          "knowledge_search",
          "search",
          { query: { type: "string" } },
          ["query"],
          (a) => knowledge.search(scope, a.query),
        ),
      ],
      allowed: () => true,
    },
  );

  metrics.pi = rt.stats;
  metrics.rssEnd = process.memoryUsage().rss;
  console.log(JSON.stringify(metrics, null, 2));
} finally {
  store.close();
  knowledge.close();
  rmSync(dir, { recursive: true, force: true });
}
