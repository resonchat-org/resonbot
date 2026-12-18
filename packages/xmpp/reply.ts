// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { XMPPElement as El } from "xmppts/lib/ltx/index";
import type { ReplyOptions } from "../core";

const sid = "urn:xmpp:sid:0";
const reply = "urn:xmpp:reply:0";
const fallback = "urn:xmpp:fallback:0";

export function roomId(xml: El, room: string) {
  return (
    Array.from(xml.children)
      .find(
        (c) =>
          c.namespaceURI === sid &&
          c.localName === "stanza-id" &&
          c.getAttribute("by") === room &&
          c.getAttribute("id"),
      )
      ?.getAttribute("id") || ""
  );
}

export function parentId(xml: El, room: string) {
  return (
    roomId(xml, room) ||
    Array.from(xml.children)
      .find((c) => c.namespaceURI === sid && c.localName === "origin-id")
      ?.getAttribute("id") ||
    xml.getAttribute("id") ||
    ""
  );
}

export function attachReply(message: El, from: string, options: ReplyOptions) {
  message.appendChild(
    El.createElementNS(reply, "reply", { id: options.parent, to: from }),
  );
  const fb = message.appendChild(
    El.createElementNS(fallback, "fallback", { for: reply }),
  );
  fb.appendChild(
    El.createElementNS(fallback, "body", { start: 0, end: options.quoteLength }),
  );
  message.appendChild(
    El.createElementNS(sid, "origin-id", { id: message.getAttribute("id")! }),
  );
}

export function plainReply(
  room: string,
  from: string,
  text: string,
  options: ReplyOptions,
) {
  const message = El.createElementNS("jabber:client", "message", {
    to: room,
    type: "groupchat",
    id: crypto.randomUUID(),
  });
  message.appendChild(
    El.createElement("body", { "xml:lang": options.language }),
  ).textContent = text;
  for (const el of options.extra) message.appendChild(el);
  attachReply(message, from, options);
  message.appendChild(El.createElementNS("urn:xmpp:hints", "store"));
  return message;
}
