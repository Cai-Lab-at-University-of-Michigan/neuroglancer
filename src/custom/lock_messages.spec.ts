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
 * The locked region as the message handler deals with it: what it answers to
 * get_view_state, what it shows while the view is locked, and which prompts it
 * drops. A fake viewer stands in for everything that draws.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { quat } from "#src/util/geom.js";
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
const turned = (degrees: number) =>
  quat.rotateZ(quat.create(), quat.create(), (degrees * Math.PI) / 180);

const container = document.createElement("div");

// A slice window with a 2 px border on each side: its client size is 4 px
// smaller than its offset size.
function slice(orientation: quat, width: number, height: number) {
  const element = document.createElement("div");
  element.className = "neuroglancer-rendered-data-panel";
  const sizes = {
    offsetWidth: width,
    offsetHeight: height,
    clientWidth: Math.max(0, width - 4),
    clientHeight: Math.max(0, height - 4),
  };
  for (const [key, value] of Object.entries(sizes)) {
    Object.defineProperty(element, key, { value });
  }
  element.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width, height }) as DOMRect;
  return {
    element,
    sliceView: {},
    navigationState: { position, pose: { orientation: { orientation } } },
  };
}
function window3d() {
  return { element: document.createElement("div"), sliceViews: new Map() };
}

// What is on the overlay canvas: every frame and text drawn since it was last
// cleared.
let onCanvas: string[] = [];
const ctx: any = new Proxy(
  {
    clearRect: () => (onCanvas = []),
    strokeRect: () => onCanvas.push("frame"),
    fillText: (text: string) => onCanvas.push(text),
    measureText: () => ({ width: 80 }),
    getImageData: (_x: number, _y: number, width: number, height: number) => ({
      width,
      height,
    }),
  } as Record<string, unknown>,
  { get: (target, key) => target[key as string] ?? (() => {}) },
);

// The dots on the prompt layers.
let dots = 0;
const promptLayer = (name: string) => {
  let own = 0;
  return {
    name,
    layer: {
      localAnnotations: {
        add: () => {
          ++own;
          ++dots;
        },
        clear: () => {
          dots -= own;
          own = 0;
        },
      },
    },
  };
};

const bounds = {
  lowerBounds: [0, 0, 0],
  upperBounds: [1000, 1000, 242],
};
const zoomFactor = { value: 1, changed: new NullarySignal() };
const position = {
  value: Float32Array.of(500, 500, 120),
  changed: new NullarySignal(),
};
const updateFinished = new NullarySignal();
const viewer: any = {
  display: {
    container,
    panels: new Set(),
    updateFinished,
    changed: updateFinished,
    scheduleRedraw: () => {},
  },
  coordinateSpace: {
    value: {
      names: ["x", "y", "z"],
      scales: [1e-6, 1e-6, 1e-6],
      units: ["m", "m", "m"],
      bounds,
    },
  },
  navigationState: {
    position,
    zoomFactor,
    displayDimensionRenderInfo: {
      value: {
        displayDimensionIndices: [0, 1, 2],
        displayDimensionScales: [1e-6, 1e-6, 1e-6],
        displayDimensionUnits: ["m", "m", "m"],
        canonicalVoxelFactors: [1, 1, 1],
      },
    },
  },
  mouseState: { unsnappedPosition: null, updateUnconditionally: () => true },
  layerManager: {
    managedLayers: ["pos", "neg", "pos_line", "neg_line"].map((kind) =>
      promptLayer(`__seeds_${kind}`),
    ),
    layersChanged: new NullarySignal(),
  },
};
const drawingTool: any = {
  canvas: { width: 800, height: 600 },
  ctx,
  viewer,
  activeMode: { value: null },
  promptMode: { value: null },
  promptPolarity: { value: "positive" },
  brushPhysicalSize: { value: 8 },
  brushPixelSize: { value: 20 },
  strokeColor: { value: "#ff0000" },
  isEraser: { value: false },
  snapshot: null,
  applyMode: () => {},
  updateSize: () => {},
};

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
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  document.body.appendChild(container);
  // The page is this same window here, so its messages must not come back.
  vi.spyOn(window, "postMessage").mockImplementation(((message: unknown) =>
    sent.push(structuredClone(message))) as any);
  const { setupDrawingToolMessageHandler } = await import(
    "#src/custom/drawing_tool_handler.js"
  );
  setupDrawingToolMessageHandler(drawingTool);
});

