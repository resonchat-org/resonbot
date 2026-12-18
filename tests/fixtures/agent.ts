// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

export const models = {
  local: { provider: "openai", model: "gpt-4o-mini", keyEnv: "UNUSED" },
};

export function fake(
  batch: number,
  record: string[][] = [],
  name = "knowledge_search",
): StreamFn {
  return (_, ctx) => {
    const stream = createAssistantMessageEventStream();

    record.push(
      ctx.messages.flatMap((m) =>
        m.role === "system" ? (m.toolsAdded?.map((t) => t.name) ?? []) : [],
      ),
    );

    const tool = batch > 0 && record.length === 1;
    const msg = fauxAssistantMessage(
      tool
        ? Array.from({ length: batch }, () => fauxToolCall(name, { query: "🔑" }))
        : "ok",
      { stopReason: tool ? "toolUse" : "stop" },
    );

    stream.push({ type: "start", partial: msg });
    stream.push({ type: "done", reason: tool ? "toolUse" : "stop", message: msg });
    stream.end();

    return stream;
  };
}
