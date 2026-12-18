// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Questions } from "@typesafe-ai/sdk";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { canUse, type Locality, type Protection, type Trust } from "../core/trust";
import type { Config } from "../core/config";
import { State, key, open } from "../storage";
import { Runtime, lookupTool, type Task } from "./runtime";
import { Decisions } from "./decision";
import { Knowledge, modes } from "./knowledge";
import { Collections } from "./knowledge/sharing";
import { Contexts } from "./context";
import { Models } from "./models";
import {
  sameSubject,
  type Execution,
  type Identity,
  type Subject,
} from "../control/identity";
import { Memory } from "./memory";

export { Runtime, lookupTool, type Task, budgets } from "./runtime";
export { Memory, Knowledge, Decisions };

export interface Scope {
  conversation: string;
  plugin: string;
  readonly trust: Trust;
  readonly memory: string;
  readonly publicMemory?: string;
  collections: () => string[];
}

export type Factory = (scope: Scope) => AgentTool<any>;
type Registration = { factory: Factory; locality: Locality };
export class AgentCore {
  readonly contexts: Contexts;
  readonly collections: Collections;
  readonly models: Models;
  readonly tools = new Map<string, Registration>();
  readonly memory: Memory;
  readonly knowledge: Knowledge;
  readonly decisions: Decisions;
  private abort = new AbortController();
  constructor(
    private state: State,
    config: Config,
    readonly runtime: Runtime,
    private identity: Identity,
  ) {
    this.contexts = new Contexts(state);
    this.collections = new Collections(state, config.collections);
    this.models = new Models(state, identity.bot);
    this.memory = new Memory(open(state.dir + "/memory.sqlite"));
    try {
      this.knowledge = new Knowledge({ ...config, data: state.dir }, this.abort.signal);
    } catch (error) {
      this.memory.db.close();
      throw error;
    }
    this.decisions = new Decisions(config.decisions, this.abort.signal);
    const builtin = (name: string, factory: Factory) =>
      this.tools.set(name, { factory, locality: "local" });
    const str = { type: "string" };
    builtin("memory_search", (s) =>
      lookupTool(
        "memory_search",
        "Find prior messages, notes or summaries",
        { query: { type: "string" } },
        ["query"],
        (a) => this.memory.read(s).search(a.query),
      ),
    );

    builtin("memory_get", (s) =>
      lookupTool(
        "memory_get",
        "Read a memory by ID",
        { id: { type: "integer" } },
        ["id"],
        (a) => this.memory.read(s).get(Number(a.id)),
      ),
    );
    builtin("knowledge_search", (s) =>
      lookupTool(
        "knowledge_search",
        "Find evidence in permitted collections",
        { query: str, mode: { type: "string", enum: modes } },
        ["query"],
        (a, signal) => this.knowledge.search(s, a.query, a.mode, signal),
      ),
    );

    builtin("knowledge_get", (s) =>
      lookupTool(
        "knowledge_get",
        "Read a local document chunk",
        { collection: str, id: { type: "integer" } },
        ["collection", "id"],
        (a) => this.knowledge.get(s, a.collection, Number(a.id)),
      ),
    );

    builtin("glossary_lookup", (s) =>
      lookupTool(
        "glossary_lookup",
        "Look up an exact term",
        { term: str, language: str },
        ["term"],
        (a) => this.knowledge.lookup(s, a.term, a.language),
      ),
    );
  }
  close() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.tools.clear();
    this.knowledge.close();
    this.memory.db.close();
  }
  scope(plugin: string, conversation: string): Scope {
    const principal = this.identity.subject(conversation);
    return this.resolve(plugin, principal);
  }

  private context(plugin: string, principal: Subject) {
    const owner =
      principal.type === "room" ? this.contexts.owner(principal.jid) : principal.jid;
    return key(this.state.account, plugin, principal.type, owner);
  }

  private resolve(
    plugin: string,
    principal: Subject,
    protection: Protection = { trust: "public" },
  ): Scope {
    const conversation = principal.jid;
    const base = this.context(plugin, principal);
    const { trust } = protection;
    const recipients =
      protection.trust === "private"
        ? [...new Set(protection.recipients)].sort()
        : undefined;
    if (recipients && (!recipients.length || principal.type !== "room"))
      throw Error("Invalid private audience");
    return Object.freeze({
      plugin,
      conversation,
      trust,
      memory: recipients ? key(base, "private", ...recipients) : base,
      publicMemory: recipients ? base : undefined,
      collections: () =>
        this.collections
          .active(plugin, principal)
          .filter((name) => this.knowledge.available(name, trust)),
    });
  }

  forExecution(plugin: string, execution: Execution, signal: AbortSignal) {
    signal = AbortSignal.any([signal, this.abort.signal]);
    const { principal, audience } = execution;
    if (!sameSubject(principal, audience)) throw Error("Audience mismatch");
    if (principal.type !== "room" && !execution.actor.canManage(principal))
      throw Error("Invalid principal");
    const { trust } = execution;
    const scope = this.resolve(plugin, principal, execution);
    const check = () => {
      signal.throwIfAborted();
      if (
        (principal.type !== "room" && !execution.actor.canManage(principal)) ||
        !sameSubject(this.identity.subject(principal.jid), principal) ||
        this.context(plugin, principal) !== (scope.publicMemory ?? scope.memory)
      )
        throw Error("Context changed");
      return scope;
    };
    const read = () => {
      const selected = this.models.selected(plugin, principal);
      if (trust === "public") return selected;
      const models = selected.models.filter((name) =>
        this.runtime.available(name, trust),
      );

      return {
        ...selected,
        models,
        model: models.includes(selected.model) ? selected.model : (models[0] ?? ""),
      };
    };
    const run = (task: Task) => {
      check();
      const b = read();
      const name = task.model ?? b.model;
      const selected = new Map<string, Registration>();
      for (const n of task.tools ?? []) {
        const registration = this.tools.get(n);
        if (registration && canUse(trust, registration.locality) && b.tools.includes(n))
          selected.set(n, registration);
      }
      const tools = Array.from(selected, ([n, { factory }]) => {
        const tool = factory(scope);
        if (tool.name !== n) throw Error("Tool name mismatch");
        return tool;
      });
      const collections = scope.collections();
      const verify = () => {
        check();
        const now = read();
        const active = scope.collections();
        if (
          !now.models.includes(name) ||
          [...selected.keys()].some(
            (n) => !now.tools.includes(n) || this.tools.get(n) !== selected.get(n),
          ) ||
          collections.some((c) => !active.includes(c))
        )
          throw Error("Resource revoked");
      };
      return this.models.run(principal, async (quota, charge) => {
        const result = await this.runtime.run(
          {
            ...task,
            signal: task.signal ? AbortSignal.any([task.signal, signal]) : signal,
          },
          {
            ...b,
            trust,
            tools,
            charge,
            check: () => {
              quota();
              verify();
            },
            allowed: (n) => {
              verify();
              return selected.has(n);
            },
          },
        );
        verify();
        return result;
      });
    };
    const m = this.memory;
    const memory = m.read(scope, check);
    const k = this.knowledge;
    return {
      run,
      memory: {
        append: (
          message: Parameters<Memory["append"]>[1],
          options?: Parameters<Memory["append"]>[2],
        ) => m.append(check().memory, message, options),
        note: (text: string, id?: number) => m.note(check().memory, text, id),
        remove: (id: number) => m.remove(check().memory, id),
        ...memory,
      },
      knowledge: {
        lookup: (term: string, language?: string) => k.lookup(check(), term, language),
        get: (collection: string, id: number) => k.get(check(), collection, id),
        search: (query: string, mode?: string) =>
          k.search(check(), query, mode, signal),
      },
      select: this.decisions.select,
      decision: (state: string, questions: Questions) => {
        check();
        const name = read().decision;
        if (!name) return async () => ({});
        const decide = this.decisions.task(name, state, questions, signal, trust);
        return async () => {
          check();
          if (read().decision !== name) return {};
          const answers = await decide();
          check();
          return read().decision === name ? answers : {};
        };
      },
      compact: (
        instructions: string,
        options?: { minimum?: number; signal?: AbortSignal },
      ) =>
        m.compact(
          check().memory,
          async (prompt) =>
            (
              await run({
                prompt,
                system: instructions,
                purpose: "summary",
                signal: options?.signal,
              })
            ).text,
          options?.minimum,
        ),
    };
  }
}
