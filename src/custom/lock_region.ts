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
 * What the slice windows show: the plane of each, and axis by axis the region a
 * lock covers, with which voxels are inside it once it is locked.
 *
 * Its own module because drawing_tool_handler.ts reaches WebGL on import.
 */

import type { Prompt, StrokePoint } from "#src/custom/prompt_annotations.js";
import type { SlicePanelFrame } from "#src/custom/reset_view.js";
import type { quat } from "#src/util/geom.js";
import { mat3 } from "#src/util/geom.js";

export type Axis = "x" | "y" | "z";
export const AXES: readonly Axis[] = ["x", "y", "z"];

export interface SliceWindow extends SlicePanelFrame {
  element: HTMLElement;
  /** The position the window is centered on; `value` follows the wheel. */
  position: { readonly value: Float32Array };
}

/**
 * The slice windows on screen, in the viewer's order, without those of size 0.
 *
 * The size is the offset size, borders included: the lock has always been
 * measured with it, and the client size would change every region by 4 px.
 */
export function sliceWindows(viewer: any): SliceWindow[] {
  const windows: SliceWindow[] = [];
  for (const panel of viewer?.display?.panels ?? []) {
    // The 3D panel has `sliceViews`, not `sliceView`.
    if (!panel?.sliceView || !panel.element) continue;
    const { offsetWidth: width, offsetHeight: height } = panel.element;
    if (!(width > 0 && height > 0)) continue;
    const { pose, position } = panel.navigationState;
    windows.push({
      element: panel.element,
      orientation: pose.orientation.orientation,
      position,
      width,
      height,
    });
  }
  return windows;
}

/** Which of x, y and z each of the three display axes is, null for neither. */
export function displayAxes(viewer: any): (Axis | null)[] {
  const names = viewer?.coordinateSpace?.value?.names ?? [];
  const indices =
    viewer?.navigationState?.displayDimensionRenderInfo?.value
      ?.displayDimensionIndices ?? [];
  return [0, 1, 2].map(
    (i) => AXES.find((a) => a === names[indices[i]]) ?? null,
  );
}

/**
 * The display axis closest to one of a window's own axes (0 is its screen x,
 * 1 its screen y, 2 the direction it looks along), and how much of it points
 * that way: 1 when the window is not turned.
 */
function closestDisplayAxis(orientation: quat, windowAxis: 0 | 1 | 2) {
  const column = mat3
    .fromQuat(mat3.create(), orientation)
    .subarray(3 * windowAxis, 3 * windowAxis + 3);
  let index = 0;
  for (let i = 1; i < 3; ++i) {
    if (Math.abs(column[i]) > Math.abs(column[index])) index = i;
  }
  return { index, alignment: Math.abs(column[index]) };
}

/** The axis a window looks along; the closest one when the window is turned. */
export function depthAxis(
  orientation: quat,
  axes: readonly (Axis | null)[],
): Axis | null {
  return axes[closestDisplayAxis(orientation, 2).index];
}

/** The x, the y and the z part, in this order. */
export type Vector = [number, number, number];

/**
 * One value per display axis, put in the order x, y, z; null when one of the
 * three is not a display axis.
 */
export function inXyzOrder(
  values: ArrayLike<number>,
  axes: readonly (Axis | null)[],
): Vector | null {
  const indices = AXES.map((axis) => axes.indexOf(axis));
  return indices.includes(-1)
    ? null
    : (indices.map((i) => values[i]) as Vector);
}

/** The slice a window shows: unit vectors, in micrometres and not in voxels. */
export interface WindowPlane {
  /** Where the window's screen x points. */
  right: Vector;
  /** Where its screen y points. */
  down: Vector;
}

/** Null when the window shows another axis than x, y and z. */
export function windowPlane(
  orientation: quat,
  axes: readonly (Axis | null)[],
): WindowPlane | null {
  const columns = mat3.fromQuat(mat3.create(), orientation);
  const right = inXyzOrder(columns.subarray(0, 3), axes);
  const down = inXyzOrder(columns.subarray(3, 6), axes);
  return right && down && { right, down };
}

