// Copyright (C) 2026 ResonChat contributors.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Host, type Plugin } from "../../packages/core";

// Inline test doubles can close over a test's spies and temporary data.
export class FixtureHost extends Host {
  readonly fixtures: Plugin[] = [];
  protected override async loadPlugins() {
    return this.fixtures;
  }
}
