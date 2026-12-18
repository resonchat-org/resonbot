// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

await Bun.build({
  entrypoints: ["apps/resonbot/main.ts", "packages/agent/knowledge/worker.ts"],
  outdir: "dist",
  target: "bun",
  naming: "[name].js",
  packages: "external",
  sourcemap: "linked",
  throw: true,
});
export {};
