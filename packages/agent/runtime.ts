// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model, AssistantMessage } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { canUse, type Trust } from "../core/trust";
import { secret, type Config } from "../core/config";

export const budgets = {
  Direct: { requests: 1, rounds: 0, calls: 0 },
  OneLookup: { requests: 2, rounds: 1, calls: 1 },
  Agent: { requests: 8, rounds: 4, calls: 8 },
};

const defaults = { timeout: 60000, resultBytes: 4096, maxTokens: 2048 };

export interface Task {
  prompt: string;
  system?: string;
  history?: Message[];
  model?: string;
  tools?: string[];
  policy?: keyof typeof budgets;
  limits?: Partial<typeof defaults & typeof budgets.Agent>;
  signal?: AbortSignal;
  purpose?: "summary" | "task";
}

export interface RunOptions {
  trust?: Trust;
  check?: () => void;
  charge?: (tokens: number) => void;
  model: string;
  models: string[];
  tools: AgentTool<any>[];
  allowed: (name: string) => boolean;
}

export const textOf = (m: AssistantMessage) =>
  m.content.map((c) => (c.type === "text" ? c.text : "")).join("");

export function lookupTool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  fn: (args: Record<string, string>, signal?: AbortSignal) => unknown,
): AgentTool<any> {
  return {
    name,
    label: name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },

    async execute(_, args, signal) {
      const result = await fn(args, signal);
      return {
        content: [{ type: "text", text: JSON.stringify(result ?? null) }],
        details: undefined,
      };
    },
  };
}

export class Runtime {
  private models = builtinModels();
  stats = {
    active: 0,
    requests: 0,
    calls: 0,
    tokens: 0,
    summaries: 0,
    failures: 0,
    retries: 0,
  };

  constructor(
    private config: Config["models"],
    private stream?: StreamFn,
  ) {
    for (const [name, c] of Object.entries(config)) {
      if (!c.baseUrl || c.provider !== "openai-compatible") continue;

      const provider = "resonbot-" + name;
      const model: Model<"openai-completions"> = {
        provider,
        api: "openai-completions",
        id: c.model,
        name: c.model,
        baseUrl: c.baseUrl,
        input: ["text"],
        reasoning: false,
        contextWindow: c.contextWindow ?? 8192,
        maxTokens: c.maxTokens ?? 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };

      this.models.setProvider(
        createProvider({
          id: provider,
          baseUrl: c.baseUrl,
          models: [model],
          auth: { apiKey: { name, resolve: async () => ({ auth: {} }) } },
          api: openAICompletionsApi(),
        }),
      );
    }
  }

  available(name: string, trust: Trust) {
    const cfg = this.config[name];
    return (
      Object.hasOwn(this.config, name) &&
      canUse(trust, cfg.locality) &&
      (trust === "public" || !!cfg.baseUrl)
    );
  }

  resolve(name: string): Model<Api> {
    const cfg = this.config[name];

    if (!Object.hasOwn(this.config, name)) throw Error("Missing model");

    const provider =
      cfg.provider === "openai-compatible" ? "resonbot-" + name : cfg.provider;
    const model = this.models.getModel(provider, cfg.model);

    if (!model) throw Error("Unknown model " + name);

    return cfg.baseUrl ? { ...model, baseUrl: cfg.baseUrl } : model;
  }

  async run(task: Task, g: RunOptions) {
    const name = task.model ?? g.model;

    if (!g.models.includes(name) || !this.available(name, g.trust ?? "public"))
      throw Error("Model denied");

    if (this.stats.active >= 16) throw Error("Too many tasks");

    const model = this.resolve(name);
    const transport =
      g.trust === "private"
        ? {
            fetch: Object.assign(
              async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = new URL(input instanceof Request ? input.url : input);
                if (url.origin !== new URL(model.baseUrl).origin)
                  throw Error("Unexpected model origin");
                return fetch(input, { ...init, redirect: "error" });
              },
              { preconnect: fetch.preconnect },
            ),
          }
        : {};
    const apiKey =
      this.stream || !this.config[name].keyEnv
        ? undefined
        : secret(this.config[name].keyEnv!);

    const b = { ...defaults, ...budgets[task.policy ?? "Direct"] };

    for (const k of Object.keys(b) as (keyof typeof b)[]) {
      const value = task.limits?.[k] ?? b[k];

      if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid limit");

      b[k] = Math.min(value, b[k]);
    }

    if (!b.requests || !b.timeout || !b.maxTokens) throw Error("Budget exhausted");

