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

import { lockBadge } from "#src/custom/lock_badge.js";
import { parseLockRegion } from "#src/custom/lock_region.js";

const REGION = parseLockRegion({
  x_start: 100,
  x_end: 900,
  y_start: 200,
  y_end: 800,
  z_start: 70,
  z_end: 172,
})!;

// WCAG contrast of two "#rrggbb" colours.
function contrast(a: string, b: string): number {
  const luminance = (hex: string) =>
    [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

describe("lockBadge", () => {
  it("names the locked slices and the level they are read at", () => {
    expect(lockBadge(REGION, 2, "z", 120)).toMatchObject({
      text: "Locked: slices 70–171 (102), read at 2x",
      background: "#00e5ff",
    });
  });

  it("writes read at 1x, and leaves the part out when it is not known", () => {
    expect(lockBadge(REGION, 1, "z", 120)?.text).toBe(
      "Locked: slices 70–171 (102), read at 1x",
    );
    expect(lockBadge(REGION, null, "z", 120)?.text).toBe(
      "Locked: slices 70–171 (102)",
    );
  });

  it("turns orange and names the slice when it is outside", () => {
    expect(lockBadge(REGION, 2, "z", 26.5)).toMatchObject({
      text: "Slice 26 is outside the locked slices 70–171",
      background: "#ff9800",
    });
  });

  it("uses the same edges as the prompts", () => {
    const outside = (z: number) =>
      lockBadge(REGION, 2, "z", z)?.text.startsWith("Slice ");
    expect([70, 171, 171.5, 69.9995].map(outside)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect([69.9, 172, 171.9995].map(outside)).toEqual([true, true, true]);
  });

  it("names the depth axis of an XZ or YZ window", () => {
    expect(lockBadge(REGION, 2, "y", 500)?.text).toBe(
      "Locked: Y 200–799 (600), read at 2x",
    );
    expect(lockBadge(REGION, 2, "y", 812)?.text).toBe(
      "Y 812 is outside the locked Y 200–799",
    );
    expect(lockBadge(REGION, 2, "x", 500)?.text).toBe(
      "Locked: X 100–899 (800), read at 2x",
    );
  });

  it("is absent without a finite position", () => {
    expect(lockBadge(REGION, 2, "z", NaN)).toBeNull();
    expect(lockBadge(REGION, 2, "z", Infinity)).toBeNull();
  });

  it("has letters that can be read on both colours", () => {
    for (const position of [120, 26]) {
      const badge = lockBadge(REGION, 2, "z", position)!;
      expect(contrast(badge.background, badge.color)).toBeGreaterThan(4.5);
    }
  });
});
