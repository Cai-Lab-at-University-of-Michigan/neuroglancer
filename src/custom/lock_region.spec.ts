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

import type { Axis } from "#src/custom/lock_region.js";
import {
  depthAxis,
  measureSeen,
  onWindowPlane,
  outsideLock,
  parseLockRegion,
  parseReadScale,
  planeNormal,
  sliceWindows,
  voxelAt,
  windowPlane,
} from "#src/custom/lock_region.js";
import type { Prompt, StrokePoint } from "#src/custom/prompt_annotations.js";
import type { ProjectionParameters } from "#src/projection_parameters.js";
import { updateProjectionParametersFromInverseViewAndProjection } from "#src/projection_parameters.js";
import { mat4, quat, vec3 } from "#src/util/geom.js";

// The orientations the layouts give their panels (data_panel_layout.ts).
const XY = quat.create();
const XZ = quat.rotateX(quat.create(), quat.create(), Math.PI / 2);
const YZ = quat.rotateY(quat.create(), quat.create(), Math.PI / 2);
const turned = (degrees: number) =>
  quat.rotateZ(quat.create(), quat.create(), (degrees * Math.PI) / 180);
const tilted = (degrees: number) =>
  quat.rotateX(quat.create(), quat.create(), (degrees * Math.PI) / 180);

const XYZ: Axis[] = ["x", "y", "z"];

// A slice panel as the viewer has it: a 2 px border on each side, so the
// element's client size is 4 px smaller than its offset size.
function panel(orientation: quat, width: number, height: number) {
  return {
    sliceView: {},
    navigationState: { pose: { orientation: { orientation } } },
    element: {
      offsetWidth: width,
      offsetHeight: height,
      clientWidth: Math.max(0, width - 4),
      clientHeight: Math.max(0, height - 4),
    },
  };
}
// The 3D panel has `sliceViews`, not `sliceView`.
const panel3d = { sliceViews: new Map(), element: { offsetWidth: 400 } };

// Unless a test says otherwise: 1 um per pixel, 1 um voxels, the view centred
// on (500, 500, 120) of an image of 1000 x 1000 x 242 voxels.
function measure(panels: unknown[], changes: object = {}) {
  return measureSeen({
    windows: sliceWindows({ display: { panels: new Set(panels) } }),
    axes: XYZ,
    position: { x: 500, y: 500, z: 120 },
    micronsPerPixel: 1,
    voxelMicrons: { x: 1, y: 1, z: 1 },
    upper: { x: 1000, y: 1000, z: 242 },
    ...changes,
  });
}
const seen = (x: unknown, y: unknown, z: unknown) => ({
  seen: { x, y, z },
  rotated: false,
});
const NOTHING = { x: null, y: null, z: null };

