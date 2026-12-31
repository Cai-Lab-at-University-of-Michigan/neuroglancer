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
 * In which plane a brush or eraser stroke lies, where it may start, and which
 * pointer positions it takes. The windows are fakes that keep the one habit of
 * the real ones that matters here (rendered_data_panel.ts): a window works out
 * the pointer's position some time after the pointer moved, so until then the
 * viewer still holds the position from before.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { MouseSelectionState } from "#src/layer/index.js";
import { quat, vec3 } from "#src/util/geom.js";
import { NullarySignal } from "#src/util/signal.js";

vi.mock("#src/custom/minimap.js", () => ({
  initMinimap: () => {},
  getMinimap: () => null,
}));
vi.mock("#src/custom/viewport_handler.js", () => ({
  initViewportHandler: () => {},
}));

const XY = quat.create();
const XZ = quat.rotateX(quat.create(), quat.create(), Math.PI / 2);
const YZ = quat.rotateY(quat.create(), quat.create(), Math.PI / 2);
const turned = quat.rotateZ(quat.create(), quat.create(), Math.PI / 6);
const tilted = quat.rotateX(quat.create(), quat.create(), Math.PI / 4);

const SIZE = 400;
const container = document.createElement("div");
const position = {
  value: Float32Array.of(500, 500, 120.5),
  changed: new NullarySignal(),
};
const zoomFactor = { value: 1, changed: new NullarySignal() };
const updateFinished = new NullarySignal();
let mouseState: MouseSelectionState;
const viewer: any = {
  display: {
    container,
    panels: new Set(),
    updateFinished,
    changed: updateFinished,
    scheduleRedraw: () => {},
  },
  coordinateSpace: { value: {} },
  navigationState: {
    position,
    zoomFactor,
    displayDimensionRenderInfo: { value: {} },
  },
  layerManager: { managedLayers: [], layersChanged: new NullarySignal() },
};

// Voxels of the given size in um, the axes stored and shown in this order.
function setSpace(names: string[], um: number[]) {
  const scales = um.map((v) => v * 1e-6);
  const units = names.map(() => "m");
  viewer.coordinateSpace.value = {
    names,
    scales,
    units,
    bounds: { lowerBounds: [0, 0, 0], upperBounds: [1000, 1000, 1000] },
  };
  viewer.navigationState.displayDimensionRenderInfo.value = {
    displayDimensionIndices: [0, 1, 2],
    displayDimensionScales: scales,
    displayDimensionUnits: units,
    canonicalVoxelFactors: um.map((v) => v / Math.min(...um)),
  };
}

class FakeWindow {
  element = document.createElement("div");
  sliceView: object | undefined = {};
  navigationState: any;
  /** Mousedowns the window itself got to see: it would pan or turn. */
  presses = 0;
  private pointer: [number, number] | null = null;
  private force = () => this.pick();

  constructor(orientation: quat) {
    this.navigationState = { position, pose: { orientation: { orientation } } };
    const { element } = this;
    element.className = "neuroglancer-rendered-data-panel";
    Object.defineProperty(element, "offsetWidth", { value: SIZE });
    Object.defineProperty(element, "offsetHeight", { value: SIZE });
    element.addEventListener("mousemove", (e) => {
      mouseState.setForcer(this.force);
      this.pointer = [e.clientX, e.clientY];
    });
    element.addEventListener("mouseleave", () => {
      this.pointer = null;
      mouseState.setForcer(undefined);
    });
    element.addEventListener("mousedown", () => ++this.presses);
  }

  /** Where in the data the window shows this pixel, counted from its middle. */
  place(x: number, y: number): Float32Array | null {
    const { orientation } = this.navigationState.pose.orientation;
    const offset = vec3.transformQuat(vec3.create(), [x, y, 0], orientation);
    const { canonicalVoxelFactors } =
      viewer.navigationState.displayDimensionRenderInfo.value;
    return position.value.map(
      (v, i) => v + (offset[i] * zoomFactor.value) / canonicalVoxelFactors[i],
    );
  }

  /** The picking request is done: the viewer learns where the pointer is. */
  pick() {
    if (this.pointer === null) return;
    const place = this.place(...this.pointer);
    if (place !== null) mouseState.unsnappedPosition = place;
    mouseState.setActive(place !== null);
  }
}

class Fake3DWindow extends FakeWindow {
  sliceView = undefined;
  sliceViews = new Map();
  /** What is drawn under the pointer; over nothing, null. */
  constructor(public surface: Float32Array | null) {
    super(XY);
  }
  place() {
    return this.surface;
  }
}

