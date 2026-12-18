// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

export type Trust = "public" | "private";
export type Locality = "local" | "remote";

export type Protection =
  | { readonly trust: "public" }
  | { readonly trust: "private"; readonly recipients: readonly string[] };

export function canUse(trust: Trust, locality?: Locality) {
  return trust === "public" || locality === "local";
}
