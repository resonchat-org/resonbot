// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Local } from "./local";

globalThis.onmessage = async ({ data: { path, dir } }) => {
  try {
    const db = new Local(path);
    try {
      postMessage({ ok: await db.sync(dir) });
    } finally {
      db.db.close();
    }
  } catch {
    postMessage({ error: "Index sync failed" });
  }
};