function send(data: Record<string, unknown>) {
  window.dispatchEvent(new MessageEvent("message", { data }));
}
function show(...panels: { element: HTMLElement }[]) {
  container.replaceChildren(...panels.map((p) => p.element));
  viewer.display.panels = new Set(panels);
}
function moveTo(x: number, y: number, z: number) {
  position.value = Float32Array.of(x, y, z);
  updateFinished.dispatch();
}

beforeEach(() => {
  show(slice(XY, 800, 600));
  bounds.upperBounds = [1000, 1000, 242];
  moveTo(500, 500, 120);
  send({ type: "drawing_mode_change", mode: null });
  send({ type: "view_unlocked" });
  send({ type: "prompt_clear" });
  sent = [];
  onCanvas = [];
});

const LOCKED = {
  x_start: 100,
  x_end: 900,
  y_start: 200,
  y_end: 800,
  z_start: 0,
  z_end: 242,
};
const REGION = { ...LOCKED, z_start: 70, z_end: 172 };
const lock = (more: object = { region: REGION, readScale: 2 }) =>
  send({ type: "view_locked", bbox: LOCKED, ...more });

const badge = () =>
  container.querySelector<HTMLElement>(".neuroglancer-lock-badge");

describe("get_view_state", () => {
  const ask = () => {
    sent = [];
    send({ type: "get_view_state" });
    expect(sent).toHaveLength(1);
    return sent[0];
  };
  const bbox = (x: number[], y: number[]) => ({
    x_start: x[0],
    x_end: x[1],
    y_start: y[0],
    y_end: y[1],
    z_start: 0,
    z_end: 242,
  });
  const wide = bbox([100, 900], [200, 800]);
  const small = bbox([300, 700], [350, 650]);
  const flat = bbox([300, 700], [450, 550]);

  // `box` is what the viewer answered before it measured each axis: today's
  // panel reads it, so it must not move, wrong as it is for XZ and YZ.
  const cases: [string, () => any[], object, object][] = [
    [
      "XY",
      () => [slice(XY, 800, 600)],
      wide,
      { x: [100, 900], y: [200, 800], z: null },
    ],
    [
      "XZ",
      () => [slice(XZ, 800, 600)],
      wide,
      { x: [100, 900], y: null, z: [0, 242] },
    ],
    [
      "YZ",
      () => [slice(YZ, 800, 600)],
      wide,
      { x: null, y: [200, 800], z: [0, 242] },
    ],
    [
      "4panel",
      () => [
        slice(XY, 400, 300),
        slice(XZ, 400, 300),
        window3d(),
        slice(YZ, 400, 300),
      ],
      small,
      { x: [300, 700], y: [350, 650], z: [0, 242] },
    ],
    [
      "XY + XZ, flat",
      () => [slice(XY, 400, 100), slice(XZ, 400, 100)],
      flat,
      { x: [300, 700], y: [450, 550], z: [70, 170] },
    ],
    [
      "4panel, flat",
      () => [
        slice(XY, 400, 100),
        slice(XZ, 400, 100),
        window3d(),
        slice(YZ, 400, 100),
      ],
      flat,
      { x: [300, 700], y: [450, 550], z: [0, 242] },
    ],
    [
      "XZ + 3D",
      () => [slice(XZ, 400, 300), window3d()],
      small,
      { x: [300, 700], y: null, z: [0, 242] },
    ],
    [
      "YZ + XZ",
      () => [slice(YZ, 400, 300), slice(XZ, 400, 300)],
      small,
      { x: [300, 700], y: [350, 650], z: [0, 242] },
    ],
    [
      "XY + YZ",
      () => [slice(XY, 400, 300), slice(YZ, 400, 300)],
      small,
      { x: [300, 700], y: [350, 650], z: [0, 242] },
    ],
    [
      "XY turned by 90 degrees",
      () => [slice(turned(90), 800, 600)],
      wide,
      { x: [200, 800], y: [100, 900], z: null },
    ],
  ];
  it.each(cases)("%s: `bbox` as before, and `seen`", (_, panels, box, seen) => {
    show(...panels());
    const { seen: gotSeen, rotated, ...old } = ask();
    expect(JSON.stringify(old)).toBe(
      JSON.stringify({
        type: "view_state",
        position: [500, 500, 120],
        scaleIndex: 0,
        bbox: box,
        voxelSizes: [1, 1, 1],
        scaleFactors: [1, 1, 1],
      }),
    );
    expect(gotSeen).toEqual(seen);
    expect(rotated).toBe(false);
  });

  const nothing = { x: null, y: null, z: null };

  it("says so when a window is turned, and still sends `bbox`", () => {
    show(slice(turned(10), 800, 600));
    expect(ask()).toMatchObject({ seen: nothing, rotated: true, bbox: wide });
  });

  it("sends both new fields when there is nothing to measure", () => {
    const empty = { seen: nothing, rotated: false, bbox: null };
    show(window3d());
    expect(ask()).toMatchObject(empty);
    show(slice(XY, 0, 0), slice(XZ, 0, 0));
    expect(ask()).toMatchObject(empty);
    show(slice(XY, 800, 600));
    bounds.upperBounds = [1000, 1000, Infinity];
    expect(ask()).toMatchObject({
      ...empty,
      error: "Image bounds not available",
    });
  });
});

