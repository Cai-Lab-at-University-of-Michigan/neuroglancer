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
 * The "custom" data panel layout: one to four windows, how they are split, and
 * which view each one shows.
 *
 *   {"view": "xy" | "xz" | "yz" | "3d"}
 *   {"split": "row" | "column", "children": [...], "weights": [...]?}
 *
 * Each view appears at most once, so the four views are also the most windows a
 * layout can have. This file holds only the shape and its rules, with no DOM or
 * WebGL, so everything that can be decided without a canvas is decided and
 * tested here. The same rules are enforced by the portal's backend.
 */

import { NullarySignal } from "#src/util/signal.js";
import type { Trackable } from "#src/util/trackable.js";

export type PanelView = "xy" | "xz" | "yz" | "3d";
export type SliceAxes = "xy" | "xz" | "yz";

export type SplitNode = {
  split: "row" | "column";
  children: PanelNode[];
  weights?: number[];
};
export type PanelNode = { view: PanelView } | SplitNode;

export const PANEL_VIEWS: readonly PanelView[] = ["xy", "xz", "yz", "3d"];

/** The share a child takes when a split gives no weights. */
export const DEFAULT_WEIGHT = 1;
export const MAX_WEIGHT = 8;
export const MAX_SPLIT_CHILDREN = 4;
/** Four windows nest at most three splits deep. */
export const MAX_DEPTH = 3;

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * Refuses a payload that nests too deep. Walks it with a list instead of
 * recursion and runs before any node is built, so a hostile payload cannot
 * overflow the stack.
 */
function refuseOversize(data: unknown) {
  const stack: [unknown, number][] = [[data, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    const children = isPlainObject(node) ? node.children : undefined;
    if (!Array.isArray(children)) continue;
    if (depth >= MAX_DEPTH) {
      throw new Error(`A layout nests at most ${MAX_DEPTH} splits deep.`);
    }
    // A split too wide is refused by parseNode before it looks at a child.
    if (children.length > MAX_SPLIT_CHILDREN) continue;
    for (const child of children) stack.push([child, depth + 1]);
  }
}

function parseNode(obj: unknown): PanelNode {
  if (!isPlainObject(obj)) throw new Error("A panel is an object.");
  const keys = Object.keys(obj);
  const isView = "view" in obj;
  const isSplit = "split" in obj || "children" in obj;
  if (isView === isSplit) {
    throw new Error("A panel is either a view or a split.");
  }
  if (isView) {
    if (keys.length !== 1) throw new Error("A view has no other keys.");
    const { view } = obj;
    if (!PANEL_VIEWS.includes(view as PanelView)) {
      throw new Error(`Unknown view: ${JSON.stringify(view)}.`);
    }
    return { view: view as PanelView };
  }
  for (const key of keys) {
    if (key !== "split" && key !== "children" && key !== "weights") {
      throw new Error(`Unknown key: ${JSON.stringify(key)}.`);
    }
  }
  const { split, children, weights } = obj;
  if (split !== "row" && split !== "column") {
    throw new Error(`Unknown split: ${JSON.stringify(split)}.`);
  }
  if (
    !Array.isArray(children) ||
    children.length < 2 ||
    children.length > MAX_SPLIT_CHILDREN
  ) {
    throw new Error(`A split has 2 to ${MAX_SPLIT_CHILDREN} children.`);
  }
  const node: SplitNode = { split, children: children.map(parseNode) };
  if (weights !== undefined) {
    if (!Array.isArray(weights) || weights.length !== children.length) {
      throw new Error("Weights need one number per child.");
    }
    for (const w of weights) {
      if (!Number.isInteger(w) || w < 1 || w > MAX_WEIGHT) {
        throw new Error(`A weight is a whole number from 1 to ${MAX_WEIGHT}.`);
      }
    }
    node.weights = [...weights];
  }
  return node;
}

/** The views of a tree in reading order. */
export function leafViews(node: PanelNode): PanelView[] {
  return "view" in node ? [node.view] : node.children.flatMap(leafViews);
}

/**
 * Checks a layout and returns it in normal form (only the keys that matter).
 * Throws on anything the portal would refuse: an unknown view or split, a view
 * twice, a split with one or five children, weights that do not fit, a key that
 * is not part of the format, or a tree nested too deep.
 */
export function parsePanelTree(obj: unknown): PanelNode {
  refuseOversize(obj);
  const tree = parseNode(obj);
  const views = leafViews(tree);
  if (new Set(views).size !== views.length) {
    throw new Error("Each view can appear only once.");
  }
  return tree;
}

/** The JSON a tree is saved as: the same keys it was parsed from. */
export function panelTreeToJson(node: PanelNode): unknown {
  if ("view" in node) return { view: node.view };
  const json: Record<string, unknown> = {
    split: node.split,
    children: node.children.map(panelTreeToJson),
  };
  if (node.weights !== undefined) json.weights = [...node.weights];
  return json;
}

/** The slice views a layout shows, in reading order. */
export function sliceViewsOf(node: PanelNode): SliceAxes[] {
  return leafViews(node).filter((v): v is SliceAxes => v !== "3d");
}

/** The slice view that carries the scale bar and the dimensions widget: the
 *  first slice window in reading order, or undefined with only a 3D window. */
export function firstSliceView(node: PanelNode): SliceAxes | undefined {
  return sliceViewsOf(node)[0];
}

/** A child's flex share in its split. */
export function flexOf(node: SplitNode, index: number): number {
  return node.weights?.[index] ?? DEFAULT_WEIGHT;
}

/** The layout shown when a "custom" layout has no usable tree. */
export const FALLBACK_TREE: PanelNode = { view: "xy" };

/** Whether two layouts are the same tree (an undefined layout equals only
 *  another undefined one). */
export function panelTreesEqual(
  a: PanelNode | undefined,
  b: PanelNode | undefined,
): boolean {
  const json = (n: PanelNode | undefined) =>
    n === undefined ? "" : JSON.stringify(panelTreeToJson(n));
  return json(a) === json(b);
}

/**
 * The tree of a "custom" layout as part of the viewer state. A tree that does
 * not validate is dropped, never half-kept. Setting an equal tree does not
 * signal a change: the viewer restores its state often, and a signal rebuilds
 * every panel.
 */
export class TrackablePanelTree implements Trackable {
  changed = new NullarySignal();
  private value_: PanelNode | undefined;

  get value(): PanelNode | undefined {
    return this.value_;
  }

  set value(tree: PanelNode | undefined) {
    if (panelTreesEqual(tree, this.value_)) return;
    this.value_ = tree;
    this.changed.dispatch();
  }

  restoreState(obj: unknown) {
    let tree: PanelNode | undefined;
    try {
      tree = obj === undefined ? undefined : parsePanelTree(obj);
    } catch {
      // Ignore an invalid tree, as TrackableValue ignores an invalid value.
      tree = undefined;
    }
    this.value = tree;
  }

  reset() {
    this.value = undefined;
  }

  toJSON(): unknown {
    return this.value_ === undefined ? undefined : panelTreeToJson(this.value_);
  }
}
