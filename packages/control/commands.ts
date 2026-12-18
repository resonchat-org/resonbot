// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Command, Request, Response } from "xmppts/lib/plugins/xep0050/index";
import { NS } from "xmppts/lib/plugins/xep0050/index";
import { Parser, type XMPPElement } from "xmppts/lib/ltx/index";
import type { DataForm } from "xmppts/lib/plugins/xep0004/form";
import { roomSubject, type Subject, type Actor } from "./identity";
import type { Host } from "../core";
import { room } from "../core/config";
import { key } from "../storage";

type Values = Record<string, string>;

const commands = {
  status: ["System status"],
  rooms: ["Manage rooms", "jid", "nick", "action"],
  delegates: ["Manage my delegates", "jid", "action"],
  admins: ["Manage bot administrators", "jid", "action"],
  models: [
    "Configure models",
    "action",
    "dailyTokens",
    "concurrency",
    "plugin",
    "conversation",
    "models",
    "model",
    "decision",
    "tools",
  ],
  contexts: ["Manage room contexts", "host", "jid", "action"],
  knowledge: [
    "Manage knowledge collections",
    "plugin",
    "conversation",
    "collections",
    "document",
    "action",
  ],
};

type Group = keyof typeof commands;

const options: Partial<Record<Group, string[]>> = {
  rooms: ["join", "leave", "auto", "manual"],
  delegates: ["reader", "editor", "remove"],
  contexts: ["invite", "cancel", "accept", "decline", "leave", "remove"],
  models: ["allocate", "select"],
  admins: ["add", "remove"],
  knowledge: ["share", "revoke", "bind", "unbind", "sync", "list", "read", "edit"],
};

const fieldLabels: Record<string, string> = {
  jid: "JID",
  nick: "Nickname",
  action: "Action",
  plugin: "Plugin ID",
  conversation: "Recipient bare JID",
  models: "Allowed models (comma-separated)",
  model: "Default model",
  decision: "Decision service",
  tools: "Allowed tools (comma-separated)",
  host: "Host room JID",
  dailyTokens: "Daily token allowance (optional)",
  concurrency: "Concurrent requests (optional)",
  collections: "Collection name",
  document: "Document path (read or edit)",
};

const split = (s = "") => [
  ...new Set(
    s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  ),
];

const requireValue = (s: string) => {
  if (!s) throw TypeError("Missing field");
  return s;
};

const namespace = "urn:resonbot:";

export class Control {
  private serial = Promise.resolve();

  constructor(
    private h: Host,
    private channel: {
      status: () => unknown;
      room: (jid: string, nick: string, action: string) => Promise<void>;
    },
  ) {}

  private rooms(actor: Actor) {
    return this.h.state
      .scope("rooms")
      .list()
      .map(([jid]) => roomSubject(jid))
      .filter((room) => actor.canManage(room));
  }

  private targets(actor: Actor): Subject[] {
    const targets: Subject[] = this.rooms(actor);
    if (actor.user) targets.push(actor.user);
    if (actor.canManage(this.h.identity.bot)) targets.push(this.h.identity.bot);
    return targets;
  }

  private collections(actor: Actor) {
    return Object.keys(this.h.config.collections).filter((name) =>
      this.h.agent.collections.canShare(actor, name),
    );
  }

  private available(actor: Actor) {
    const access = this.h.agent.collections;
    return this.targets(actor).flatMap((recipient) => {
      const names = Object.keys(this.h.config.collections).filter((name) =>
        access.usable(name, recipient),
      );
      if (!names.length) return [];
      return [
        {
          recipient,
          collections: names,
          bindings: [...this.h.plugins.keys()].map((plugin) => ({
            plugin,
            collections: access.active(plugin, recipient),
          })),
        },
      ];
    });
  }

