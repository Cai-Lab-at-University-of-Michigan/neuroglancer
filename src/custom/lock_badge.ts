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
 * The text in the first slice window that says which part is locked.
 *
 * A page element and not a drawing on the overlay canvas: the text changes
 * with every slice the user scrolls, and repainting that canvas would wipe a
 * stroke being drawn.
 */

import type { Axis, LockRegion } from "#src/custom/lock_region.js";
import { voxelAt } from "#src/custom/lock_region.js";

export interface LockBadge {
  text: string;
  background: string;
  color: string;
}

const INSIDE = { background: "#00e5ff", color: "#111111" };
const OUTSIDE = { background: "#ff9800", color: "#111111" };

/**
 * What to write in a window that looks along `axis`, with the view at
 * `position` on that axis; null when the position is not known.
 */
export function lockBadge(
  region: LockRegion,
  readScale: number | null,
  axis: Axis,
  position: number,
): LockBadge | null {
  if (!Number.isFinite(position)) return null;
  const { first, last } = region[axis];
  const range = `${first}–${last}`;
  const name = axis.toUpperCase();
  const current = voxelAt(position);
  if (current < first || current > last) {
    const text =
      axis === "z"
        ? `Slice ${current} is outside the locked slices ${range}`
        : `${name} ${current} is outside the locked ${name} ${range}`;
    return { text, ...OUTSIDE };
  }
  const what = axis === "z" ? "slices" : name;
  const level = readScale === null ? "" : `, read at ${readScale}x`;
  const text = `Locked: ${what} ${range} (${last - first + 1})${level}`;
  return { text, ...INSIDE };
}

/** Keeps one badge on the page, and touches it only when something changed. */
export class LockBadgeElement {
  private element: HTMLElement | null = null;
  private shown = "";

  update(window: HTMLElement | null, badge: LockBadge | null): void {
    if (window === null || badge === null) {
      this.element?.remove();
      this.element = null;
      this.shown = "";
      return;
    }
    if (this.element === null) {
      this.element = document.createElement("div");
      this.element.className = "neuroglancer-lock-badge";
      // The mouse must reach the window under it.
      this.element.style.cssText =
        "position: absolute; top: 10px; right: 10px; z-index: 1;" +
        "max-width: calc(100% - 20px); box-sizing: border-box;" +
        "padding: 3px 8px; border-radius: 4px; pointer-events: none;" +
        "font: bold 12px sans-serif;";
    }
    // A layout change replaces the windows, and the badge goes with the old one.
    if (this.element.parentElement !== window) window.appendChild(this.element);
    const shown = JSON.stringify(badge);
    if (shown === this.shown) return;
    this.shown = shown;
    this.element.textContent = badge.text;
    this.element.style.background = badge.background;
    this.element.style.color = badge.color;
  }
}
