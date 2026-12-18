// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { bareJid, roomSubject } from "../packages/control/identity";
import type { Listener, Plugin } from "../packages/core";
import type { Moderation } from "../packages/xmpp";
import { roomId } from "../packages/xmpp/reply";
import { roomSettings } from "./settings";

const eligible = (relation: string) => relation === "member" || relation === "none";
const count = z.int().min(1).max(50);
const template = z.string().max(500);
const schema = z.strictObject({
  enabled: z.boolean().default(false),
  maxFreqCount: count.default(3),
  sendInterval: z.number().nonnegative().default(0.6),
  maxTypingSpeed: z.number().positive().default(8),
  maxRepeatCount: count.default(3),
  minEditSpeed: z.number().min(0).max(1).default(0.6),
  repeatRatio: z.number().positive().default(20),
  resetLimit: z.number().positive().default(60),
  banNicks: z.array(z.string().trim().min(1)).default([]),
  announceBan: z.boolean().default(false),
  banAllRooms: z.boolean().default(false),
  acceptBansFrom: z.array(z.string().regex(bareJid)).default([]),
  cleanCache: z.int().min(1).max(86400).default(3600),
  retract: z.boolean().default(false),
  reason: template.default("Spam"),
  tooFastWarning: template.default("%v: Please stop sending lots of messages quickly"),
  repeatWarning: template.default("%v: Please stop sending repetitive messages"),
  banLog: template.default("Spammer %v expelled, whose JID is %v"),
});
type Settings = z.infer<typeof schema>;

// Bound work on the event loop. Long messages still get exact matching.
function similar(a: string, b: string, ratio: number) {
  if (!ratio) return false;
  if (a === b) return true;
  if (a.length > 2048 || b.length > 2048) return false;
  const x = [...a],
    y = [...b];
  const limit = Math.floor(Math.max(x.length, y.length) * ratio);
  if (Math.abs(x.length - y.length) > limit) return false;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  let row = new Array<number>(prev.length);
  for (let i = 1; i <= x.length; i++) {
    row[0] = i;
    let min = i;
    for (let j = 1; j <= y.length; j++) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + Number(x[i - 1] !== y[j - 1]),
      );
      min = Math.min(min, row[j]);
    }
    if (min > limit) return false;
    [prev, row] = [row, prev];
  }
  return prev[y.length] <= limit;
}

class Checks {
  last?: { time: number; text: string; id: string };
  fast: string[] = [];
  repeats: string[] = [];
  lastFast = 0;
  check(text: string, id: string, time: number, c: Settings) {
    const prev = this.last;
    this.last = { time, text, id };
    const length = [...text].length;
    if (length > c.repeatRatio * new Set(text).size) return { ban: [id] };
    if (!prev) return {};
    if (time - this.lastFast > 1000 * c.resetLimit) this.fast = [];
    const seconds = (time - prev.time) / 1000 - c.sendInterval;
    if (seconds <= 0 || length / seconds >= c.maxTypingSpeed) {
      this.lastFast = time;
      if (!this.fast.length) this.fast.push(prev.id);
      this.fast.push(id);
    }
    if (similar(prev.text, text, c.minEditSpeed)) {
      if (!this.repeats.length) this.repeats.push(prev.id);
      this.repeats.push(id);
    } else this.repeats = [];
    if (this.fast.length > c.maxFreqCount) return { ban: this.fast };
    if (this.repeats.length > c.maxRepeatCount) return { ban: this.repeats };
    if (this.repeats.length === c.maxRepeatCount) return { warn: c.repeatWarning };
    if (this.fast.length === c.maxFreqCount && this.lastFast === time)
      return { warn: c.tooFastWarning };
    return {};
  }
}

function format(template: string, ...args: string[]) {
  return template.replace(/%[vs]/g, () => args.shift() ?? "");
}

