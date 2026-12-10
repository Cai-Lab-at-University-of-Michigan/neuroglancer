/**
 * @license
 * Copyright 2026 Cai Lab
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * The "custom" layout as part of the viewer state. A viewer that does not know
 * it shows one XY panel (TrackableValue ignores an invalid type), so an older
 * viewer is not broken by a newer portal.
 */

import { beforeAll, describe, expect, it } from "vitest";

import type * as LayoutModule from "#src/data_panel_layout.js";

let layouts: typeof LayoutModule;

beforeAll(async () => {
  // The module reads WebGL constants while loading, which node does not have.
  // Nothing here draws, so any number will do.
  (globalThis as any).WebGL2RenderingContext ??= new Proxy(
    {},
    { get: (_target, key) => (typeof key === "string" ? 0 : undefined) },
  );
  layouts = await import("#src/data_panel_layout.js");
});

// The specification only hands its parent navigation state to the
// cross-section map, which is not used here.
const parent: any = {
  addRef() {
    return this;
  },
  dispose() {},
};

const TREE = {
  split: "row",
  children: [
    { view: "xy" },
    { split: "column", children: [{ view: "xz" }, { view: "yz" }] },
  ],
};
const CUSTOM = { type: "custom", panels: TREE };

function spec(initial?: unknown) {
  const s = new layouts.DataPanelLayoutSpecification(parent, "xy");
  if (initial !== undefined) s.restoreState(initial);
  return s;
}

describe("the custom layout", () => {
  it("is a registered layout, next to the old names", () => {
    expect(layouts.validateLayoutName("custom")).toBe("custom");
    for (const name of ["4panel", "3panel", "3panel-xy", "xy-3d", "3d"]) {
      expect(layouts.validateLayoutName(name)).toBe(name);
    }
  });

  it("is restored with its tree and written back unchanged", () => {
    const s = spec(CUSTOM);
    expect(s.type.value).toBe("custom");
    expect(s.toJSON()).toEqual(CUSTOM);
  });

  it("falls back to the default when its tree is invalid", () => {
    for (const panels of [
      undefined,
      null,
      "xy",
      { split: "row", children: [{ view: "xy" }, { view: "xy" }] },
      { split: "row", children: [{ view: "xy" }] },
    ]) {
      const s = spec({ type: "custom", panels });
      expect(s.type.value).toBe("xy");
      expect(s.toJSON()).toBe("xy");
    }
  });

  it("falls back to the default for the bare word", () => {
    expect(spec("custom").type.value).toBe("xy");
  });

  it("keeps no tree for a layout that has none", () => {
    const s = spec({ type: "4panel", panels: TREE });
    expect(s.panels.value).toBeUndefined();
    expect(s.toJSON()).toBe("4panel");
  });

  it("drops the tree when the layout is named again", () => {
    const s = spec(CUSTOM);
    s.restoreState("4panel");
    expect(s.panels.value).toBeUndefined();
    expect(s.toJSON()).toBe("4panel");
  });

  it("keeps the cross sections it already carries", () => {
    const s = spec({
      ...CUSTOM,
      orthographicProjection: true,
    });
    expect(s.toJSON()).toEqual({ ...CUSTOM, orthographicProjection: true });
  });

  it("does not signal when its own state is restored again", () => {
    // A signal rebuilds every panel, and the viewer restores state often.
    const s = spec(CUSTOM);
    let signals = 0;
    s.changed.add(() => ++signals);
    s.restoreState(CUSTOM);
    s.restoreState(JSON.parse(JSON.stringify(CUSTOM)));
    expect(signals).toBe(0);
  });

  it("signals when only the tree changes", () => {
    const s = spec(CUSTOM);
    let signals = 0;
    s.changed.add(() => ++signals);
    s.panels.changed.add(() => ++signals);
    s.restoreState({
      type: "custom",
      panels: { split: "column", children: [{ view: "xz" }, { view: "xy" }] },
    });
    expect(signals).toBeGreaterThan(0);
    expect(s.type.value).toBe("custom");
  });

  it("is cleared by reset", () => {
    const s = spec(CUSTOM);
    s.reset();
    expect(s.type.value).toBe("xy");
    expect(s.panels.value).toBeUndefined();
  });

  it("still restores the older layouts as before", () => {
    for (const name of ["4panel", "xy-3d", "3panel", "3panel-xy"]) {
      expect(spec(name).toJSON()).toBe(name);
      expect(spec({ type: name }).toJSON()).toBe(name);
    }
  });
});

describe("the layout container", () => {
  // Counts how often the container builds its panels, with the real building
  // swapped out: it needs WebGL, and only the count matters here.
  function counted() {
    const built: string[] = [];
    const saved = new Map<string, any>();
    for (const name of ["xy", "custom"]) {
      const entry = layouts.LAYOUTS.get(name)!;
      saved.set(name, entry.factory);
      entry.factory = (container: any) => {
        built.push(JSON.stringify(container.specification.toJSON()));
        return { dispose() {} } as any;
      };
    }
    const restore = () => {
      for (const [name, factory] of saved) {
        layouts.LAYOUTS.get(name)!.factory = factory;
      }
    };
    return { built, restore };
  }

  const viewer: any = {
    navigationState: parent,
    display: { updateStarted: { add: () => () => {} } },
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const B = {
    type: "custom",
    panels: { split: "column", children: [{ view: "3d" }, { view: "xz" }] },
  };

  it("builds the panels again when one custom layout replaces another", async () => {
    const { built, restore } = counted();
    try {
      const c = new layouts.DataPanelLayoutContainer(viewer, "xy");
      await settle();
      c.restoreState(CUSTOM);
      await settle();
      c.restoreState(B);
      await settle();
      // The type stays "custom" from A to B: only the tree tells them apart.
      expect(built).toEqual([
        JSON.stringify("xy"),
        JSON.stringify(CUSTOM),
        JSON.stringify(B),
      ]);
      // The same tree again builds nothing.
      c.restoreState(JSON.parse(JSON.stringify(B)));
      await settle();
      expect(built).toHaveLength(3);
      c.dispose();
    } finally {
      restore();
    }
  });
});
