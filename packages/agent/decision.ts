// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { TypeSafeClient, type Questions } from "@typesafe-ai/sdk";
import { z } from "zod";
import { canUse, type Trust } from "../core/trust";
import { secret, type Config } from "../core/config";

const probability = z.number().min(0).max(1);

const answer = z.discriminatedUnion("type", [
  z.object({ type: z.literal("choice"), choice: z.string(), confidence: probability }),
  z.object({ type: z.literal("noul"), noul: probability }),
  z.object({ type: z.literal("score"), score: z.number() }),
]);

type Answers = Record<string, z.infer<typeof answer>>;

export class Decisions {
  private clients = new Map<string, TypeSafeClient>();
  stats = { requests: 0, failed: 0 };

  constructor(
    private config: Config["decisions"],
    private signal: AbortSignal,
  ) {}

  task(
    name: string,
    state: string,
    questions: Questions,
    signal?: AbortSignal,
    trust: Trust = "public",
  ) {
    if (!canUse(trust, this.config[name]?.locality))
      return async (): Promise<Answers> => ({});
    let pending: Promise<Answers> | undefined;
    return () => (pending ??= this.ask(name, state, questions, signal));
  }

  private async ask(
    name: string,
    state: string,
    questions: Questions,
    signal?: AbortSignal,
  ): Promise<Answers> {
    const c = this.config[name];

    if (!Object.hasOwn(this.config, name)) return {};

    const cancel = AbortSignal.any([
      this.signal,
      AbortSignal.timeout(3000),
      ...(signal ? [signal] : []),
    ]);

    try {
      cancel.throwIfAborted();
      let client = this.clients.get(name);

      if (!client) {
        // The SDK requires a key even for unauthenticated local Laya.
        client = new TypeSafeClient({
          baseURL: c.url,
          apiKey: c.keyEnv ? secret(c.keyEnv) : "local",
          compression: false,
          retry: { maxRetries: 0 },
          fetch: async (url, init) => {
            const headers = new Headers(init?.headers);

            if (!c.keyEnv) headers.delete("authorization");

            const response = await fetch(url, { ...init, headers, redirect: "error" });
            // SDK 0.7 drains a clone while locking the original reader. Bun marks
            // the original body used even after releaseLock(). Cache the JSON once.
            const text = await response.text();

            return Object.assign(
              new Response(text, {
                status: response.status,
                headers: response.headers,
              }),
              { text: async () => text },
            );
          },
        });
        this.clients.set(name, client);
      }

      this.stats.requests++;
      const result = await client.systemOne(
        { model: c.model, state, questions },
        { signal: cancel },
      );
      const answers = z.record(z.string(), answer).parse(result.answers);

      for (const [id, q] of Object.entries(questions)) {
        const a = answers[id];
        if (
          a?.type !== q.type ||
          (a.type === "choice" &&
            q.type === "choice" &&
            !Object.hasOwn(q.criteria, a.choice))
        )
          throw Error("Bad answer");
      }

      return answers;
    } catch {
      this.signal.throwIfAborted();
      signal?.throwIfAborted();
      this.stats.failed++;

      return {};
    }
  }

  select(
    answers: Answers,
    candidates: { model: string; models: string[]; tools: string[]; sources: string[] },
    rules: { model?: string; tags?: Record<string, string[]>; threshold: number },
  ) {
    const a = answers[rules.model ?? ""];
    const model =
      a?.type === "choice" &&
      a.confidence >= rules.threshold &&
      candidates.models.includes(a.choice)
        ? a.choice
        : candidates.model;

    const keep = (id: string) => {
      const tags = rules.tags?.[id];
      return (
        !tags?.length ||
        tags.some((t) => {
          const r = answers[t];
          return r?.type !== "noul" || r.noul > 1 - rules.threshold;
        })
      );
    };

    return {
      model,
      tools: candidates.tools.filter(keep),
      sources: candidates.sources.filter(keep),
    };
  }
}
