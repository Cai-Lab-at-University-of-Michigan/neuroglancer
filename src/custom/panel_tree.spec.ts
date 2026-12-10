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

import { describe, expect, it } from "vitest";

import type { PanelNode, SplitNode } from "#src/custom/panel_tree.js";
import {
  firstSliceView,
  flexOf,
  leafViews,
  panelTreesEqual,
  panelTreeToJson,
  parsePanelTree,
  sliceViewsOf,
  TrackablePanelTree,
} from "#src/custom/panel_tree.js";

const XY = { view: "xy" };
const XZ = { view: "xz" };
const YZ = { view: "yz" };
const V3D = { view: "3d" };
const row = (...children: unknown[]) => ({ split: "row", children });
const column = (...children: unknown[]) => ({ split: "column", children });
const nested = (depth: number) => {
  let node: unknown = XY;
  for (let i = 0; i < depth; ++i) node = row(node, XZ);
  return node;
};

// The same cases the portal's backend refuses, so the two cannot drift.
const BAD: [string, unknown][] = [
  ["null", null],
  ["undefined", undefined],
  ["a list", []],
  ["a string", "xy"],
  ["a number", 3],
  ["empty object", {}],
  ["view and split together", { view: "xy", ...row(XZ, YZ) }],
  ["split with no children", { split: "row" }],
  ["children with no split", { children: [XY, XZ] }],
  ["unknown view", { view: "xyz" }],
  ["upper-case view", { view: "XY" }],
  ["empty view", { view: "" }],
  ["numeric view", { view: 1 }],
  ["same view twice", row(XY, XY)],
  ["same view twice across levels", row(XY, column(XZ, XY))],
  ["five windows", row(XY, XZ, YZ, V3D, XY)],
  ["one child", row(XY)],
  ["no children", row()],
  ["five children", row(XY, XZ, YZ, V3D, XY)],
  ["unknown split", { split: "diagonal", children: [XY, XZ] }],
  ["children not a list", { split: "row", children: "xy" }],
  ["a view with children", { view: "xy", children: [XZ, YZ] }],
  ["a view with weights", { view: "xy", weights: [1] }],
  ["weights too short", { ...row(XY, XZ), weights: [1] }],
  ["weights too long", { ...row(XY, XZ), weights: [1, 1, 1] }],
  ["weight zero", { ...row(XY, XZ), weights: [0, 1] }],
  ["weight negative", { ...row(XY, XZ), weights: [-1, 1] }],
  ["weight above the cap", { ...row(XY, XZ), weights: [9, 1] }],
  ["weight fractional", { ...row(XY, XZ), weights: [1.5, 1] }],
  ["weight a string", { ...row(XY, XZ), weights: ["1", 1] }],
  ["weight true", { ...row(XY, XZ), weights: [true, 1] }],
  ["weight NaN", { ...row(XY, XZ), weights: [NaN, 1] }],
  ["weight Infinity", { ...row(XY, XZ), weights: [Infinity, 1] }],
  ["weights not a list", { ...row(XY, XZ), weights: 2 }],
  ["unknown key at the top", { ...row(XY, XZ), colour: "red" }],
  ["unknown key in a window", { view: "xy", zoom: 2 }],
  ["four deep", nested(4)],
  ["very deep", nested(5000)],
];

const GOOD: [string, unknown][] = [
  ["one window", XY],
  ["side by side", row(XY, XZ)],
  ["stacked", column(XY, XZ)],
  ["big left, two right", row(XY, column(XZ, YZ))],
  ["two by two", column(row(XY, XZ), row(V3D, YZ))],
  ["four in a row", row(XY, XZ, YZ, V3D)],
  ["uneven", { ...row(XY, XZ), weights: [2, 1] }],
  ["three splits deep", row(XY, row(XZ, row(YZ, V3D)))],
];

describe("parsePanelTree", () => {
  it.each(BAD)("refuses %s", (_name, obj) => {
    expect(() => parsePanelTree(obj)).toThrow();
  });

  it.each(GOOD)("round trips %s", (_name, obj) => {
    expect(panelTreeToJson(parsePanelTree(obj))).toEqual(obj);
  });

  it("refuses a very deep tree by its depth, not by overflowing the stack", () => {
    expect(() => parsePanelTree(nested(5000))).toThrow(/nests at most 3/);
  });

  it("refuses a very wide split without building it", () => {
    const wide = { split: "row", children: new Array(200_000).fill(XY) };
    expect(() => parsePanelTree(wide)).toThrow(/2 to 4 children/);
  });

  it("does not keep what it was given", () => {
    const input = row(XY, XZ);
    const tree = parsePanelTree(input);
    (input.children as unknown[]).push(YZ);
    expect(leafViews(tree)).toEqual(["xy", "xz"]);
  });
});

describe("reading a tree", () => {
  const tree = parsePanelTree(row(V3D, column(XZ, XY)));

  it("lists the views in reading order", () => {
    expect(leafViews(tree)).toEqual(["3d", "xz", "xy"]);
    expect(sliceViewsOf(tree)).toEqual(["xz", "xy"]);
  });

  it("gives the scale bar to the first slice window, not to 3D", () => {
    expect(firstSliceView(tree)).toBe("xz");
    expect(firstSliceView(parsePanelTree(V3D))).toBeUndefined();
    expect(firstSliceView(parsePanelTree(row(V3D, YZ)))).toBe("yz");
  });

  it("shares a split evenly unless it has weights", () => {
    const even = parsePanelTree(row(XY, XZ)) as SplitNode;
    expect([flexOf(even, 0), flexOf(even, 1)]).toEqual([1, 1]);
    const uneven = parsePanelTree({
      ...row(XY, XZ),
      weights: [3, 1],
    }) as SplitNode;
    expect([flexOf(uneven, 0), flexOf(uneven, 1)]).toEqual([3, 1]);
  });

  it("compares trees by content", () => {
    expect(
      panelTreesEqual(tree, parsePanelTree(row(V3D, column(XZ, XY)))),
    ).toBe(true);
    expect(
      panelTreesEqual(tree, parsePanelTree(row(V3D, column(XY, XZ)))),
    ).toBe(false);
    expect(panelTreesEqual(undefined, undefined)).toBe(true);
    expect(panelTreesEqual(tree, undefined)).toBe(false);
  });
});

describe("TrackablePanelTree", () => {
  it("restores a valid tree and writes it back unchanged", () => {
    const t = new TrackablePanelTree();
    t.restoreState(row(XY, column(XZ, YZ)));
    expect(t.toJSON()).toEqual(row(XY, column(XZ, YZ)));
  });

  it("drops an invalid tree instead of half keeping it", () => {
    const t = new TrackablePanelTree();
    t.restoreState(row(XY, XZ));
    t.restoreState(row(XY, XY));
    expect(t.value).toBeUndefined();
    expect(t.toJSON()).toBeUndefined();
  });

  it("does not signal when the same tree is restored again", () => {
    // The viewer restores its state often; a signal rebuilds every panel.
    const t = new TrackablePanelTree();
    let signals = 0;
    t.changed.add(() => ++signals);
    t.restoreState(row(XY, XZ));
    t.restoreState(row(XY, XZ));
    t.restoreState(parsePanelTree(row(XY, XZ)) as PanelNode);
    expect(signals).toBe(1);
  });

  it("signals when the tree changes, and when it goes away", () => {
    const t = new TrackablePanelTree();
    let signals = 0;
    t.changed.add(() => ++signals);
    t.restoreState(row(XY, XZ));
    t.restoreState(row(XZ, XY));
    t.reset();
    t.reset();
    expect(signals).toBe(3);
  });
});