  private checkCollection(actor: Actor, v: Values) {
    const access = this.h.agent.collections;
    const name = requireValue(v.collections);
    const owner = access.owner(name);
    if (v.action === "bind" || v.action === "unbind") {
      const recipient = this.h.identity.subject(v.conversation);
      if (
        !actor.canManage(recipient) ||
        (v.action === "bind" && !access.usable(name, recipient))
      )
        throw TypeError("Binding denied");
      return;
    }
    if (v.action === "share" || v.action === "revoke")
      this.h.identity.subject(v.conversation);
    const write = v.action === "sync" || v.action === "edit";
    if (!(write ? actor.canManage(owner) : access.canShare(actor, name)))
      throw TypeError("Collection access denied");
  }

  private allowed(group: Group, from: string) {
    const identity = this.h.identity;
    const actor = identity.direct(from);
    if (!actor.user) return false;
    if (group === "delegates") return true;
    if (group === "contexts")
      return this.rooms(actor).some((room) => actor.isOwner(room));
    if (group === "knowledge")
      return this.collections(actor).length > 0 || this.available(actor).length > 0;
    if (group === "models")
      return (
        actor.canManage(identity.bot) ||
        this.targets(actor).some((s) => this.h.agent.models.allocation(s))
      );
    return group === "admins"
      ? actor.isOwner(identity.bot)
      : actor.canManage(identity.bot);
  }

  private describe(group: Group, from: string) {
    const actor = this.h.identity.direct(from);
    const h = this.h;
    switch (group) {
      case "status":
        return {
          uptime: process.uptime(),
          xmpp: this.channel.status(),
          plugins: [...h.active.keys()],
          stats: h.agent.runtime.stats,
          decisions: h.agent.decisions.stats,
          models: Object.entries(h.config.models).map(([id, m]) => ({
            id,
            configured: !m.keyEnv || !!process.env[m.keyEnv],
          })),
        };
      case "rooms":
        return h.state.scope("rooms").list();
      case "delegates":
        return h.identity.delegates(actor.user!.jid);
      case "admins":
        return { owners: [...h.identity.owners], admins: h.identity.listAdmins() };
      case "models": {
        const manager = actor.canManage(h.identity.bot);
        const targets = manager
          ? [...h.agent.models.recipients(), ...this.targets(actor)]
          : this.targets(actor);
        return {
          catalog: manager
            ? {
                models: Object.keys(h.config.models),
                decisions: Object.keys(h.config.decisions),
                tools: [...h.agent.tools.keys()],
              }
            : undefined,
          resources: [...new Map(targets.map((s) => [s.jid, s])).values()].map(
            (recipient) => ({
              recipient,
              allocation: h.agent.models.allocation(recipient),
              selections: actor.canManage(recipient)
                ? [...h.plugins.keys()].map((plugin) => ({
                    plugin,
                    ...h.agent.models.selected(plugin, recipient),
                  }))
                : undefined,
            }),
          ),
        };
      }
      case "knowledge": {
        const access = h.agent.collections;
        return {
          managed: this.collections(actor).map((name) => ({
            name,
            owner: access.owner(name),
            editable:
              h.config.collections[name].type === "local" &&
              actor.canManage(access.owner(name)),
            shares: access.recipients(name),
          })),
          available: this.available(actor),
        };
      }
      case "contexts":
        return h.agent.contexts.visible(actor);
    }
  }

  commands(): Command[] {
    return (Object.keys(commands) as Group[]).map((group) => ({
      node: namespace + group,
      name: commands[group][0],
      allowed: (from) => this.allowed(group, from),
      run: (r) => this.run(group, r),
    }));
  }

