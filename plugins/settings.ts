// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { z } from "zod";
import { roomSubject } from "../packages/control/identity";
import type { PluginContext } from "../packages/core";

export function roomSettings<T extends { enabled: boolean }, S extends object>(
  ctx: PluginContext,
  schema: z.ZodType<T>,
  instructions: string,
  prepare: (settings: T) => S,
) {
  // A settings change cancels every in-flight operation for this room.
  const enabled = new Map<string, { settings: T; signal: AbortSignal } & S>();
  ctx.onRoom((jid) => {
    let current = schema.parse(ctx.config.get(jid) ?? {});
    let controller: AbortController | undefined;
    function publish() {
      controller?.abort();
      if (!current.enabled) {
        enabled.delete(jid);
        return;
      }
      controller = new AbortController();
      enabled.set(jid, {
        ...prepare(current),
        settings: current,
        signal: AbortSignal.any([ctx.signal, controller.signal]),
      });
    }
    publish();
    const name = ctx.id + " — " + jid;
    ctx.commands.register({
      name,
      node: "urn:resonbot:" + ctx.id + ":room:" + encodeURIComponent(jid),
      subject: roomSubject(jid),
      access: "admin",
      run(request) {
        const revision = JSON.stringify(current);
        const old = request.state as { revision: string; settings?: T } | undefined;
        if (request.action !== "execute" && old?.revision !== revision)
          throw TypeError("Stale settings");
        if (request.action === "execute" || request.action === "prev")
          return {
            form: {
              type: "form",
              title: name,
              instructions,
              fields: [
                {
                  type: "text-multi",
                  var: "settings",
                  label: "Settings (JSON)",
                  values: JSON.stringify(old?.settings ?? current, null, 2).split("\n"),
                },
              ],
            },
            actions: ["next"],
            state: { revision },
          };
        if (request.action === "next") {
          const fields = request.form?.fields;
          if (fields?.length !== 1 || fields[0].var !== "settings")
            throw TypeError("Invalid settings");
          const settings = schema.parse(JSON.parse(fields[0].values.join("\n")));
          return {
            note: "Confirm " + name + "\n" + JSON.stringify(settings, null, 2),
            actions: ["prev", "complete"],
            execute: "complete",
            state: { revision, settings },
          };
        }
        if (request.action !== "complete" || !old?.settings)
          throw TypeError("Invalid transition");
        const settings = schema.parse(old.settings);
        ctx.config.set(jid, settings);
        current = settings;
        publish();
        return { note: "Saved " + name };
      },
    });
  });
  return enabled;
}