// The outline: the points it goes through since it was begun.
let outline: [number, number][] = [];
const ctx: any = new Proxy(
  {
    beginPath: () => (outline = []),
    moveTo: (x: number, y: number) => outline.push([x, y]),
    lineTo: (x: number, y: number) => outline.push([x, y]),
    getImageData: () => ({ width: SIZE, height: SIZE }),
  } as Record<string, unknown>,
  { get: (target, key) => target[key as string] ?? (() => {}) },
);
const drawingTool: any = {
  canvas: { width: SIZE, height: SIZE },
  ctx,
  viewer,
  activeMode: { value: null },
  promptMode: { value: null },
  promptPolarity: { value: "positive" },
  brushPhysicalSize: { value: 8 },
  brushPixelSize: { value: 20 },
  strokeColor: { value: "#ff0000" },
  isEraser: { value: false },
  isDrawing: false,
  snapshot: null,
  applyMode: () => {},
  updateSize: () => {},
};

let frame: (() => void) | null = null;
let sent: any[] = [];
const sentOfType = (type: string) => sent.filter((m) => m.type === type);

beforeAll(async () => {
  // Loading the handler reads WebGL constants, which node does not have.
  (globalThis as any).WebGL2RenderingContext ??= new Proxy(
    {},
    { get: (_target, key) => (typeof key === "string" ? 0 : undefined) },
  );
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
  };
  window.requestAnimationFrame = (callback) => {
    frame = () => callback(0);
    return 1;
  };
  window.cancelAnimationFrame = () => (frame = null);
  document.body.appendChild(container);
  // The page is this same window here, so its messages must not come back.
  vi.spyOn(window, "postMessage").mockImplementation(((message: unknown) =>
    sent.push(structuredClone(message))) as any);
  setSpace(["x", "y", "z"], [1, 1, 1]);
  const { setupDrawingToolMessageHandler } = await import(
    "#src/custom/drawing_tool_handler.js"
  );
  const { MouseSelectionState } = await import("#src/layer/index.js");
  mouseState = viewer.mouseState = new MouseSelectionState();
  setupDrawingToolMessageHandler(drawingTool);
});

let under: FakeWindow | null = null;

function show(...windows: FakeWindow[]) {
  container.replaceChildren(...windows.map((w) => w.element));
  viewer.display.panels = new Set(windows);
}

const event = (type: string, x = 0, y = 0) =>
  new MouseEvent(type, {
    bubbles: type !== "mouseleave",
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
  });

/** The pointer moves; the window has not worked out its position yet. */
function move(to: FakeWindow, x: number, y: number) {
  if (under !== to) under?.element.dispatchEvent(event("mouseleave"));
  under = to;
  to.element.dispatchEvent(event("mousemove", x, y));
  frame?.();
  frame = null;
}

/** Two moves at the same place, the first one's position known by the second. */
function rest(on: FakeWindow, x: number, y: number) {
  move(on, x, y);
  on.pick();
  move(on, x, y);
}

function press(on: FakeWindow) {
  sent = [];
  outline = [];
  const e = event("mousedown");
  on.element.dispatchEvent(e);
  return e;
}

function release(): any {
  window.dispatchEvent(event("mouseup"));
  const strokes = sentOfType("drawing_stroke_complete");
  expect(strokes.length).toBeLessThanOrEqual(1);
  return strokes[0]?.stroke;
}

const arm = (mode: string | null) =>
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "drawing_mode_change", mode },
    }),
  );

beforeEach(() => {
  under?.element.dispatchEvent(event("mouseleave"));
  under = null;
  release();
  setSpace(["x", "y", "z"], [1, 1, 1]);
  zoomFactor.value = 1;
  position.value = Float32Array.of(500, 500, 120.5);
  mouseState.unsnappedPosition = new Float32Array(0);
  drawingTool.isEraser.value = false;
  drawingTool.isDrawing = false;
  arm("brush");
  sent = [];
});

const at = (x: number, y: number, z: number) => ({ x, y, z });
const spots = (stroke: any) =>
  stroke.points.map(({ x, y, z }: any) =>
    [x, y, z].map((v) => Math.round(v * 100) / 100),
  );