  private async run(group: Group, r: Request): Promise<Response> {
    if (!this.allowed(group, r.from)) throw TypeError("Forbidden");
    const state = this.h.state.scope("control");
    const revisionKey =
      group === "delegates" ? key(group, r.from.split("/")[0]) : group;
    const revision = state.get<number>(revisionKey) ?? 0;

    const [title, ...keys] = commands[group];

    if (group === "status")
      return { note: JSON.stringify(this.describe(group, r.from), null, 2) };

    const old = r.state as
      { revision: number; values?: Values; hash?: string } | undefined;

    if (r.action === "execute" || r.action === "prev") {
      const fields: DataForm["fields"] = keys.map((name) => ({
        var: name,
        label: fieldLabels[name],
        values: old?.values?.[name] ? [old.values[name]] : [],
        ...(name === "action"
          ? {
              type: "list-single" as const,
              options: options[group]?.map((value) => ({ value, label: value })),
            }
          : { type: "text-single" as const }),
      }));
      return {
        form: {
          type: "form",
          title,
          instructions: JSON.stringify(this.describe(group, r.from), null, 2),
          fields,
        },
        actions: ["next"],
        state: { revision },
      };
    }

    if (!old || old.revision !== revision) throw TypeError("Stale command");

    if (r.action === "next") {
      const values: Values = Object.create(null);

      for (const f of r.form?.fields ?? []) {
        if (!f.var || !keys.includes(f.var) || f.var in values || f.values.length > 1)
          throw TypeError("Invalid fields");
        values[f.var] = f.values[0]?.trim() ?? "";
      }

      if (options[group] && !options[group]!.includes(values.action))
        throw TypeError("Invalid action");

      if (group === "knowledge") {
        this.checkCollection(this.h.identity.direct(r.from), values);
        const knowledge = this.h.agent.knowledge;
        const name = values.collections;
        if (values.action === "list")
          return { note: JSON.stringify(knowledge.sources(name)) };
        if (values.action === "read" || values.action === "edit") {
          const { body, hash } = knowledge.read(name, requireValue(values.document));
          if (values.action === "read") return { note: body || "(empty document)" };
          return {
            form: {
              type: "form",
              title: "Edit " + name + " / " + values.document,
              instructions:
                "Complete to replace the original document and update its index.",
              fields: [
                {
                  type: "text-multi",
                  var: "body",
                  label: "Document",
                  values: body.split(/\r?\n/),
                },
              ],
            },
            actions: ["prev", "complete"],
            execute: "complete",
            state: { revision, values, hash },
          };
        }
      }

      return {
        note:
          "Confirm these changes\n" +
          JSON.stringify(values, null, 2) +
          (group === "contexts" && ["accept", "invite"].includes(values.action)
            ? "\nJoining shares existing and future host history across participating rooms. Your previous room history stays separate."
            : ""),
        actions: ["prev", "complete"],
        execute: "complete",
        state: { revision, values },
      };
    }

    if (r.action !== "complete" || !old.values) throw TypeError("Invalid transition");

    if (group === "knowledge")
      this.checkCollection(this.h.identity.direct(r.from), old.values);
    if (group === "knowledge" && old.values.action === "edit") {
      const fields = r.form?.fields;
      if (
        !old.hash ||
        fields?.length !== 1 ||
        fields[0].var !== "body" ||
        !fields[0].values.length
      )
        throw TypeError("Missing document");
      this.h.agent.knowledge.edit(
        old.values.collections,
        old.values.document,
        fields[0].values.join("\n"),
        old.hash,
      );
    } else await this.apply(group, old.values, r.from);
    state.set(revisionKey, revision + 1);

    return { note: "Changes saved." };
  }

