// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { dirname, resolve } from "node:path";
import { bareJid } from "../control/identity";
import { z } from "zod";

export const room = z.object({
  jid: z.string().regex(bareJid),
  nick: z.string().min(1),
  auto: z.boolean().default(true),
  passwordEnv: z.string().optional(),
  pq: z.boolean().optional(),
});

const locality = z.enum(["local", "remote"]).optional();
const trust = z.enum(["public", "private"]).default("public");
const id = z.string().regex(/^[\w-]+$/);

export const config = z.strictObject({
  jid: z.string().regex(/^[^@/\s]+@[^@/\s]+(\/[^\s]+)?$/),
  owners: z.array(room.shape.jid).min(1),
  passwordEnv: z.string().default("XMPP_PASSWORD"),
  host: z.string().optional(),
  port: z.number().int().positive().optional(),
  directTLS: z.boolean().default(false),
  data: z.string().default("data"),
  plugins: z.array(z.string().trim().min(1)).default([]),
  rooms: z.array(room).default([]),
  pq: z
    .object({
      enabled: z.boolean().default(false),
      library: z.string().min(1).optional(),
      plugins: z.array(id).default([]),
    })
    .optional(),
  models: z
    .record(
      id,
      z
        .object({
          locality,
          provider: z.string(),
          model: z.string(),
          baseUrl: z.url().optional(),
          keyEnv: z.string().optional(),
          contextWindow: z.number().int().positive().optional(),
          maxTokens: z.number().int().positive().optional(),
        })
        .refine(
          (m) => m.locality !== "local" || !!m.baseUrl,
          "Local models require an explicit baseUrl",
        )
        .refine((m) => (m.provider === "openai-compatible" ? !!m.baseUrl : !!m.keyEnv)),
    )
    .default({}),
  decisions: z
    .record(
      id,
      z.object({
        locality,
        url: z.url(),
        model: z.string(),
        keyEnv: z.string().optional(),
      }),
    )
    .default({}),
  collections: z
    .record(
      id,
      z.discriminatedUnion("type", [
        z.object({
          trust,
          type: z.literal("local"),
          owner: room.shape.jid,
          dir: z.string(),
        }),
        z.object({
          trust,
          locality,
          type: z.literal("graph"),
          owner: room.shape.jid,
          url: z.url(),
          keyEnv: z.string().optional(),
        }),
      ]),
    )
    .default({}),
});

export type Config = z.infer<typeof config>;

export async function loadConfig(file: string): Promise<Config> {
  const path = resolve(file);
  const parsed = config.parse(Bun.TOML.parse(await Bun.file(path).text()));
  parsed.plugins = parsed.plugins.map((entry) => resolve(dirname(path), entry));
  return parsed;
}

export function secret(name: string) {
  const value = process.env[name];

  if (!value) throw Error("Missing environment variable " + name);

  return value;
}