describe("the lock on screen", () => {
  const LOCKED_TEXT = "Locked: slices 70–171 (102), read at 2x";
  const OLD = ["frame", "🔒 VIEW LOCKED"];

  it("is a text in the first slice window, at once, and no frame", () => {
    const [xy, xz] = [slice(XY, 400, 300), slice(XZ, 400, 300)];
    show(xy, xz);
    lock(); // No redraw follows: the viewer is idle.
    expect(badge()?.textContent).toBe(LOCKED_TEXT);
    expect(badge()?.parentElement).toBe(xy.element);
    expect(badge()?.style.pointerEvents).toBe("none");
    expect(onCanvas).toEqual([]);
    send({ type: "view_unlocked" });
    expect(badge()).toBeNull();
  });

  it("follows the slice, and leaves the canvas alone", () => {
    lock();
    onCanvas.push("a stroke being drawn");
    moveTo(500, 500, 26);
    expect(badge()?.textContent).toBe(
      "Slice 26 is outside the locked slices 70–171",
    );
    moveTo(500, 500, 171.5);
    expect(badge()?.textContent).toBe(LOCKED_TEXT);
    expect(onCanvas).toEqual(["a stroke being drawn"]);
  });

  it("changes the page only when the text, colour or place changes", async () => {
    lock();
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) =>
      changes.push(...records),
    );
    observer.observe(container, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    moveTo(510, 510, 121);
    await Promise.resolve();
    expect(changes).toEqual([]);
    moveTo(510, 510, 26);
    await Promise.resolve();
    expect(changes.length).toBeGreaterThan(0);
    observer.disconnect();
  });

  it("goes where the first slice window goes", () => {
    lock();
    const xz = slice(XZ, 400, 300);
    show(slice(XY, 0, 0), window3d(), xz);
    updateFinished.dispatch();
    expect(badge()?.parentElement).toBe(xz.element);
    expect(badge()?.textContent).toBe("Locked: Y 200–799 (600), read at 2x");
    moveTo(500, 812, 120);
    expect(badge()?.textContent).toBe("Y 812 is outside the locked Y 200–799");
    show(window3d());
    updateFinished.dispatch();
    expect(badge()).toBeNull();
    show(slice(XY, 800, 600));
    updateFinished.dispatch();
    expect(badge()?.textContent).toBe(LOCKED_TEXT);
  });

  it("is absent while the position is not a number", () => {
    lock();
    moveTo(500, 500, NaN);
    expect(badge()).toBeNull();
  });

  it("is today's frame and badge without a region that can be used", () => {
    for (const region of [undefined, null, { ...REGION, z_end: 70 }]) {
      lock({ region, readScale: 2 });
      expect(onCanvas).toEqual(OLD);
      expect(badge()).toBeNull();
    }
  });

  it("keeps nothing of an earlier lock", () => {
    lock({}); // Today's panel: frame and badge on the canvas.
    expect(onCanvas).toEqual(OLD);
    lock();
    expect(onCanvas).toEqual([]);
    expect(badge()?.textContent).toBe(LOCKED_TEXT);
    lock({ region: REGION });
    expect(badge()?.textContent).toBe("Locked: slices 70–171 (102)");
    lock({});
    expect(onCanvas).toEqual(OLD);
    expect(badge()).toBeNull();
  });

  it("draws no frame when the page redraws the overlay", () => {
    lock();
    for (const type of ["prompt_clear", "prompt_restore", "drawing_clear"]) {
      send({ type });
      expect(onCanvas).toEqual([]);
    }
    expect(badge()?.textContent).toBe(LOCKED_TEXT);
  });
});

