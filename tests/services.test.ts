// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Decisions } from "../packages/agent/decision";
import { Knowledge } from "../packages/agent/knowledge";
import { config } from "../packages/core/config";
import { Runtime } from "../packages/agent";
import { models } from "./fixtures/agent";

test("TypeSafe SDK routes to local Laya, coalesces calls and never sends local credentials", async () => {
  let calls = 0;
  let headers = new Headers();
  let path = "";
  let data: any;

  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        path = String(url);
        headers = new Headers(init?.headers);
        data = JSON.parse(String(init?.body));

        return Response.json({
          answers: {
            tier: { type: "choice", choice: "local", confidence: 0.97 },
            need: { type: "noul", noul: 0.01 },
          },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );

  try {
    const d = new Decisions(
      { local: { url: "http://127.0.0.1:8080", model: "laya-multilingual" } },
      new AbortController().signal,
    );

    const once = d.task("local", "query", {
      tier: {
        type: "choice",
        instructions: "model",
        criteria: { local: null, other: null },
      },
      need: { type: "noul", instructions: "need docs?" },
    });

    const [a, b] = await Promise.all([once(), once()]);

    expect(path).toBe("http://127.0.0.1:8080/v1/systemone");
    expect(headers.has("authorization")).toBe(false);
    expect(data.model).toBe("laya-multilingual");
    expect(calls).toBe(1);
    expect(a).toBe(b);
    const choices = {
      model: "other",
      models: ["local", "other"],
      tools: ["docs", "base"],
      sources: [],
    };
    const rule = { threshold: 0.8, model: "tier", tags: { docs: ["need"] } };

    expect(d.select(a, choices, rule)).toEqual({
      model: "local",
      tools: ["base"],
      sources: [],
    });
    mock.mockRejectedValueOnce(Error("offline"));
    expect(
      d.select(
        await d.task("local", "x", { need: { type: "noul", instructions: "?" } })(),
        choices,
        rule,
      ).tools,
    ).toEqual(choices.tools);
  } finally {
    mock.mockRestore();
  }
});

test("LightRAG returns scoped graph evidence; no grant means no query", async () => {
  const dir = mkdtempSync("/tmp/rbgraph-");
  const graph = new Knowledge(
    config.parse({
      jid: "b@x",
      owners: ["o@x"],
      data: dir,
      collections: {
        localGraph: {
          type: "graph",
          owner: "owner@example.org",
          url: "http://localhost:9622",
          locality: "local",
          trust: "private",
        },
        docs: {
          type: "graph",
          owner: "owner@example.org",
          url: "http://localhost:9621",
        },
      },
    }),
    new AbortController().signal,
  );

  const grant = {
    plugin: "test",
    conversation: "room",
    trust: "public" as const,
    memory: "m",
    collections: () => ["docs"],
  };
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ data: { entities: ["a"], relationships: ["b"], chunks: ["c"] } }),
  );

  try {
    expect(await graph.search(grant, "question", "mix")).toMatchObject([
      { collection: "docs", relationships: ["b"] },
    ]);

    expect(mock.mock.calls[0][0]).toBe("http://localhost:9621/query/data");
    expect(await graph.search({ ...grant, collections: () => [] }, "private")).toEqual(
      [],
    );
    expect(await graph.search({ ...grant, trust: "private" }, "secret")).toEqual([]);
    const both = { ...grant, collections: () => ["localGraph", "docs"] };
    expect(graph.available("localGraph", "public")).toBe(false);
    expect(mock).toHaveBeenCalledTimes(1);
    mock.mockResolvedValueOnce(Response.json({ data: { chunks: ["secret"] } }));
    expect(await graph.search({ ...both, trust: "private" }, "secret")).toMatchObject([
      { collection: "localGraph" },
    ]);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock.mock.calls[1][0]).toBe("http://localhost:9622/query/data");
  } finally {
    mock.mockRestore();
    graph.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no model or tool execution after cancellation or without a grant", async () => {
  const r = new Runtime(models);
  const g = { models: ["local"], model: "local", tools: [], allowed: () => false };

  await expect(
    r.run({ prompt: "test", signal: AbortSignal.abort() }, g),
  ).rejects.toThrow();
  await expect(r.run({ prompt: "test", model: "other" }, g)).rejects.toThrow();
  expect(r.stats.requests).toBe(0);
});
