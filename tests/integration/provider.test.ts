// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect } from "bun:test";
import { Runtime } from "../../packages/agent";
import { Decisions } from "../../packages/agent/decision";

test.skipIf(!process.env.RB_LIVE_PASSWORD)(
  "Pi and Laya clients over real loopback HTTP with fixture responses",
  async () => {
    const requests: string[] = [];
    let redirect = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,

      async fetch(req) {
        const path = new URL(req.url).pathname;

        requests.push(path);
        if (redirect && path !== "/elsewhere")
          return Response.redirect(new URL("/elsewhere", req.url), 307);
        if (path === "/v1/systemone") {
          if (req.headers.has("authorization"))
            return new Response("unexpected key", { status: 400 });
          return Response.json({ answers: { lookup: { type: "noul", noul: 0.95 } } });
        }

        const events = [
          { delta: { role: "assistant", content: "hello" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" },
        ];

        return new Response(
          events
            .map(
              (e) =>
                "data: " +
                JSON.stringify({
                  object: "chat.completion.chunk",
                  model: "fixture",
                  id: "fixture",
                  created: 1,
                  choices: [{ index: 0, ...e }],
                }) +
                "\n\n",
            )
            .join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      const url = "http://127.0.0.1:" + server.port;
      const rt = new Runtime({
        local: {
          provider: "openai-compatible",
          locality: "local",
          model: "fixture",
          baseUrl: url + "/v1",
          keyEnv: "RB_FIXTURE_KEY",
        },
      });

      process.env.RB_FIXTURE_KEY = "local";
      const d = new Decisions(
        { local: { url, model: "laya", locality: "local" } },
        new AbortController().signal,
      );

      expect(
        await d.task(
          "local",
          "query",
          {
            lookup: { type: "noul", instructions: "lookup?" },
          },
          undefined,
          "private",
        )(),
      ).toMatchObject({ lookup: { noul: 0.95 } });

      for (const policy of ["Direct", "Agent"] as const) {
        const r = await rt.run(
          { prompt: "hello", policy },
          {
            trust: "private",
            model: "local",
            models: ["local"],
            tools: [],
            allowed: () => false,
          },
        );
        expect(r.text).toBe("hello");
      }

      redirect = true;
      await expect(
        rt.run(
          { prompt: "secret" },
          {
            trust: "private",
            model: "local",
            models: ["local"],
            tools: [],
            allowed: () => false,
          },
        ),
      ).rejects.toThrow();
      expect(requests).toEqual([
        "/v1/systemone",
        "/v1/chat/completions",
        "/v1/chat/completions",
        "/v1/chat/completions",
      ]);
    } finally {
      delete process.env.RB_FIXTURE_KEY;
      server.stop(true);
    }
  },
);