describe("measureSeen", () => {
  const four = (w: number, h: number) => [
    panel(XY, w, h),
    panel(XZ, w, h),
    panel3d,
    panel(YZ, w, h),
  ];
  const cases: [string, unknown[], unknown][] = [
    ["XY", [panel(XY, 800, 600)], seen([100, 900], [200, 800], null)],
    ["XZ", [panel(XZ, 800, 600)], seen([100, 900], null, [0, 242])],
    ["YZ", [panel(YZ, 800, 600)], seen(null, [200, 800], [0, 242])],
    ["4panel", four(400, 300), seen([300, 700], [350, 650], [0, 242])],
    [
      "3panel and 3panel-xy",
      [panel(XY, 400, 300), panel(XZ, 400, 300), panel(YZ, 400, 300)],
      seen([300, 700], [350, 650], [0, 242]),
    ],
    [
      "4panel with flat windows: YZ shows Z along its width",
      four(400, 100),
      seen([300, 700], [450, 550], [0, 242]),
    ],
    [
      "XY + XZ, flat",
      [panel(XY, 400, 100), panel(XZ, 400, 100)],
      seen([300, 700], [450, 550], [70, 170]),
    ],
    [
      "XZ + 3D",
      [panel(XZ, 400, 300), panel3d],
      seen([300, 700], null, [0, 242]),
    ],
    [
      "YZ + XZ",
      [panel(YZ, 400, 300), panel(XZ, 400, 300)],
      seen([300, 700], [350, 650], [0, 242]),
    ],
    [
      "XY + YZ",
      [panel(XY, 400, 300), panel(YZ, 400, 300)],
      seen([300, 700], [350, 650], [0, 242]),
    ],
    [
      "XY turned by 90 degrees",
      [panel(turned(90), 800, 600)],
      seen([200, 800], [100, 900], null),
    ],
  ];
  it.each(cases)("%s", (_name, panels, expected) => {
    expect(measure(panels)).toEqual(expected);
  });

  it("takes the wider of two windows on one axis, in either order", () => {
    const small = panel(XY, 100, 100);
    const wide = panel(XZ, 600, 40);
    const expected = seen([200, 800], [450, 550], [100, 140]);
    expect(measure([small, wide])).toEqual(expected);
    expect(measure([wide, small])).toEqual(expected);
  });

  it("gives the rotation instead of numbers for an oblique window", () => {
    expect(measure([panel(turned(10), 800, 600)])).toEqual({
      seen: NOTHING,
      rotated: true,
    });
    // One oblique window is enough, whatever the others show.
    expect(measure([panel(XZ, 400, 300), panel(turned(10), 400, 300)])).toEqual(
      { seen: NOTHING, rotated: true },
    );
  });

  it("counts Z in voxels of its own size", () => {
    // 400 px both ways: 400 um is 800 voxels of 0.5 um and 200 of 2 um.
    expect(
      measure([panel(XZ, 400, 400)], {
        voxelMicrons: { x: 0.5, y: 0.5, z: 2 },
      }),
    ).toEqual(seen([100, 900], null, [20, 220]));
  });

  it("reads the axes by name when the coordinate space lists z first", () => {
    expect(measure([panel(XY, 400, 100)], { axes: ["z", "y", "x"] })).toEqual(
      seen(null, [450, 550], [0, 242]),
    );
    // A display axis that is none of x, y and z is left out.
    expect(measure([panel(XY, 400, 100)], { axes: ["x", null, "z"] })).toEqual(
      seen([300, 700], null, null),
    );
  });

  it("gives nothing without a slice window, or with windows of size 0", () => {
    expect(measure([])).toEqual(seen(null, null, null));
    expect(measure([panel3d])).toEqual(seen(null, null, null));
    expect(
      measure([panel(XY, 0, 0), panel(turned(10), 0, 0), panel(XZ, 400, 0)]),
    ).toEqual(seen(null, null, null));
  });

  it("gives nothing for an axis on which no part of the image shows", () => {
    expect(
      measure([panel(XY, 100, 100)], {
        position: { x: 5000, y: 500, z: 120 },
      }),
    ).toEqual(seen(null, [450, 550], null));
    expect(
      measure([panel(XY, 100, 100)], {
        position: { x: NaN, y: 500, z: 120 },
      }),
    ).toEqual(seen(null, [450, 550], null));
  });
});

describe("sliceWindows", () => {
  it("leaves out windows of size 0 and the 3D window", () => {
    const real = panel(XZ, 400, 300);
    const windows = sliceWindows({
      display: { panels: new Set([panel(XY, 0, 0), panel3d, real]) },
    });
    expect(windows.map((w) => w.element)).toEqual([real.element]);
  });
});

describe("depthAxis", () => {
  it("is the axis a window looks along, the closest one when turned", () => {
    expect(depthAxis(XY, XYZ)).toBe("z");
    expect(depthAxis(XZ, XYZ)).toBe("y");
    expect(depthAxis(YZ, XYZ)).toBe("x");
    expect(depthAxis(tilted(30), XYZ)).toBe("z");
    expect(depthAxis(XY, ["x", "y", null])).toBeNull();
  });
});

describe("windowPlane", () => {
  const h = Math.SQRT1_2;
  const cases: [string, quat, (Axis | null)[], number[], number[]][] = [
    ["XY", XY, XYZ, [1, 0, 0], [0, 1, 0]],
    ["XZ", XZ, XYZ, [1, 0, 0], [0, 0, 1]],
    ["YZ", YZ, XYZ, [0, 0, -1], [0, 1, 0]],
    ["XY turned by 45 degrees", turned(45), XYZ, [h, h, 0], [-h, h, 0]],
    ["XY tilted by 45 degrees", tilted(45), XYZ, [1, 0, 0], [0, h, h]],
    // The first window then shows z to the right and y down.
    ["XY of a z, y, x space", XY, ["z", "y", "x"], [0, 0, 1], [0, 1, 0]],
    ["XZ of a z, y, x space", XZ, ["z", "y", "x"], [0, 0, 1], [1, 0, 0]],
  ];
  it.each(cases)("%s", (_name, orientation, axes, right, down) => {
    const plane = windowPlane(orientation, axes)!;
    for (let i = 0; i < 3; ++i) {
      expect(plane.right[i]).toBeCloseTo(right[i], 6);
      expect(plane.down[i]).toBeCloseTo(down[i], 6);
    }
  });

  it("is null when a display axis is none of x, y and z", () => {
    expect(windowPlane(XY, ["x", "y", null])).toBeNull();
    // Also when it is the one the window looks along.
    expect(windowPlane(XZ, ["x", null, "z"])).toBeNull();
  });
});

