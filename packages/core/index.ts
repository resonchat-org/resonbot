// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { pathToFileURL } from "node:url";
import type { XMPPElement } from "xmppts/lib/ltx/index";
import type { Command, Request, Response } from "xmppts/lib/plugins/xep0050/index";
import { AgentCore, Runtime, type Factory } from "../agent";
import {
  Identity,
  roomSubject,
  type Execution,
  type Actor,
  type Subject,
} from "../control/identity";
import { State, type Store } from "../storage";
import type { Locality, Protection } from "./trust";
import type { Config } from "./config";

export interface ReplyOptions {
  language: string;
  extra: XMPPElement[];
  parent: string;
  quoteLength: number;
  signal: AbortSignal;
}

export interface Event {
  receivedAt?: number;
  type: "message" | "presence" | "iq";
  conversation: string;
  from: string;
  xml: XMPPElement;
  body?: string;
  room: boolean;
  id: string;
  pq?: {
    readonly recipients: readonly string[];
    sender: string;
    deviceId: number;
    fingerprint: string;
  };
  reply: (text: string, options?: ReplyOptions) => void | Promise<void>;
}

export type PluginCommand = Pick<Command, "node" | "name"> & {
  subject: Subject;
  access: "owner" | "admin" | ((actor: Actor, subject: Subject) => boolean);
  run(request: Request, actor: Actor): Response | Promise<Response>;
};

export type Listener = (
  event: Event & {
    stopPropagation(): void;
    actor: Actor;
    execution?: Execution;
    readonly agent: ReturnType<AgentCore["forExecution"]>;
  },
) => void | Promise<void>;

type Subscription = { ctx: PluginContext; listener: Listener };

export interface Plugin {
  id: string;
  dependencies?: string[];
  setup(ctx: PluginContext): void | Promise<void>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export class Host {
  private readonly registry = new Map<string, Plugin>();
  get plugins(): ReadonlyMap<string, Plugin> {
    return this.registry;
  }
  active = new Map<string, PluginContext>();
  private core?: AgentCore;
  get agent() {
    if (!this.core) throw Error("Host is not running");
    return this.core;
  }
  commands = new Map<string, Command>();
  services = new Map<string, unknown>();
  roomListeners = new Set<(jid: string) => void>();
  features = new Set<string>();
  advertise?: (feature: string, enabled: boolean) => void;
  readonly listeners = new Map<
    Event["type"],
    {
      filters: Set<Subscription>;
      handlers: Set<Subscription>;
    }
  >();
  registerCommand?: (c: Command) => () => void;
  private started = false;

  readonly identity: Identity;
  constructor(
    readonly state: State,
    readonly config: Config,
    private readonly runtime = new Runtime(config.models),
  ) {
    this.identity = new Identity(state, config.jid, config.owners);
  }

  protected async loadPlugins(): Promise<Plugin[]> {
    const plugins: Plugin[] = [];
    for (const entry of this.config.plugins) {
      const module = await import(pathToFileURL(entry).href);
      const plugin = module.default;
      if (
        typeof plugin?.id !== "string" ||
        !/^[\w-]+$/.test(plugin.id) ||
        typeof plugin.setup !== "function" ||
        (plugin.dependencies !== undefined &&
          (!Array.isArray(plugin.dependencies) ||
            !plugin.dependencies.every((id: unknown) => typeof id === "string"))) ||
        (plugin.start !== undefined && typeof plugin.start !== "function") ||
        (plugin.stop !== undefined && typeof plugin.stop !== "function")
      )
        throw TypeError("Invalid plugin default export in " + entry);
      plugins.push(plugin);
    }
    return plugins;
  }

  async start() {
    if (this.started) throw Error("Host already started");
    this.started = true;
    try {
      for (const plugin of await this.loadPlugins()) {
        if (
          this.registry.has(plugin.id) ||
          ["memory", "knowledge", "decision"].includes(plugin.id)
        )
          throw Error("Duplicate or reserved plugin " + plugin.id);
        this.registry.set(plugin.id, plugin);
      }
      const visiting = new Set<string>();
      const ordered = new Set<Plugin>();
      const visit = (id: string) => {
        const plugin = this.registry.get(id);
        if (!plugin || visiting.has(id)) throw Error("Missing or cyclic plugin " + id);
        if (ordered.has(plugin)) return;
        visiting.add(id);
        for (const dep of plugin.dependencies ?? []) visit(dep);
        visiting.delete(id);
        ordered.add(plugin);
      };
      for (const id of this.registry.keys()) visit(id);

      this.core = new AgentCore(this.state, this.config, this.runtime, this.identity);
      for (const plugin of ordered) {
        const ctx = new PluginContext(this, plugin.id);
        this.active.set(plugin.id, ctx);
        await plugin.setup(ctx);
        await plugin.start?.();
      }
    } catch (error) {
      try {
        await this.close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Startup and cleanup failed");
      }
      throw error;
    }
  }

  async dispatch(
    event: Event,
    actor = event.room
      ? this.identity.occupant(event.from)
      : this.identity.direct(event.from),
  ) {
    const group = this.listeners.get(event.type);
    if (!group) return;
    const protection: Protection = event.pq
      ? { trust: "private", recipients: event.pq.recipients }
      : { trust: "public" };
    let stopped = false;
    const stopPropagation = () => {
      stopped = true;
    };
    for (const { ctx, listener } of [...group.filters, ...group.handlers]) {
      if (stopped) break;
      if (ctx.signal.aborted || (event.pq && !this.config.pq?.plugins.includes(ctx.id)))
        continue;

      const controller = new AbortController();
      try {
        const principal = event.room ? roomSubject(event.conversation) : actor.user;
        const execution =
          principal?.jid === event.conversation
            ? Object.freeze({ ...protection, actor, principal, audience: principal })
            : undefined;
        const agent = execution
          ? this.agent.forExecution(
              ctx.id,
              execution,
              AbortSignal.any([controller.signal, ctx.signal]),
            )
          : undefined;
        await listener({
          ...event,
          actor,
          execution,
          stopPropagation,
          get agent() {
            if (!agent) throw Error("No verified execution subject");
            return agent;
          },
        });
      } catch {
        this.state.audit("system", event.type, "listener_failed");
      } finally {
        controller.abort();
      }
    }
  }

  async close() {
    const failures: unknown[] = [];
    for (const [id, ctx] of [...this.active].reverse()) {
      this.active.delete(id);
      ctx.dispose(failures);
      try {
        await this.registry.get(id)?.stop?.();
      } catch (error) {
        failures.push(error);
      }
    }
    this.registry.clear();
    this.core?.close();
    this.core = undefined;
    this.started = false;
    if (failures.length) throw new AggregateError(failures, "Plugin shutdown failed");
  }
}

export class PluginContext {
  private abort = new AbortController();
  private cleanups: Array<() => void> = [];
  get bot() {
    return this.host.identity.bot;
  }
  readonly signal = this.abort.signal;
  readonly storage: Store;
  readonly config: Store;