describe("a prompt outside the locked region", () => {
  type Place = [number, number, number];
  const onWindow = (type: string) => {
    const [{ element }] = [...viewer.display.panels] as any[];
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
  };
  // Press, move through the places, release.
  const draw = (...places: Place[]) => {
    sent = [];
    const [start, ...rest] = places;
    viewer.mouseState.unsnappedPosition = Float32Array.from(start);
    onWindow("mousedown");
    for (const place of rest) {
      viewer.mouseState.unsnappedPosition = Float32Array.from(place);
      onWindow("mousemove");
    }
    onWindow("mouseup");
  };
  const arm = (mode: string, more: object = { insideLockOnly: true }) =>
    send({ type: "prompt_mode_change", mode, polarity: "positive", ...more });
  const dropped = () => {
    expect(sentOfType("prompt_complete")).toEqual([]);
    expect(dots).toBe(0);
    expect(drawingTool.isDrawing).toBe(false);
    expect(drawingTool.snapshot).toBeNull();
    const messages = sentOfType("prompt_outside_lock");
    expect(messages).toHaveLength(1);
    return messages[0];
  };
  const kept = () => {
    expect(sentOfType("prompt_outside_lock")).toEqual([]);
    expect(sentOfType("prompt_complete")).toHaveLength(1);
    expect(dots).toBeGreaterThan(0);
    send({ type: "prompt_clear" });
  };

  it("leaves no dot, and is reported with the slice it was on", () => {
    lock();
    arm("point");
    draw([500, 500, 172]);
    expect(dropped()).toEqual({
      type: "prompt_outside_lock",
      mode: "point",
      axis: "z",
      at: 172,
      first: 70,
      last: 171,
    });
    draw([500, 500, 171]);
    kept();
  });

  it("is dropped when the button is released, for a shape", () => {
    lock();
    arm("bbox");
    draw([300, 300, 20], [400, 400, 20]);
    expect(dropped()).toMatchObject({ mode: "bbox", axis: "z", at: 20 });
    arm("lasso");
    draw([300, 300, 20], [400, 400, 20], [300, 400, 20]);
    expect(dropped()).toMatchObject({ mode: "lasso", at: 20 });
    arm("scribble");
    draw([50, 500, 100], [60, 500, 100]);
    expect(dropped()).toMatchObject({ mode: "scribble", axis: "x", at: 60 });
    // The next one is taken as usual.
    draw([500, 500, 100], [510, 500, 100]);
    kept();
  });

  it("is kept when part of it is inside", () => {
    lock();
    arm("scribble");
    draw([80, 500, 100], [500, 500, 100], [920, 500, 100]);
    expect(sentOfType("prompt_complete")[0].prompts[0].points).toHaveLength(3);
    kept();
  });

  it("is judged by the region in force at the release", () => {
    lock();
    arm("bbox");
    viewer.mouseState.unsnappedPosition = Float32Array.of(300, 300, 20);
    onWindow("mousedown");
    lock({ region: { ...REGION, z_start: 0 }, readScale: 2 });
    onWindow("mouseup");
    kept();
  });

  it("is kept unless the page asked: Split places the same points", () => {
    lock();
    for (const more of [
      {},
      { insideLockOnly: false },
      { insideLockOnly: "true" },
    ]) {
      arm("point", more);
      draw([500, 500, 26]);
      kept();
    }
  });

  it("is kept when the lock has no region, and without a lock", () => {
    arm("point");
    draw([500, 500, 26]);
    kept();
    lock({});
    draw([500, 500, 26]);
    kept();
  });

  it.each([
    ["another prompt mode", { type: "prompt_mode_change", mode: "point" }],
    ["a drawing mode", { type: "drawing_mode_change", mode: "brush" }],
    ["Unlock", { type: "view_unlocked" }],
  ])("is no longer asked for after %s", (_name, message) => {
    lock();
    arm("point");
    draw([500, 500, 26]);
    dropped();
    send(message);
    // Set by hand, so that only `message` can have ended it.
    drawingTool.activeMode.value = null;
    drawingTool.promptMode.value = "point";
    lock();
    draw([500, 500, 26]);
    kept();
  });

  it("does not stop the brush", () => {
    lock();
    arm("point");
    send({ type: "drawing_mode_change", mode: "brush" });
    moveTo(500, 500, 26);
    draw([500, 500, 26], [510, 500, 26]);
    const strokes = sentOfType("drawing_stroke_complete");
    expect(strokes).toHaveLength(1);
    expect(strokes[0].stroke.points).toHaveLength(2);
    expect(sentOfType("prompt_outside_lock")).toEqual([]);
  });
});