async function ban(
  mod: Moderation,
  room: string,
  jid: string,
  { settings, banned }: { settings: Settings; banned: Map<string, number> },
) {
  // A second room can request the same ban before the first IQ completes.
  if ((banned.get(jid) ?? 0) > Date.now()) return false;
  banned.set(jid, Infinity);
  try {
    await mod.ban(room, jid, settings.reason);
    banned.set(jid, Date.now() + 10000);
    return true;
  } catch (error) {
    banned.delete(jid);
    throw error;
  }
}

const antispam: Plugin = {
  id: "antispam",
  setup(ctx) {
    const rooms = roomSettings(
      ctx,
      schema,
      "Enabling allows automatic bans. acceptBansFrom trusts listed rooms to trigger bans here. Encrypted spam is filtered privately.",
      () => ({ users: new Map<string, Checks>(), banned: new Map<string, number>() }),
    );
    ctx.scheduler.schedule(
      1000,
      () => {
        const now = Date.now();
        for (const { users, banned, settings } of rooms.values()) {
          for (const [jid, until] of banned) if (until <= now) banned.delete(jid);
          const cutoff = now - settings.cleanCache * 1000;
          for (const [key, user] of users)
            if (!user.last || user.last.time < cutoff) users.delete(key);
        }
      },
      true,
    );

    const inspect: Listener = async (e) => {
      const room = e.conversation;
      const jid = e.actor.user?.jid;
      const nick = e.from.slice(room.length + 1);
      const active = rooms.get(room);
      if (!active || !e.room || !jid || jid === ctx.bot.jid || !nick) return;
      const { settings: c, signal, users, banned } = active;
      if (
        !eligible(e.actor.of(roomSubject(room)).relation) ||
        !eligible(ctx.roomMembership(room, jid).relation)
      )
        return;
      const key = JSON.stringify([jid, e.pq?.recipients]);
      if (!e.pq && (banned.get(jid) ?? 0) > Date.now()) {
        e.stopPropagation();
        return;
      }
      let ids: string[] = [];
      if (e.type === "presence" && e.xml.getAttribute("type")) return;
      const blockedNick =
        !e.pq &&
        c.banNicks.some(
          (rule) => nick.includes(rule) || jid.split("@")[0].includes(rule),
        );
      if (!blockedNick) {
        const body = e.body?.trim();
        if (e.type !== "message" || !body) return;
        let user = users.get(key);
        if (!user) {
          user = new Checks();
          users.set(key, user);
        }
        const verdict = user.check(
          body,
          roomId(e.xml, room),
          e.receivedAt ?? Date.now(),
          c,
        );
        if (!verdict.ban) {
          if (verdict.warn) await e.reply(format(verdict.warn, nick));
          return;
        }
        ids = verdict.ban;
      }
      e.stopPropagation();
      users.delete(key);
      // A private verdict must not cause observable public moderation.
      if (e.pq) return;
      const mod = ctx.services.get<Moderation>("xmpp.moderation");
      const requests = [ban(mod, room, jid, active)];
      if (c.banAllRooms) {
        for (const [other, target] of rooms) {
          if (
            other !== room &&
            target.settings.acceptBansFrom.includes(room) &&
            eligible(ctx.roomMembership(other, jid).relation)
          ) {
            requests.push(ban(mod, other, jid, target));
          }
        }
      }
      const results = await Promise.allSettled(requests);
      if (results.some((r) => r.status === "rejected")) ctx.logger("Ban failed");
      if (c.retract)
        for (const id of new Set(ids)) {
          if (signal.aborted) return;
          if (!id) continue;
          try {
            await mod.retract(room, id, c.reason);
          } catch {
            ctx.logger("Retraction failed");
          }
        }
      const [local] = results;
      if (
        !signal.aborted &&
        c.announceBan &&
        local.status === "fulfilled" &&
        local.value
      )
        await e.reply(format(c.banLog, nick, jid));
    };
    ctx.events.on("presence", inspect, true);
    ctx.events.on("message", inspect, true);
  },
};

export default antispam;