describe("the plane of a stroke", () => {
  const orientations = { XY, XZ, YZ, turned, tilted };
  const spaces: [string[], number[]][] = [
    [
      ["x", "y", "z"],
      [1, 1, 1],
    ],
    [
      ["x", "y", "z"],
      [0.26, 0.26, 3],
    ],
    [
      ["z", "y", "x"],
      [3, 0.26, 0.26],
    ],
  ];
  const cases = Object.entries(orientations).flatMap(([name, orientation]) =>
    spaces.map(([names, um]) => ({ name, orientation, names, um })),
  );

  it.each(cases)(
    "is that of the $name window, axes $names of $um um",
    ({ orientation, names, um }) => {
      setSpace(names, um);
      const drawn = new FakeWindow(orientation);
      show(new FakeWindow(XY), new FakeWindow(XZ), drawn);
      rest(drawn, 0, 0);
      press(drawn);
      rest(drawn, 60, 0);
      rest(drawn, 60, 90);
      const { points, plane } = release();
      // Nothing of its own window is dropped...
      expect(points).toHaveLength(3);
      // ... and in micrometres, 60 px to the right is 60 px along `right`, and
      // 90 px down is 90 px along `down`.
      const perPixel = Math.min(...um);
      ["x", "y", "z"].forEach((axis, i) => {
        const size = um[names.indexOf(axis)];
        const [a, b, c] = points.map((p: any) => p[axis] * size);
        expect(b - a).toBeCloseTo(60 * perPixel * plane.right[i], 2);
        expect(c - b).toBeCloseTo(90 * perPixel * plane.down[i], 2);
      });
      expect(Math.hypot(...plane.right)).toBeCloseTo(1, 5);
      expect(Math.hypot(...plane.down)).toBeCloseTo(1, 5);
    },
  );

  it("is sent with the eraser too, both ways the page arms it", () => {
    const xz = new FakeWindow(XZ);
    show(new FakeWindow(XY), xz);
    const erase = () => {
      rest(xz, 0, 0);
      press(xz);
      return release();
    };
    drawingTool.isEraser.value = true;
    const first = erase();
    drawingTool.isEraser.value = false;
    arm("eraser");
    for (const stroke of [first, erase()]) {
      expect(stroke.isEraser).toBe(true);
      expect(stroke.plane.down[2]).toBeCloseTo(1, 6);
      expect(stroke.points).toEqual([at(500, 500, 120.5)]);
    }
  });
});

describe("a press that starts no stroke", () => {
  const nothingDrawn = (on: FakeWindow, e: MouseEvent) => {
    rest(on, 30, 0);
    expect(release()).toBeUndefined();
    expect(outline).toEqual([]);
    expect(drawingTool.isDrawing).toBe(false);
    // Taken all the same, or the window would pan or turn.
    expect(e.defaultPrevented).toBe(true);
    expect(on.presses).toBe(0);
  };

  describe.each(["brush", "eraser"])("with the %s", (mode) => {
    it.each([
      ["what is drawn there", Float32Array.of(480, 510, 300)],
      ["nothing", null],
    ])("in the 3D window over %s", (_name, surface) => {
      arm(mode);
      const xy = new FakeWindow(XY);
      const window3d = new Fake3DWindow(surface);
      show(xy, window3d);
      // Over nothing, the position in the XY window is the one that stays.
      rest(xy, 0, 0);
      rest(window3d, 0, 0);
      const e = press(window3d);
      expect(sent).toEqual([
        { type: "stroke_not_started", why: "not_a_slice" },
      ]);
      nothingDrawn(window3d, e);
    });

    it("in the 3D window before the pointer was over any data", () => {
      arm(mode);
      const window3d = new Fake3DWindow(null);
      show(window3d);
      const e = press(window3d);
      expect(sent).toEqual([
        { type: "stroke_not_started", why: "not_a_slice" },
      ]);
      nothingDrawn(window3d, e);
    });

    it("in a window that shows another axis than x, y and z", () => {
      arm(mode);
      setSpace(["x", "y", "t"], [1, 1, 1]);
      const xy = new FakeWindow(XY);
      show(xy);
      rest(xy, 0, 0);
      const e = press(xy);
      expect(sent).toEqual([{ type: "stroke_not_started", why: "other_axes" }]);
      nothingDrawn(xy, e);
    });
  });

  it("because the window cannot say where the pointer is", () => {
    const [xy, xz] = [new FakeWindow(XY), new FakeWindow(XZ)];
    show(xy, xz);
    rest(xy, 0, 0);
    xz.pick = () => {}; // Not drawn yet, for example.
    move(xz, 0, 70);
    const e = press(xz);
    expect(sent).toEqual([]);
    nothingDrawn(xz, e);
  });

  it("outside the image is left to the viewer, as before", () => {
    const xy = new FakeWindow(XY);
    show(xy);
    zoomFactor.value = 10;
    rest(xy, 100, 0);
    const e = press(xy);
    expect(sent).toEqual([]);
    expect(release()).toBeUndefined();
    expect(e.defaultPrevented).toBe(false);
    expect(xy.presses).toBe(1);
  });
});