/** The direction a window with this plane looks along. */
export function planeNormal({ right: a, down: b }: WindowPlane): Vector {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/**
 * How far off its window's plane a position may be, in voxels along the depth.
 * Positions are float32, so in a turned window they are never quite on it.
 */
const PLANE_TOLERANCE = 0.1;

/**
 * Whether a position is on the slice that a window centered on
 * `windowPosition` and looking along `normal` shows. `voxelSize` is in
 * micrometres, as `normal` is.
 */
export function onWindowPlane(
  point: StrokePoint,
  windowPosition: StrokePoint,
  normal: Vector,
  voxelSize: Vector,
): boolean {
  let distance = 0;
  let reach = 0;
  for (const [i, axis] of AXES.entries()) {
    const perVoxel = normal[i] * voxelSize[i];
    distance += (point[axis] - windowPosition[axis]) * perVoxel;
    reach = Math.max(reach, Math.abs(perVoxel));
  }
  return Math.abs(distance) <= PLANE_TOLERANCE * reach;
}

/** Below this a window's screen axis does not count as along an image axis. */
const MIN_ALIGNMENT = 0.9999;

/** Whole voxels `[from, to)` per axis; null where no window shows the axis. */
export type SeenAxes = Record<Axis, [number, number] | null>;

export interface MeasuredView {
  seen: SeenAxes;
  /** A window is turned to an oblique angle: there are no ranges to give. */
  rotated: boolean;
}

export const NOTHING_SEEN: MeasuredView = {
  seen: { x: null, y: null, z: null },
  rotated: false,
};

/**
 * What the slice windows show of the image, each axis from the windows that
 * show it and from the wider one where two do.
 */
export function measureSeen(view: {
  windows: readonly SliceWindow[];
  axes: readonly (Axis | null)[];
  position: Record<Axis, number>;
  micronsPerPixel: number;
  voxelMicrons: Record<Axis, number>;
  upper: Record<Axis, number>;
}): MeasuredView {
  const seen: SeenAxes = { ...NOTHING_SEEN.seen };
  for (const { orientation, width, height } of view.windows) {
    for (const [side, pixels] of [width, height].entries()) {
      const { index, alignment } = closestDisplayAxis(
        orientation,
        side as 0 | 1,
      );
      if (alignment < MIN_ALIGNMENT) {
        return { seen: { ...NOTHING_SEEN.seen }, rotated: true };
      }
      const axis = view.axes[index];
      if (axis === null) continue;
      // The same steps in the same order as `bbox` in view_state, so that an
      // XY window gives the same numbers in both.
      const half = Math.ceil(
        (pixels * view.micronsPerPixel) / view.voxelMicrons[axis] / 2,
      );
      const from = Math.max(0, Math.floor(view.position[axis] - half));
      const to = Math.min(
        Math.floor(view.upper[axis]),
        Math.ceil(view.position[axis] + half),
      );
      if (!(to > from)) continue;
      const other = seen[axis];
      seen[axis] = other
        ? [Math.min(from, other[0]), Math.max(to, other[1])]
        : [from, to];
    }
  }
  return { seen, rotated: false };
}

/** The server's own tolerance when it turns a position into a voxel. */
const VOXEL_TOLERANCE = 1e-3;

/** The voxel a position is in, as the server counts it. */
export function voxelAt(position: number): number {
  return Math.floor(position + VOXEL_TOLERANCE);
}

/** The first and the last locked voxel of each axis, both locked. */
export type LockRegion = Record<Axis, { first: number; last: number }>;

/**
 * The locked region a `view_locked` message carries, or null when it has none
 * that can be used. An edge between two voxels counts the cut voxel as locked:
 * the viewer may let a prompt through that the server then refuses, but it
 * never drops one the server would take.
 */
export function parseLockRegion(value: unknown): LockRegion | null {
  if (typeof value !== "object" || value === null) return null;
  const box = value as Record<string, unknown>;
  const range = (axis: Axis) => {
    const start = box[`${axis}_start`];
    const end = box[`${axis}_end`];
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    const first = voxelAt(start as number);
    const last = Math.ceil((end as number) - VOXEL_TOLERANCE) - 1;
    return first <= last ? { first, last } : null;
  };
  const [x, y, z] = AXES.map(range);
  return x && y && z ? { x, y, z } : null;
}

/** A `readScale` that is a whole number from 1, else null. */
export function parseReadScale(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 1
    ? (value as number)
    : null;
}

function promptPoints(prompt: Prompt): StrokePoint[] {
  switch (prompt.mode) {
    case "point":
      return [prompt.point];
    case "bbox":
      return [prompt.startPoint, prompt.endPoint];
    default:
      return prompt.points;
  }
}

/** Where a prompt lies that does not touch the locked region. */
export interface OutsideLock {
  mode: Prompt["mode"];
  axis: Axis;
  /** The prompt's voxel nearest to the region on that axis. */
  at: number;
  first: number;
  last: number;
}

/**
 * Null when a prompt touches the region, or has no finite place to judge.
 * Otherwise the axis on which it is farthest away; on a tie z, then y, then x.
 * The server names the axis by the same rule.
 */
export function outsideLock(
  prompt: Prompt,
  region: LockRegion,
): OutsideLock | null {
  const points = promptPoints(prompt);
  let farthest: OutsideLock | null = null;
  let farthestDistance = 0;
  for (const axis of ["z", "y", "x"] as const) {
    const positions = points.map((p) => p[axis]);
    const lowest = voxelAt(
      positions.reduce((a, b) => Math.min(a, b), Infinity),
    );
    const highest = voxelAt(
      positions.reduce((a, b) => Math.max(a, b), -Infinity),
    );
    if (!Number.isFinite(lowest) || !Number.isFinite(highest)) return null;
    const { first, last } = region[axis];
    const distance = Math.max(first - highest, lowest - last, 0);
    if (distance <= farthestDistance) continue;
    farthestDistance = distance;
    const at = highest < first ? highest : lowest;
    farthest = { mode: prompt.mode, axis, at, first, last };
  }
  return farthest;
}