describe("onWindowPlane", () => {
  const point = ([x, y, z]: ArrayLike<number> & Iterable<number>) => ({
    x,
    y,
    z,
  });
  // Pointer positions all over a window of 1920 x 1080 px, worked out as the
  // viewer does it: float32 matrices inverted twice (sliceview/frontend.ts,
  // completePickRequest in sliceview/panel.ts).
  function positionsIn(
    orientation: quat,
    at: Float32Array,
    voxelMicrons: number[],
    zoom: number,
  ) {
    const p = {
      invViewMatrix: mat4.fromQuat(mat4.create(), orientation),
      viewMatrix: mat4.create(),
      viewProjectionMat: mat4.create(),
      invViewProjectionMat: mat4.create(),
      projectionMat: mat4.create(),
    };
    const finest = Math.min(...voxelMicrons);
    for (let i = 0; i < 3; ++i) {
      const scale = (zoom * finest) / voxelMicrons[i];
      for (const column of [0, 4, 8]) p.invViewMatrix[column + i] *= scale;
      p.invViewMatrix[12 + i] = at[i];
    }
    mat4.ortho(p.projectionMat, -960, 960, 540, -540, -100, 100);
    updateProjectionParametersFromInverseViewAndProjection(
      p as unknown as ProjectionParameters,
    );
    const positions: StrokePoint[] = [];
    for (let x = -1; x <= 1; x += 0.125) {
      for (let y = -1; y <= 1; y += 0.125) {
        const position = vec3.fromValues(x, y, 0);
        vec3.transformMat4(position, position, p.invViewProjectionMat);
        positions.push(point(position));
      }
    }
    return positions;
  }

  describe.each([
    [1, 1, 1],
    [0.26, 0.26, 3],
  ])("voxels of %f x %f x %f um", (...voxel: number[]) => {
    const um = voxel as [number, number, number];
    it.each([500, 40_000, 130_000])(
      "keeps every position of its own window, and no other's, at %i",
      (c) => {
        const at = Float32Array.of(c, c * 0.8, c * 0.5 + 0.3);
        const windows = [XY, XZ, YZ, turned(30), tilted(10), tilted(45)];
        for (const own of windows) {
          const normal = planeNormal(windowPlane(own, XYZ)!);
          const kept = (p: StrokePoint) =>
            onWindowPlane(p, point(at), normal, um);
          for (const zoom of [0.05, 1, 20]) {
            const positions = positionsIn(own, at, um, zoom);
            expect(positions.filter(kept)).toHaveLength(positions.length);
          }
          // The two windows cut each other in a line, whose points are in both.
          const [other, axis, middle] = (
            own === XZ
              ? [XY, "y", at[1]]
              : [XZ, own === YZ ? "x" : "z", at[own === YZ ? 0 : 2]]
          ) as [quat, Axis, number];
          const theirs = positionsIn(other, at, um, 20).filter(
            (p) => Math.abs(p[axis] - middle) > 40,
          );
          expect(theirs.length).toBeGreaterThan(100);
          expect(theirs.filter(kept)).toEqual([]);
        }
      },
    );
  });

  it("takes a tenth of a voxel along the depth as the same place", () => {
    const at = { x: 500, y: 500, z: 120.5 };
    const normal = planeNormal(windowPlane(XY, XYZ)!);
    const um: [number, number, number] = [0.26, 0.26, 3];
    const kept = (z: number) =>
      onWindowPlane({ x: 900, y: 10, z }, at, normal, um);
    expect([120.41, 120.5, 120.59].map(kept)).toEqual([true, true, true]);
    expect([119.5, 120.39, 120.61, 121.5].map(kept)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(kept(NaN)).toBe(false);
  });
});

const box = (changes: object = {}) => ({
  x_start: 200,
  x_end: 800,
  y_start: 200,
  y_end: 800,
  z_start: 70,
  z_end: 172,
  ...changes,
});
const REGION = parseLockRegion(box())!;

describe("parseLockRegion", () => {
  it("holds the first and the last voxel of each axis", () => {
    expect(parseLockRegion(box())).toEqual({
      x: { first: 200, last: 799 },
      y: { first: 200, last: 799 },
      z: { first: 70, last: 171 },
    });
  });

  it("counts both edge slices of a region that starts between two", () => {
    expect(parseLockRegion(box({ z_start: 69.5, z_end: 169.5 }))!.z).toEqual({
      first: 69,
      last: 169,
    });
  });

  it("allows for a thousandth of a voxel of rounding in the edges", () => {
    expect(parseLockRegion(box({ z_end: 172.0000001 }))!.z.last).toBe(171);
    expect(parseLockRegion(box({ z_start: 69.9999999 }))!.z.first).toBe(70);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["text", "70-171"],
    ["a missing key", { ...box(), y_end: undefined }],
    ["a text value", box({ x_start: "200" })],
    ["NaN", box({ z_end: NaN })],
    ["infinity", box({ z_end: Infinity })],
    ["start equal to end", box({ x_start: 800 })],
    ["start above end", box({ y_start: 900 })],
    ["less than a slice", box({ z_start: 70, z_end: 70.0005 })],
  ])("ignores %s", (_name, value) => {
    expect(parseLockRegion(value)).toBeNull();
  });
});

describe("parseReadScale", () => {
  it("takes whole numbers from 1", () => {
    expect(parseReadScale(1)).toBe(1);
    expect(parseReadScale(4)).toBe(4);
    for (const bad of [undefined, null, 0, -2, 1.5, NaN, Infinity, "2"]) {
      expect(parseReadScale(bad)).toBeNull();
    }
  });
});

describe("outsideLock", () => {
  const at = (x: number, y: number, z: number): StrokePoint => ({ x, y, z });
  const point = (x: number, y: number, z: number): Prompt => ({
    mode: "point",
    point: at(x, y, z),
    polarity: "positive",
  });
  const line = (
    mode: "scribble" | "lasso",
    ...points: StrokePoint[]
  ): Prompt => ({ mode, points, polarity: "positive" });
  const bbox = (startPoint: StrokePoint, endPoint: StrokePoint): Prompt => ({
    mode: "bbox",
    startPoint,
    endPoint,
    polarity: "positive",
  });

  it.each([
    [70, true],
    [171, true],
    [171.5, true],
    [69.9995, true],
    [69.9, false],
    [172, false],
    [171.9995, false],
  ])("a point at slice position %f: inside is %s", (z, inside) => {
    expect(outsideLock(point(500, 500, z), REGION) === null).toBe(inside);
  });

  it("keeps a point on the cut edge slice of a region from 69.5", () => {
    const region = parseLockRegion(box({ z_start: 69.5, z_end: 169.5 }))!;
    expect(outsideLock(point(500, 500, 69.1), region)).toBeNull();
    expect(outsideLock(point(500, 500, 68.9), region)).not.toBeNull();
  });

  it("names the slice, and the first and the last locked one", () => {
    expect(outsideLock(point(500, 500, 26), REGION)).toEqual({
      mode: "point",
      axis: "z",
      at: 26,
      first: 70,
      last: 171,
    });
  });

  it("names the axis that is farthest out; on a tie z, then y, then x", () => {
    const axis = (prompt: Prompt) => outsideLock(prompt, REGION)?.axis;
    expect(axis(point(170, 500, 26))).toBe("z"); // 30 in X, 44 in Z
    expect(axis(point(156, 500, 26))).toBe("z"); // 44 in both
    expect(axis(point(150, 500, 26))).toBe("x"); // 50 in X, 44 in Z
    expect(axis(point(156, 156, 100))).toBe("y"); // 44 in X and Y
    expect(outsideLock(point(849, 500, 100), REGION)).toMatchObject({
      axis: "x",
      at: 849,
      first: 200,
      last: 799,
    });
  });

  it("measures a shape from its nearest voxel", () => {
    expect(
      outsideLock(bbox(at(300, 300, 30), at(400, 400, 20)), REGION),
    ).toEqual({ mode: "bbox", axis: "z", at: 30, first: 70, last: 171 });
    expect(
      outsideLock(line("lasso", at(300, 300, 200), at(400, 400, 190)), REGION),
    ).toMatchObject({ mode: "lasso", axis: "z", at: 190 });
  });

  it("keeps a shape that is partly inside", () => {
    // From 20 outside to 20 outside, through the region.
    expect(
      outsideLock(
        line(
          "scribble",
          at(180, 500, 100),
          at(500, 500, 100),
          at(820, 500, 100),
        ),
        REGION,
      ),
    ).toBeNull();
    expect(
      outsideLock(bbox(at(100, 100, 100), at(250, 250, 100)), REGION),
    ).toBeNull();
  });

  it("does not judge a shape without a place", () => {
    expect(outsideLock(point(NaN, 500, 26), REGION)).toBeNull();
    expect(outsideLock(line("scribble"), REGION)).toBeNull();
    expect(
      outsideLock(bbox(at(NaN, NaN, NaN), at(1, 1, 1)), REGION),
    ).toBeNull();
  });
});

describe("voxelAt", () => {
  it("is the voxel the server counts, a thousandth below an edge included", () => {
    expect([70, 70.9, 69.9995, 69.99, 0, -0.0005].map(voxelAt)).toEqual([
      70, 70, 70, 69, 0, 0,
    ]);
  });
});