describe("the positions of a stroke", () => {
  it("start where the pointer is, also right after it came in", () => {
    const [xy, xz] = [new FakeWindow(XY), new FakeWindow(XZ)];
    show(xy, xz);
    rest(xz, 20, 70);
    move(xy, 40, 0);
    expect([...mouseState.unsnappedPosition]).toEqual([520, 500, 190.5]);
    press(xy);
    expect(spots(release())).toEqual([[540, 500, 120.5]]);
  });

  it("leave out another window and the position it left behind", () => {
    const [xy, xz] = [new FakeWindow(XY), new FakeWindow(XZ)];
    show(xy, xz);
    rest(xy, 0, 0);
    press(xy);
    rest(xy, 50, 0);
    rest(xz, -30, 40);
    rest(xz, -30, 70);
    // Back, with two moves before the XY window knows where the pointer is.
    move(xy, 80, 10);
    expect([...mouseState.unsnappedPosition]).toEqual([470, 500, 190.5]);
    move(xy, 85, 10);
    expect([...mouseState.unsnappedPosition]).toEqual([470, 500, 190.5]);
    rest(xy, 90, 10);
    expect(spots(release())).toEqual([
      [500, 500, 120.5],
      [550, 500, 120.5],
      [590, 510, 120.5],
    ]);
    // The outline shows the same: straight from where it left to where it
    // came back.
    expect(outline.slice(1)).toEqual([
      [50, 0],
      [90, 10],
    ]);
  });

  it("leave out a visit to the 3D window", () => {
    const xy = new FakeWindow(XY);
    const window3d = new Fake3DWindow(Float32Array.of(480, 510, 300));
    show(xy, window3d);
    rest(xy, 0, 0);
    press(xy);
    rest(window3d, 0, 0);
    move(xy, 30, 0);
    rest(xy, 40, 0);
    expect(spots(release())).toEqual([
      [500, 500, 120.5],
      [540, 500, 120.5],
    ]);
  });

  it("follow the slice when the wheel turns, without the old one", () => {
    const xz = new FakeWindow(XZ);
    show(xz);
    rest(xz, 0, 0);
    press(xz);
    rest(xz, 10, 0);
    move(xz, 15, 0);
    xz.pick();
    position.value = Float32Array.of(500, 503, 120.5);
    // The slice is another one, the position still one of the slice before.
    move(xz, 20, 0);
    expect([...mouseState.unsnappedPosition]).toEqual([515, 500, 120.5]);
    rest(xz, 30, 0);
    expect(spots(release())).toEqual([
      [500, 500, 120.5],
      [510, 500, 120.5],
      [530, 503, 120.5],
    ]);
  });

  it("are measured from the pressed window, not from the viewer's own", () => {
    // A window whose position is not linked to the others.
    const xy = new FakeWindow(XY);
    const own = Float32Array.of(500, 500, 40.5);
    xy.navigationState.position = { value: own };
    xy.place = (x, y) => Float32Array.of(own[0] + x, own[1] + y, own[2]);
    show(xy);
    rest(xy, 0, 0);
    press(xy);
    rest(xy, 25, 0);
    expect(spots(release())).toEqual([
      [500, 500, 40.5],
      [525, 500, 40.5],
    ]);
  });
});

describe("prompts", () => {
  const prompt = (mode: string) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "prompt_mode_change", mode, polarity: "positive" },
      }),
    );

  it("are placed as before, in the 3D window and across windows", () => {
    const [xy, xz] = [new FakeWindow(XY), new FakeWindow(XZ)];
    const window3d = new Fake3DWindow(Float32Array.of(480, 510, 300));
    show(xy, xz, window3d);
    prompt("point");
    rest(window3d, 0, 0);
    press(window3d);
    window.dispatchEvent(event("mouseup"));
    expect(sentOfType("prompt_complete")[0].prompts.at(-1).point).toEqual(
      at(480, 510, 300),
    );
    prompt("scribble");
    rest(xy, 0, 0);
    press(xy);
    rest(xz, 0, 70);
    window.dispatchEvent(event("mouseup"));
    expect(sentOfType("prompt_complete")[0].prompts.at(-1).points).toEqual([
      at(500, 500, 120.5),
      at(500, 500, 190.5),
    ]);
    expect(sentOfType("stroke_not_started")).toEqual([]);
    window.dispatchEvent(
      new MessageEvent("message", { data: { type: "prompt_clear" } }),
    );
  });
});