    const signal = AbortSignal.any([
      AbortSignal.timeout(b.timeout),
      ...(task.signal ? [task.signal] : []),
    ]);

    signal.throwIfAborted();
    const history = task.history ?? [];

    if (history.some((m) => m.role === "system"))
      throw Error("Untrusted system history");

    const tools = g.tools.filter(
      (t) => task.tools?.includes(t.name) && g.allowed(t.name),
    );
    let requests = 0;
    let calls = 0;
    let rounds = 0;
    let tokens = 0;

    this.stats.active++;
    if (task.purpose === "summary") this.stats.summaries++;

    const record = (m: AssistantMessage) => {
      g.charge?.(m.usage.totalTokens);
      tokens += m.usage.totalTokens;
      this.stats.tokens += m.usage.totalTokens;
    };

    try {
      let answer: AssistantMessage | undefined;

      if (!b.rounds && !this.stream) {
        g.check?.();
        this.stats.requests++;
        requests++;
        answer = await this.models.completeSimple(
          model,
          {
            systemPrompt: task.system,
            messages: [
              ...history,
              { role: "user", content: task.prompt, timestamp: Date.now() },
            ],
          },
          { ...transport, apiKey, signal, maxTokens: b.maxTokens, maxRetries: 0 },
        );

        record(answer);
      } else {
        const seen = new WeakSet<AssistantMessage>();
        const agent = new Agent({
          initialState: {
            model,
            systemPrompt: task.system ?? "",
            tools: b.rounds && b.calls && b.requests > 1 ? tools : [],
            messages: history,
          },
          streamFn: (m, ctx, opts) => {
            signal.throwIfAborted();
            if (requests >= b.requests) throw Error("Request budget exhausted");

            g.check?.();
            requests++;
            this.stats.requests++;
            const options = {
              ...opts,
              ...transport,
              apiKey,
              maxTokens: b.maxTokens,
              maxRetries: 0,
              signal,
            };
            const final =
              requests === b.requests || calls >= b.calls || rounds >= b.rounds;
            const context = final
              ? {
                  ...ctx,
                  messages: ctx.messages.map((msg) =>
                    msg.role === "system"
                      ? { ...msg, toolsAdded: [], toolsRemoved: [] }
                      : msg,
                  ),
                }
              : ctx;

            return this.stream
              ? this.stream(m, context, options)
              : this.models.streamSimple(m, context, options);
          },
          beforeToolCall: async ({ assistantMessage: m, toolCall }) => {
            signal.throwIfAborted();
            if (!seen.has(m)) {
              const batch = m.content.filter((c) => c.type === "toolCall");

              if (
                requests >= b.requests ||
                rounds >= b.rounds ||
                calls + batch.length > b.calls ||
                batch.some(
                  (t) => !tools.some((x) => x.name === t.name) || !g.allowed(t.name),
                )
              )
                return {
                  block: true,
                  reason: "Batch denied by policy",
                  terminate: true,
                };

              seen.add(m);
              rounds++;
              calls += batch.length;
            }

            if (!g.allowed(toolCall.name))
              return { block: true, reason: "Authorization revoked", terminate: true };

            this.stats.calls++;

            return undefined;
          },
          afterToolCall: async ({ result }) => {
            const text = result.content
              .map((c) => (c.type === "text" ? c.text : ""))
              .join("\n");
            return {
              content: [
                {
                  type: "text",
                  text: new TextDecoder().decode(
                    new TextEncoder().encode(text).subarray(0, b.resultBytes),
                    { stream: true },
                  ),
                },
              ],
              details: null,
            };
          },
          finishTurn: ({ message }) => {
            record(message);
            if (requests >= b.requests) return { action: "end" };
          },
        });

        const cancel = () => agent.abort();

        signal.addEventListener("abort", cancel, { once: true });

        try {
          await agent.prompt(task.prompt);
        } finally {
          signal.removeEventListener("abort", cancel);
        }

        answer = agent.state.messages.findLast(
          (m): m is AssistantMessage => m.role === "assistant",
        );
      }

      signal.throwIfAborted();
      if (
        !answer ||
        answer.stopReason === "error" ||
        answer.stopReason === "aborted" ||
        answer.content.some((c) => c.type === "toolCall")
      )
        throw Error("Inference failed or tool budget exhausted");

      return {
        text: textOf(answer),
        answer,
        usage: { requests, rounds, calls, tokens },
      };
    } catch (e) {
      this.stats.failures++;
      throw e;
    } finally {
      this.stats.active--;
    }
  }
}