  private async apply(group: Group, v: Values, from: string) {
    const h = this.h;

    if (group === "rooms") {
      const jid = room.shape.jid.parse(v.jid);

      await this.channel.room(jid, v.nick, v.action);

      return;
    }

    if (group === "delegates") {
      if (v.action !== "reader" && v.action !== "editor" && v.action !== "remove")
        throw TypeError("Invalid delegation");
      h.identity.setDelegate(from, room.shape.jid.parse(v.jid), v.action);
      return;
    }

    if (group === "admins") {
      h.identity.setAdmin(from, room.shape.jid.parse(v.jid), v.action === "add");
      return;
    }

    const actor = h.identity.direct(from);
    if (group === "knowledge" && v.action === "sync") {
      await h.agent.knowledge.sync(requireValue(v.collections));

      return;
    }

    if (group === "contexts")
      return h.agent.contexts.change(actor, v.action, v.host, v.jid);
    const recipient = h.identity.subject(requireValue(v.conversation));
    if (group === "knowledge" && (v.action === "share" || v.action === "revoke")) {
      h.agent.collections.share(actor, v.collections, recipient, v.action === "share");
      return;
    }
    if (group === "models") {
      const models = split(v.models),
        tools = split(v.tools),
        decision = v.decision || undefined;
      if (
        models.some((m) => !Object.hasOwn(h.config.models, m)) ||
        tools.some((t) => !h.agent.tools.has(t)) ||
        (decision && !Object.hasOwn(h.config.decisions, decision))
      )
        throw TypeError("Invalid resources");
      if (v.action === "allocate") {
        h.agent.models.allocate(actor, recipient, {
          models,
          tools,
          decision,
          dailyTokens: v.dailyTokens ? Number(v.dailyTokens) : undefined,
          concurrency: v.concurrency ? Number(v.concurrency) : undefined,
        });
        return;
      }
      if (!h.plugins.has(v.plugin)) throw TypeError("Unknown plugin");
      h.agent.models.select(actor, v.plugin, recipient, {
        models,
        tools,
        decision,
        model: v.model || models[0] || "",
      });
      return;
    }
    if (group === "knowledge") {
      if (!h.plugins.has(v.plugin)) throw TypeError("Unknown plugin");
      h.agent.collections.bind(
        actor,
        v.plugin,
        recipient,
        v.collections,
        v.action === "bind",
      );
    }
  }

  // Serialize revision checks and cache exact replies across stream resumption.
  respond = (xml: XMPPElement, process: () => Promise<XMPPElement>) => {
    const job = this.serial.then(async () => {
      const from = xml.getAttribute("from") ?? "";
      const id = xml.getAttribute("id") ?? "";

      const node = xml.children[0].getAttribute("node") ?? "";
      const cache = this.h.state.scope("responses");
      const k = key(from, id, node);

      const hash = Bun.CryptoHasher.hash(
        "sha256",
        xml.children[0].toXMLString(),
        "hex",
      );
      // Recheck the visible set even when the user still manages some other
      // room or collection and can therefore discover the same command.
      const visibility = () => {
        const sensitive = (["contexts", "models", "knowledge"] as const).find(
          (group) => node === namespace + group,
        );
        if (!sensitive || !this.allowed(sensitive, from)) return;
        return Bun.CryptoHasher.hash(
          "sha256",
          JSON.stringify(this.describe(sensitive, from)),
          "hex",
        );
      };
      const prev = cache.get<{
        visibility?: string;
        hash: string;
        xml: string;
        expires: number;
      }>(k);
      const cmd =
        this.commands().find((c) => c.node === node) ?? this.h.commands.get(node);

      if (
        prev &&
        prev.expires > Date.now() &&
        prev.visibility === visibility() &&
        cmd?.allowed(from)
      ) {
        if (hash !== prev.hash) throw Error("Conflicting IQ");
        return Parser.parse(prev.xml);
      }

      const reply = await process();

      this.h.state.db.transaction(() => {
        if (reply.getAttribute("type") === "result")
          cache.set(k, {
            visibility: visibility(),
            hash,
            xml: reply.toXMLString(),
            expires: Date.now() + 300000,
          });
        this.h.state.audit(from, node, reply.getAttribute("type") ?? "error");
      })();

      return reply;
    });

    this.serial = job.then(
      () => {},
      () => {},
    );

    return job;
  };
}

export function isCommand(x: XMPPElement) {
  return (
    x.localName === "iq" &&
    x.getAttribute("type") === "set" &&
    x.children[0]?.namespaceURI === NS &&
    x.children[0].localName === "command"
  );
}