  constructor(
    private host: Host,
    readonly id: string,
  ) {
    this.storage = host.state.scope("plugin/" + id);
    this.config = host.state.scope("config/" + id);
  }

  dispose(failures: unknown[]) {
    this.abort.abort();
    for (const fn of this.cleanups.reverse()) {
      try {
        fn();
      } catch (error) {
        failures.push(error);
      }
    }
    this.cleanups.length = 0;
  }

  logger = (message: string) =>
    console.info(JSON.stringify({ plugin: this.id, message }));

  roomMembership(room: string, jid: string) {
    return this.host.identity.roomMembership(roomSubject(room), jid);
  }

  onRoom(fn: (jid: string) => void) {
    for (const [jid] of this.host.state.scope("rooms").list()) fn(jid);
    this.host.roomListeners.add(fn);
    this.cleanups.push(() => this.host.roomListeners.delete(fn));
  }

  feature(name: string) {
    if (this.host.features.has(name)) throw Error("Duplicate feature");
    this.host.features.add(name);
    this.cleanups.push(() => {
      this.host.features.delete(name);
      this.host.advertise?.(name, false);
    });
    this.host.advertise?.(name, true);
  }

  events = {
    on: (type: Event["type"], listener: Listener, filter = false) => {
      const groups = this.host.listeners;
      const group = groups.get(type) ?? {
        filters: new Set<Subscription>(),
        handlers: new Set<Subscription>(),
      };
      groups.set(type, group);
      const listeners = filter ? group.filters : group.handlers;
      const subscription = { ctx: this, listener };
      listeners.add(subscription);
      this.cleanups.push(() => {
        listeners.delete(subscription);
        if (!group.filters.size && !group.handlers.size) groups.delete(type);
      });
    },
  };

  scheduler = {
    schedule: (ms: number, fn: () => void, repeat = false) => {
      const handle = repeat ? setInterval(fn, ms) : setTimeout(fn, ms);
      const stop = () => clearTimeout(handle);

      this.cleanups.push(stop);

      return stop;
    },
  };

  private add<T>(registry: Map<string, T>, name: string, value: T) {
    if (registry.has(name)) throw Error("Duplicate registration " + name);

    registry.set(name, value);
    this.cleanups.push(() => registry.delete(name));
  }

  services = {
    register: (name: string, value: unknown) =>
      this.add(this.host.services, name, value),
    get: <T>(name: string) => {
      if (!this.host.services.has(name)) throw Error("Unavailable service " + name);
      return this.host.services.get(name) as T;
    },
  };

  private ownCommands: Command[] = [];

  attach() {
    if (!this.host.registerCommand) return;
    for (const cmd of this.ownCommands.splice(0)) {
      this.cleanups.push(this.host.registerCommand(cmd));
    }
  }

  commands = {
    register: (c: PluginCommand) => {
      if (
        c.node.startsWith("urn:resonbot:") &&
        !c.node.startsWith("urn:resonbot:" + this.id + ":")
      )
        throw Error("Reserved command node");

      const check = (actor: Actor) => {
        if (this.signal.aborted) return false;
        if (typeof c.access === "function") return c.access(actor, c.subject) === true;
        return c.access === "owner"
          ? actor.isOwner(c.subject)
          : c.access === "admin" && actor.canManage(c.subject);
      };
      const cmd: Command = {
        node: c.node,
        name: c.name,
        allowed: (from) => check(this.host.identity.direct(from)),
        run: (request) => {
          const actor = this.host.identity.direct(request.from);
          if (!check(actor)) throw TypeError("Forbidden");
          return c.run(request, actor);
        },
      };

      this.add(this.host.commands, c.node, cmd);
      this.ownCommands.push(cmd);
      this.attach();
    },
  };

  tools = {
    register: (name: string, factory: Factory, locality: Locality = "remote") =>
      this.add(this.host.agent.tools, name, { factory, locality }),
  };
}
