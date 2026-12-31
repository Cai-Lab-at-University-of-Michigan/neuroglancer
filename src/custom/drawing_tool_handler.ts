import {
  sliceFadeCurve,
  sliceFadeSlices,
} from "#src/annotation/slice_fade.js";
import type {
  DraftNotice,
  DraftUpdateResult,
} from "#src/custom/draft_route.js";
import {
  DRAFT_NOTICE_RPC_ID,
  DRAFT_UPDATE_RPC_ID,
  handleDraftWindowMessage,
  noticeForPage,
} from "#src/custom/draft_route.js";
import type { DrawingTool } from "#src/custom/drawing_tool.js";
import type { ViewerLike } from "#src/custom/layer_reload.js";
import {
  DraftHider,
  pageEnv,
  RunningRefreshes,
  SOFT_REFRESH_ABORT_AFTER_MS,
  softInvalidateRequest,
  startSoftInvalidate,
} from "#src/custom/layer_reload.js";
import { lockBadge, LockBadgeElement } from "#src/custom/lock_badge.js";
import type { LockRegion, WindowPlane } from "#src/custom/lock_region.js";
import {
  depthAxis,
  displayAxes,
  inXyzOrder,
  measureSeen,
  NOTHING_SEEN,
  onWindowPlane,
  outsideLock,
  parseLockRegion,
  parseReadScale,
  planeNormal,
  sliceWindows,
  windowPlane,
} from "#src/custom/lock_region.js";
import { initMinimap, getMinimap } from "#src/custom/minimap.js";
import {
  DATA_PANEL_SELECTOR,
  isOnDataPanel,
} from "#src/custom/panel_hit.js";
import { initViewportHandler } from "#src/custom/viewport_handler.js";
import { ALLOWED_UNITS } from "#src/widget/scale_bar.js";
// [BUG-016] Prompts are rendered as annotations rather than as canvas overlay
// marks, so that the viewer positions them and they track zoom, pan and Z.
import type {
  Prompt,
  PromptBBox,
  PromptLasso,
  PromptPoint,
  PromptScribble,
  StrokePoint,
} from "#src/custom/prompt_annotations.js";
import {
  findPromptSource,
  isValidPoint,
  mouseInDataBounds,
  pointFromMouseState,
  pointFromPosition,
  PromptLayerMirror,
  promptAnnotations,
  promptFromPanel,
} from "#src/custom/prompt_annotations.js";
import { resetView } from "#src/custom/reset_view.js";
import { makeLayer } from "#src/layer/index.js";
import { registerRPC } from "#src/worker_rpc.js";

interface BaseStroke {
  mode: string;
  color: string;
  physicalSize: number;
  voxelSizes: number[] | null;
  timestamp: string;
}

interface BrushStroke extends BaseStroke {
  mode: "brush";
  points: StrokePoint[];
  plane: WindowPlane;
}

type Stroke = BrushStroke;


const strokeData: Stroke[] = [];
const promptData: Prompt[] = [];
let currentStroke: Stroke | null = null;
let currentPrompt: Prompt | null = null;
let isCapturing = false;
let rafId: number | null = null;
let pendingXY: { x: number; y: number } | null = null;
let lastScaleBarLength: number | null = null;
const minPixelStep = 0.75;
const lastScreen = { x: NaN, y: NaN };

// Locked view state for visual indicator
interface LockedBBox {
  x_start: number;
  x_end: number;
  y_start: number;
  y_end: number;
  z_start: number;
  z_end: number;
}
let lockedBBox: LockedBBox | null = null;
let lockedPosition: Float32Array | null = null;
let lockedZoomFactor: number | null = null;
// The locked region in scene voxels, when the page sends it with the lock.
let lockRegion: LockRegion | null = null;
let lockReadScale: number | null = null;
// The page wants prompts outside lockRegion dropped. Only while it asks: Split
// places its points with the same prompt mode and needs no lock.
let insideLockOnly = false;

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function getSliceViewPanels(viewer: any): { element: HTMLElement; panel: any }[] {
  // Find all 2D slice view panels (xy, xz, yz projections)
  // These are the panels where annotation should be allowed
  const results: { element: HTMLElement; panel: any }[] = [];

  if (!viewer?.display?.panels) return results;

  for (const panel of viewer.display.panels) {
    // SliceView panels have a sliceView property
    // PerspectiveView (3D) panels do not have sliceView
    if (!panel?.sliceView) continue;

    // Get the panel's DOM element
    const element = panel.element as HTMLElement;
    if (!element) continue;

    results.push({ element, panel });
  }

  return results;
}

function drawLockedRegionIndicator(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  viewer: any,
  bbox: LockedBBox | null
) {
  // Clear previous indicator (use backing pixel dimensions for clearRect)
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // Reset transform for clearing
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();

  // With a region the badge element says what is locked (see lock_badge.ts).
  // The frame is only for a page that sends none: it surrounds the windows and
  // not the locked region. The clearing above is needed either way, since the
  // lock before this one may have drawn a frame.
  if (!bbox || lockRegion) return;

  // Get container rect for coordinate calculation
  const container = viewer?.display?.container as HTMLElement;
  if (!container) return;
  const containerRect = container.getBoundingClientRect();

  // Find all 2D slice view panels
  const slicePanels = getSliceViewPanels(viewer);

  if (slicePanels.length === 0) return;

  // Draw border around each slice view panel
  ctx.strokeStyle = "rgba(34, 197, 94, 0.6)"; // green-500 with opacity
  ctx.lineWidth = 3;
  ctx.setLineDash([8, 4]);

  let firstPanelRect: DOMRect | null = null;

  for (const { element } of slicePanels) {
    const panelRect = element.getBoundingClientRect();

    // Convert to container-relative coordinates
    const x = panelRect.left - containerRect.left;
    const y = panelRect.top - containerRect.top;
    const w = panelRect.width;
    const h = panelRect.height;

    // Draw border around this panel
    ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);

    // Remember first panel for badge placement
    if (!firstPanelRect) {
      firstPanelRect = panelRect;
    }
  }

  ctx.setLineDash([]);

  // Draw badge in the first slice panel (top-right corner)
  if (firstPanelRect) {
    const badgeText = "🔒 VIEW LOCKED";
    ctx.font = "bold 12px sans-serif";
    const textMetrics = ctx.measureText(badgeText);
    const padding = 8;
    const badgeWidth = textMetrics.width + padding * 2;
    const badgeHeight = 20;

    // Position badge in top-right corner of the first panel
    const panelRight = (firstPanelRect.left - containerRect.left) + firstPanelRect.width;
    const badgeX = panelRight - badgeWidth - 10;
    const badgeY = (firstPanelRect.top - containerRect.top) + 10;

    // Badge background (using manual rounded rect for compatibility)
    ctx.fillStyle = "rgba(34, 197, 94, 0.9)"; // green-500
    drawRoundedRect(ctx, badgeX, badgeY, badgeWidth, badgeHeight, 4);
    ctx.fill();

    // Badge text
    ctx.fillStyle = "white";
    ctx.textBaseline = "middle";
    ctx.fillText(badgeText, badgeX + padding, badgeY + badgeHeight / 2);
  }
}

// Both read the pointer's unsnapped position; see pointFromMouseState for why.
function isInDataBounds(viewer: any): boolean {
  return mouseInDataBounds(viewer?.mouseState, viewer?.coordinateSpace?.value);
}

function pushUniquePoint(arr: StrokePoint[], p: StrokePoint) {
  const last = arr[arr.length - 1];
  if (!last || last.x !== p.x || last.y !== p.y || last.z !== p.z) {
    arr.push(p);
  }
}

// Hand tool: temporarily override the grab cursor (set by drawing_tool.ts
// applyMode when activeMode === "navigate") to grabbing while a drag is
// in progress. Uses !important to win against drawing_tool's periodic
// cursor enforcement timer.
function setNavigateGrabbing(grabbing: boolean) {
  document.querySelectorAll(DATA_PANEL_SELECTOR).forEach((el) => {
    if (grabbing) {
      (el as HTMLElement).style.setProperty("cursor", "grabbing", "important");
    } else {
      (el as HTMLElement).style.removeProperty("cursor");
    }
  });
}

function voxelPoint(viewer: any): StrokePoint {
  return pointFromMouseState(viewer?.mouseState, viewer?.coordinateSpace?.value);
}

function containerCoords(e: MouseEvent, container: HTMLElement) {
  const r = container.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/**
 * Put a drag preview's backing pixels back, if they still fit.
 *
 * putImageData writes raw backing pixels at (0, 0) and ignores the transform,
 * so a snapshot taken before a mid-drag resize would be pasted into the corner
 * of a canvas that is no longer that size -- everything on it displaced by the
 * difference. A resize clears the canvas anyway (assigning width/height does),
 * so when the sizes disagree there is nothing worth restoring and the honest
 * move is to say so and let the caller redraw what belongs there.
 *
 * Returns whether the snapshot was used.
 */
function restorePreview(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  snapshot: ImageData | null,
): boolean {
  if (!snapshot) return false;
  if (snapshot.width !== canvas.width || snapshot.height !== canvas.height) {
    return false;
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.putImageData(snapshot, 0, 0);
  ctx.restore();
  return true;
}

function safeRedraw(viewer: any) {
  viewer?.display?.scheduleRedraw?.();
}

// [BUG-016] Dedicated annotation layers for prompt seeds, so that a prompt is
// positioned by the viewer instead of being painted at fixed screen pixels.
//
// Four of them, because two things vary and neither can be expressed per
// annotation without a property schema. Polarity picks the colour. Whether the
// shape carries a marker at every vertex splits scribble off from the rest: a
// scribble is a freehand stroke sampled every fraction of a pixel, and a dot on
// each sample turns it into a dotted mess, while a lasso's vertices ARE the
// shape the user drew and a box's corners read as handles.
type SeedLayerKind = "pos" | "neg" | "pos_line" | "neg_line";

interface SeedLayerSpec {
  name: string;
  /** Written into the shader, not into annotationColor: the colour then does
   *  not depend on that property being honoured for a local layer. */
  color: [number, number, number];
  vertexMarkers: boolean;
}

// The endpoint marker size and border are the polyline's own defaults, read off
// polyline.ts (ng_PolyMarkerDiameter = 5.0, ng_PolyMarkerBorderWidth = 1.0).
// A point annotation defaults to a smaller dot with no border at all, which is
// what made a placed seed hard to see.
//
// ⚠️ These two are NOT interchangeable, and one number used to feed both. Both
// become a diameter in screen pixels, but only the point one is scaled on the
// way: point.ts multiplies it by clamp(projScale * 500.0, 0.5, 3.0), while an
// endpoint marker reaches emitCircle unscaled. So a single 5.0 drew a 5 px
// vertex and a point of anywhere from 2.5 to 15 px -- three times the vertex at
// the zoom ceiling, which is what "the point prompt is too big" was.
//
// They can only agree at one zoom, so no single value fixes it. 2.5 halves the
// point and brings the worst case to 1.5x the vertex while staying visible when
// zoomed out, where it is 1.25 px. Chosen by eye against real data, Scott,
// 2026-08-26.
const SEED_POINT_DIAMETER = 2.5;
const SEED_MARKER_DIAMETER = 5.0;
const SEED_MARKER_BORDER = 1.0;
const SEED_LINE_WIDTH = 2.0;

const SEED_LAYERS: Record<SeedLayerKind, SeedLayerSpec> = {
  pos: { name: "__seeds_pos", color: [0, 1, 0], vertexMarkers: true },
  neg: { name: "__seeds_neg", color: [1, 0, 0], vertexMarkers: true },
  pos_line: { name: "__seeds_pos_line", color: [0, 1, 0], vertexMarkers: false },
  neg_line: { name: "__seeds_neg_line", color: [1, 0, 0], vertexMarkers: false },
};

const SEED_LAYER_KINDS = Object.keys(SEED_LAYERS) as SeedLayerKind[];

function seedLayerKind(prompt: Prompt): SeedLayerKind {
  const base = prompt.polarity === "positive" ? "pos" : "neg";
  return prompt.mode === "scribble" ? (`${base}_line` as SeedLayerKind) : base;
}

function seedLayerShader(spec: SeedLayerSpec): string {
  const [r, g, b] = spec.color;
  const markerSize = spec.vertexMarkers ? SEED_MARKER_DIAMETER : 0.0;
  const markerBorder = spec.vertexMarkers ? SEED_MARKER_BORDER : 0.0;
  return `
void main() {
  setColor(vec4(${r.toFixed(1)}, ${g.toFixed(1)}, ${b.toFixed(1)}, 1.0));
  setPointMarkerSize(${SEED_POINT_DIAMETER.toFixed(1)});
  setPointMarkerBorderWidth(${SEED_MARKER_BORDER.toFixed(1)});
  setPointMarkerBorderColor(vec4(0.0, 0.0, 0.0, 0.85));
  setEndpointMarkerSize(${markerSize.toFixed(1)});
  setEndpointMarkerBorderWidth(${markerBorder.toFixed(1)});
  setLineWidth(${SEED_LINE_WIDTH.toFixed(1)});
}
`;
}

/**
 * Turn the slice fade on for the four prompt layers, and for nothing else.
 *
 * The fade is off for every annotation layer by default (AnnotationDisplayState
 * in annotation/annotation_layer_state.ts), so this function is the only thing
 * that enables it anywhere in the viewer. That is deliberate: a spot-detection
 * point cloud is an annotation layer too, and culling one a few slices from the
 * current slice would take a working feature away from the people using it.
 *
 * ⚠️ Driven by layersChanged rather than by prompt traffic. Arming it where a
 * prompt is drawn looked equivalent and is not: that is only reached when the
 * panel draws, clears or restores a prompt, so a saved scene
 * reopened with prompt layers already in it and never touched would render them
 * unfaded for the whole session -- the exact bug this fade exists to fix,
 * silently unfixed in the one case nobody would think to test.
 *
 * Idempotent, and matching on the same exact name the layer was created with
 * rather than on any guess about what a prompt layer looks like.
 */
function armPromptLayerFade(viewer: any): void {
  const layers = viewer?.layerManager?.managedLayers;
  if (!layers) return;
  for (const managedLayer of layers) {
    const spec = SEED_LAYER_KINDS.some(
      (kind) => SEED_LAYERS[kind].name === managedLayer.name,
    );
    if (!spec) continue;
    const displayState = managedLayer.layer?.annotationDisplayState;
    if (!displayState) continue;
    if (displayState.sliceFadeSlices.value !== sliceFadeSlices) {
      displayState.sliceFadeSlices.value = sliceFadeSlices;
    }
    if (displayState.sliceFadeCurve.value !== sliceFadeCurve) {
      displayState.sliceFadeCurve.value = sliceFadeCurve;
    }
  }
}

function createPromptLayer(viewer: any, kind: SeedLayerKind): void {
  const spec = SEED_LAYERS[kind];
  try {
    const layerSpec = viewer.layerSpecification;
    if (!layerSpec) return;
    const managedLayer = makeLayer(layerSpec, spec.name, {
      type: "annotation",
      shader: seedLayerShader(spec),
    });
    layerSpec.add(managedLayer);
    console.log(`[prompt] created ${spec.name} annotation layer`);
  } catch (e) {
    console.warn(`[prompt] failed to create ${spec.name}:`, e);
  }
}

// How often and how long to wait for a prompt layer that is missing or whose
// annotation source is not ready (a new layer, or one the page just rebuilt).
const PROMPT_REDRAW_INTERVAL_MS = 100;
const PROMPT_REDRAW_TRIES = 100;

let promptMirror: PromptLayerMirror<SeedLayerKind> | null = null;
let promptRedrawTimer: ReturnType<typeof setTimeout> | null = null;

function getPromptMirror(viewer: any): PromptLayerMirror<SeedLayerKind> {
  promptMirror ??= new PromptLayerMirror<SeedLayerKind>({
    kinds: SEED_LAYER_KINDS,
    kindOf: seedLayerKind,
    find: (kind) =>
      viewer?.layerManager?.managedLayers
        ? findPromptSource(
            viewer.layerManager.managedLayers,
            SEED_LAYERS[kind].name,
          )
        : null,
    create: (kind) => createPromptLayer(viewer, kind),
    annotationsOf: (prompt) => promptAnnotations(viewer, prompt),
  });
  return promptMirror;
}

// Show every prompt in promptData on its layer, now, and again every 100 ms
// until each layer that has prompts is ready. The prompt layers are a drawing
// of promptData (see PromptLayerMirror), so this is also what puts them back
// after the page rebuilds them.
function drawPrompts(viewer: any, delayMs = 0, triesLeft = PROMPT_REDRAW_TRIES): void {
  if (promptRedrawTimer !== null) clearTimeout(promptRedrawTimer);
  promptRedrawTimer = null;
  const run = () => {
    promptRedrawTimer = null;
    if (getPromptMirror(viewer).sync(promptData)) {
      safeRedraw(viewer);
      return;
    }
    if (triesLeft <= 1) {
      console.warn("[prompt] a prompt layer was not ready; its prompts are not drawn");
      return;
    }
    drawPrompts(viewer, PROMPT_REDRAW_INTERVAL_MS, triesLeft - 1);
  };
  if (delayMs === 0) run();
  else promptRedrawTimer = setTimeout(run, delayMs);
}

function convertLength(value: number, fromUnit: string, toUnit: string): number {
  const from = ALLOWED_UNITS.find(u => u.unit === fromUnit);
  const to = ALLOWED_UNITS.find(u => u.unit === toUnit);
  if (!from || !to) throw new Error(`Unsupported unit conversion: ${fromUnit} to ${toUnit}`);
  return value * (from.lengthInNanometers / to.lengthInNanometers);
}

/**
 * The authoritative display scales, straight from the navigation state.
 *
 * Both numbers below used to be gathered by hunting: physical-size-per-pixel by
 * reading a scale-bar WIDGET's internals, and physical-size-per-voxel by walking
 * panels and visible layers and taking whichever answered first. That last one
 * has no defined answer when a scene carries two image layers at different
 * resolutions -- it returns whichever the iteration reached first.
 *
 * There is one right source and it is global. sliceview/panel.ts:426-432 hands
 * the scale bar exactly these: navigationState.displayDimensionRenderInfo and
 * navigationState.zoomFactor. Reading the same inputs gives the same numbers
 * the scale bar draws, without depending on the widget existing or on how many
 * layers are visible.
 */
function displayScales(viewer: any): {
  perVoxelUm: number[];
  perPixelUm: number;
} | null {
  const nav = viewer?.navigationState;
  const info = nav?.displayDimensionRenderInfo?.value;
  const zoom = nav?.zoomFactor?.value;
  const scales = info?.displayDimensionScales;
  const units = info?.displayDimensionUnits;
  const canonical = info?.canonicalVoxelFactors;
  if (!scales || !units || !canonical || !isFinite(zoom)) return null;

  const perVoxelUm: number[] = [];
  for (let i = 0; i < scales.length; ++i) {
    perVoxelUm.push(convertLength(scales[i], units[i] ?? "m", "\u00b5m"));
  }
  if (perVoxelUm.length === 0) return null;

  // Display dimension 0, which is what the scale-bar scrape effectively
  // returned: it read the first bar, and the bars are built in display-dimension
  // order (widget/scale_bar.ts:316-345). The formula is that file's own, at
  // :341-343.
  const perPixelUm = convertLength(
    (scales[0] * zoom) / canonical[0],
    units[0] ?? "m",
    "\u00b5m",
  );
  if (!isFinite(perPixelUm) || perPixelUm <= 0) return null;
  return { perVoxelUm, perPixelUm };
}

function calculatePhysicalSizePerPixel(viewer: any): number | null {
  return displayScales(viewer)?.perPixelUm ?? null;
}

function getScaleBarPhysicalLength(viewer: any): number | null {
  if (!viewer?.display?.panels) return null;
  for (const panel of viewer.display.panels) {
    const scaleBars = panel?.scaleBars?.scaleBars;
    if (!scaleBars) continue;
    for (const scaleBar of scaleBars) {
      const dimensions = scaleBar?.dimensions;
      if (dimensions?.physicalLength) {
        const unit = dimensions.physicalUnit ?? "µm";
        return convertLength(dimensions.physicalLength, unit, "µm");
      }
    }
  }
  return null;
}

function sendScaleBarUpdate(viewer: any) {
  const scaleBarLength = getScaleBarPhysicalLength(viewer);
  if (scaleBarLength !== null && scaleBarLength !== lastScaleBarLength) {
    lastScaleBarLength = scaleBarLength;
    window.parent.postMessage({ type: "scale_bar_update", scaleBarLength }, "*");
  }
}

function calculatePhysicalSizePerVoxel(viewer: any): number[] | null {
  return displayScales(viewer)?.perVoxelUm ?? null;
}

// ---------------------------------------------------------------------------

/**
 * Tell the parent which build of the viewer it is talking to.
 *
 * The viewer is a separate build from the panel, each site serves the bundle in
 * its own checkout, and a deployed bundle can be months older than the panel
 * driving it. Every symptom of that skew presents as "this feature does not
 * work for some users", with no way to tell an old bundle from a real bug. Two
 * identifiers make it a question anyone can answer in seconds:
 *
 *   commit  the source it was built from, injected at build time via the
 *           existing `--define` option (build_tools/cli.ts:164). Absent unless
 *           the build passes it, in which case this reports "unknown" rather
 *           than pretending.
 *   bundle  the content hash rspack put in the main script's filename. Always
 *           available, needs no build change, and identifies the artifact that
 *           is actually running rather than the commit someone meant to ship.
 *
 * Sent on startup and again whenever a plugin announces itself, because the
 * panel mounts on its own schedule and a single startup message can be sent
 * before anything is listening.
 */
declare const NEUROGLANCER_BUILD_COMMIT: string | undefined;

function currentBundleName(): string {
  const scripts = Array.from(document.getElementsByTagName("script"));
  for (const script of scripts) {
    const match = /\/?(main\.[0-9a-f]+\.js)$/.exec(script.src ?? "");
    if (match) return match[1];
  }
  return "unknown";
}

function sendBuildInfo(parent: Window) {
  parent.postMessage(
    {
      type: "viewer_build_info",
      commit:
        typeof NEUROGLANCER_BUILD_COMMIT === "string"
          ? NEUROGLANCER_BUILD_COMMIT
          : "unknown",
      bundle: currentBundleName(),
    },
    "*",
  );
}

// What the chunk worker noticed while reading a draft chunk: the page's last
// draft message is missing, or the draft route refused a chunk.
registerRPC(DRAFT_NOTICE_RPC_ID, (notice: DraftNotice) => {
  window.parent.postMessage(noticeForPage(notice), "*");
});

export function setupDrawingToolMessageHandler(drawingTool: DrawingTool) {
  const { canvas, ctx, viewer } = drawingTool;
  const container = viewer.display.container as HTMLElement;
  const draftHider = new DraftHider(viewer.layerManager);
  const softRefreshes = new RunningRefreshes();

  // Viewport channel — parent asks for the crosshair position so the
  // ECDF endpoint can localize histogram sampling to the region the
  // user is actually viewing.
  initViewportHandler(viewer);

  const getPixelSize = () => {
    const ppp = calculatePhysicalSizePerPixel(viewer);
    return ppp ? drawingTool.brushPhysicalSize.value / ppp : drawingTool.brushPixelSize.value;
  };

  // -- Locked region --------------------------------------------------------

  const badgeElement = new LockBadgeElement();

  const updateLockBadge = () => {
    const first = lockRegion ? sliceWindows(viewer)[0] : undefined;
    const axis = first && depthAxis(first.orientation, displayAxes(viewer));
    if (!lockRegion || !first || !axis) {
      badgeElement.update(null, null);
      return;
    }
    const dim = viewer.coordinateSpace.value.names.indexOf(axis);
    const position = viewer.navigationState.position.value[dim];
    badgeElement.update(
      first.element,
      lockBadge(lockRegion, lockReadScale, axis, position),
    );
  };
  // A lock starts no redraw, so its message updates the badge itself.
  viewer.display.updateFinished.add(updateLockBadge);

  // Takes a finished prompt: draws it and tells the page, unless the page
  // wants only prompts that touch the locked region and this one does not.
  const placePrompt = (prompt: Prompt) => {
    const outside =
      insideLockOnly && lockRegion ? outsideLock(prompt, lockRegion) : null;
    if (!outside) {
      promptData.push(prompt);
      drawPrompts(viewer);
    }
    finishCapture();
    window.parent.postMessage(
      outside
        ? { type: "prompt_outside_lock", ...outside }
        : { type: "prompt_complete", prompts: promptData },
      "*",
    );
  };

  // -- Canvas rendering (rAF) -----------------------------------------------

  const drawStep = () => {
    rafId = null;
    if (!isCapturing || !pendingXY) return;
    if (!currentStroke && !currentPrompt) return;
    const { x, y } = pendingXY;
    pendingXY = null;

    const mode = drawingTool.activeMode.value;
    const promptMode = drawingTool.promptMode.value;

    if (mode === "brush") {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = drawingTool.strokeColor.value;
      ctx.lineWidth = Math.max(1, getPixelSize());
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (isFinite(lastScreen.x)) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      ctx.stroke();
    } else if (promptMode === "bbox") {
      restorePreview(ctx, canvas, drawingTool.snapshot);
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = drawingTool.strokeColor.value;
      ctx.lineWidth = 2;
      ctx.strokeRect(drawingTool.startX + 0.5, drawingTool.startY + 0.5, x - drawingTool.startX, y - drawingTool.startY);
    } else if (promptMode === "scribble" || promptMode === "lasso") {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = drawingTool.strokeColor.value;
      ctx.lineWidth = promptMode === "scribble" ? 4 : 2;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (isFinite(lastScreen.x)) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      ctx.stroke();
    }

    lastScreen.x = x;
    lastScreen.y = y;
  };

  const enqueueDraw = (x: number, y: number) => {
    if (isFinite(lastScreen.x)) {
      const dx = x - lastScreen.x;
      const dy = y - lastScreen.y;
      if (dx * dx + dy * dy < minPixelStep * minPixelStep) return;
    }
    pendingXY = { x, y };
    if (rafId === null) rafId = window.requestAnimationFrame(drawStep);
  };

  // -- Capture helpers ------------------------------------------------------

  const finishCapture = () => {
    isCapturing = false;
    drawingTool.isDrawing = false;
    ctx.globalCompositeOperation = "source-over";
    drawingTool.snapshot = null;
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
    drawingTool.applyMode();
  };

  // -- Mouse handlers -------------------------------------------------------

  const onMouseDown = (e: MouseEvent) => {
    const mode = drawingTool.activeMode.value;
    const promptMode = drawingTool.promptMode.value;
    // Hand tool (navigate mode): explicit user intent to pan. Don't intercept
    // — let Neuroglancer's default navigation handlers take the mousedown.
    if (mode === "navigate") return;
    const promptPolarity = drawingTool.promptPolarity.value;
    if ((!mode && !promptMode) || e.button !== 0) return;

    // Only allow drawing/prompting on the rendered data panels (the image area)
    if (!isOnDataPanel(e)) return;

    // The brush and the eraser draw on the slice of the pressed window.
    const isStroke = mode === "brush" || mode === "eraser";
    const strokeWindow = isStroke
      ? sliceWindows(viewer).find(({ element }) => element === e.target)
      : undefined;
    const axes = displayAxes(viewer);
    const plane = strokeWindow && windowPlane(strokeWindow.orientation, axes);
    // The position may still be the one the pointer had in another window, so
    // have it worked out now. False: this window cannot tell where it is.
    if (isStroke && !(plane && viewer.mouseState.updateUnconditionally())) {
      // Taken all the same, or the window would turn or pan.
      e.preventDefault();
      e.stopPropagation();
      if (!plane) {
        const why = strokeWindow ? "other_axes" : "not_a_slice";
        window.parent.postMessage({ type: "stroke_not_started", why }, "*");
      }
      return;
    }

    // Reject clicks outside the actual data volume (e.g. empty/black area around image)
    if (!isInDataBounds(viewer)) return;

    const pt = voxelPoint(viewer);

    e.preventDefault();
    e.stopPropagation();
    const { x: cx, y: cy } = containerCoords(e, container);
    isCapturing = true;
    lastScreen.x = NaN;
    lastScreen.y = NaN;
    drawingTool.startX = cx;
    drawingTool.startY = cy;
    drawingTool.isDrawing = true;

    const physicalSizePerVoxel = calculatePhysicalSizePerVoxel(viewer);
    sendScaleBarUpdate(viewer);

    // Send voxel sizes to parent for backend stroke processing
    if (physicalSizePerVoxel) {
      window.parent.postMessage({
        type: "voxel_sizes_update",
        voxelSizes: physicalSizePerVoxel as [number, number, number],
      }, "*");
    }

    let takesMove: (ev: MouseEvent) => boolean = isOnDataPanel;
    if (strokeWindow && plane) {
      const normal = planeNormal(plane);
      const voxelSize = inXyzOrder(physicalSizePerVoxel ?? [1, 1, 1], axes)!;
      // onMove runs before the window under the pointer works out the new
      // position, so the first moves after a visit to another window, or after
      // the wheel, still find one of another slice.
      takesMove = (ev) =>
        ev.target === strokeWindow.element &&
        onWindowPlane(
          voxelPoint(viewer),
          pointFromPosition(
            strokeWindow.position.value,
            viewer.coordinateSpace.value,
          ),
          normal,
          voxelSize,
        );
      currentStroke = {
        mode: "brush",
        color: drawingTool.strokeColor.value,
        physicalSize: drawingTool.brushPhysicalSize.value,
        voxelSizes: physicalSizePerVoxel,
        timestamp: new Date().toISOString(),
        points: [],
        plane,
      };
      ctx.beginPath();
      ctx.moveTo(cx, cy);

      if (isValidPoint(pt)) {
        currentStroke.points.push({ ...pt });
      }
    } else if (promptMode === "point") {
      if (isValidPoint(pt)) {
        const prompt: PromptPoint = { mode: "point", point: pt, polarity: promptPolarity };

        // [BUG-016] The seed is an annotation, so the viewer positions it.
        //
        // There used to be a canvas fallback here that drew a dot at the click's
        // SCREEN coordinates whenever the annotation layer was not ready yet --
        // which it never is on the first click of a session. That dot then sat
        // at fixed pixels for the rest of the session unless a later retry
        // happened to clear the whole overlay, which is the same defect the
        // boxes and scribbles had. drawPrompts retries instead of drawing
        // something wrong in the meantime.
        placePrompt(prompt);
      }
      return;
    } else if (promptMode === "bbox") {
      currentPrompt = { mode: "bbox", startPoint: pt, endPoint: pt, polarity: promptPolarity };
      drawingTool.snapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
    } else if (promptMode === "scribble") {
      currentPrompt = { mode: "scribble", points: [], polarity: promptPolarity };
      // Snapshot for the same reason bbox takes one: what is drawn during the
      // drag is a screen-space preview, and the commit puts the canvas back to
      // this before handing the prompt to the annotation layer. Restoring
      // rather than clearing keeps anything else already on the overlay --
      // uncommitted brush strokes, the locked-region indicator.
      drawingTool.snapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      if (isValidPoint(pt)) (currentPrompt as PromptScribble).points.push({ ...pt });
    } else if (promptMode === "lasso") {
      currentPrompt = { mode: "lasso", points: [], polarity: promptPolarity };
      drawingTool.snapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      if (isValidPoint(pt)) (currentPrompt as PromptLasso).points.push({ ...pt });
    }

    const cleanup = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
    };

    const commitStroke = () => {
      cleanup();
      if (currentStroke) {
        strokeData.push(currentStroke);
        // Send stroke data directly with the completion message for backend processing
        const isEraserMode = drawingTool.activeMode.value === "eraser" || drawingTool.isEraser.value;

        window.parent.postMessage({
          type: "drawing_stroke_complete",
          stroke: {
            mode: currentStroke.mode,
            points: currentStroke.points,
            plane: currentStroke.plane,
            physicalSize: currentStroke.physicalSize,
            voxelSizes: currentStroke.voxelSizes,
            color: currentStroke.color,
            timestamp: currentStroke.timestamp,
            isEraser: isEraserMode,
          },
        }, "*");

        // Send state update to parent

        currentStroke = null;
        finishCapture();
      }
      if (currentPrompt) {
        // The prompt leaves the overlay and becomes an annotation, so it
        // follows the data instead of the screen. finishCapture drops the
        // snapshot, so the preview has to be wiped before it is called.
        if (!restorePreview(ctx, canvas, drawingTool.snapshot)) {
          // The snapshot no longer fits: the canvas was resized mid-drag and
          // has already been cleared by that resize, so there is nothing to put
          // back except the indicator that lives on it.
          if (lockedBBox) drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
        }
        const prompt = currentPrompt;
        currentPrompt = null;
        placePrompt(prompt);
        safeRedraw(viewer);
      }
    };

    const onMove = (ev: MouseEvent) => {
      if (!isCapturing) return;
      if (!currentStroke && !currentPrompt) return;

      // Skip recording/drawing when mouse is outside the data area (for a
      // stroke, off the slice it is drawn on),
      // but keep listeners alive so neuroglancer's state isn't confused
      if (!takesMove(ev) || !isInDataBounds(viewer)) {
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
        pendingXY = null;
        return;
      }
      const p = voxelPoint(viewer);

      if (currentStroke) {
        pushUniquePoint(currentStroke.points, p);
      } else if (currentPrompt) {
        if (currentPrompt.mode === "bbox") {
          (currentPrompt as PromptBBox).endPoint = p;
        } else if (currentPrompt.mode === "scribble") {
          pushUniquePoint((currentPrompt as PromptScribble).points, p);
        } else if (currentPrompt.mode === "lasso") {
          pushUniquePoint((currentPrompt as PromptLasso).points, p);
        }
      }
      const { x, y } = containerCoords(ev, container);
      enqueueDraw(x, y);
    };

    const onUp = () => {
      commitStroke();
    };

    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
    drawingTool.applyMode();
  };

  container.addEventListener("mousedown", onMouseDown, { capture: true });

  // -- Navigation lock when view is locked ----------------------------------
  // Block pan (drag) on slice view panels when locked (zoom is allowed)

  const isOnSliceViewPanel = (target: HTMLElement): boolean => {
    if (!target.closest(DATA_PANEL_SELECTOR)) return false;
    const slicePanels = getSliceViewPanels(viewer);
    return slicePanels.some(({ element }) =>
      element.contains(target) || element === target
    );
  };

  // Block ALL mouse buttons on slice panels when locked (pan, rotate, etc.)
  // This runs BEFORE the drawing tool's mousedown handler
  container.addEventListener("mousedown", (e: MouseEvent) => {
    if (!lockedBBox) return;
    if (!isOnSliceViewPanel(e.target as HTMLElement)) return;

    const mode = drawingTool.activeMode.value;
    const promptMode = drawingTool.promptMode.value;

    // Hand tool (navigate mode): explicit user intent to pan. Skip the
    // block entirely so NG's default pan handler can take the mousedown.
    if (mode === "navigate") {
      setNavigateGrabbing(true); // grab → grabbing during drag
      return;
    }

    // If no drawing/prompt mode is active, block ALL clicks to prevent navigation
    if (!mode && !promptMode) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    // If in drawing/prompt mode, only block right-click and middle-click
    // Left-click is handled by the drawing tool
    if (e.button === 1 || e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });

  // Block keyboard navigation when locked (arrow keys, etc.)
  container.addEventListener("keydown", (e: KeyboardEvent) => {
    if (!lockedBBox) return;
    // Hand tool: explicit nav intent, allow nav keys.
    if (drawingTool.activeMode.value === "navigate") return;

    // Block navigation keys on slice panels
    const navKeys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown"];
    if (!navKeys.includes(e.key)) return;

    const target = e.target as HTMLElement;
    if (target.closest(DATA_PANEL_SELECTOR)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });

  // Hand tool cursor toggle: restore grab when drag ends.
  container.addEventListener("mouseup", () => {
    if (drawingTool.activeMode.value === "navigate") {
      setNavigateGrabbing(false);
    }
  });

  // -- Redraw locked indicator on resize ------------------------------------
  let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener("resize", () => {
    if (!lockedBBox) return;

    // Debounce: wait for resize to settle, then redraw
    if (resizeTimeout) clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
      drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
    }, 100);
  });

  // -- Incoming messages from parent ----------------------------------------

  sendBuildInfo(window.parent);

  window.addEventListener("message", (event) => {
    const { type, mode, size, color, polarity } = event.data ?? {};

    if (type === "screenshot") {
      viewer.screenshotManager.takeScreenshot();
      return;
    }
    // The page tells the viewer about the user's draft of a layer (see
    // draft_route.ts). The chunk worker keeps what it says and reads again
    // the chunks it names.
    const queue = viewer.chunkQueueManager;
    if (
      handleDraftWindowMessage(event, {
        parent: window.parent,
        invoke: (message) =>
          queue.rpc!.promiseInvoke<DraftUpdateResult>(
            DRAFT_UPDATE_RPC_ID,
            { queue: queue.rpcId, message },
            { signal: AbortSignal.timeout(SOFT_REFRESH_ABORT_AFTER_MS) },
          ),
        post: (message) => window.parent.postMessage(message, "*"),
        redraw: () => viewer.display.scheduleRedraw(),
      })
    ) {
      return;
    }
    if (type === "drawing_mode_change") {
      drawingTool.activeMode.value = mode;
      drawingTool.promptMode.value = null;
      insideLockOnly = false;
      drawingTool.applyMode();
      return;
    }
    if (type === "prompt_mode_change") {
      insideLockOnly = event.data.insideLockOnly === true;
      drawingTool.promptMode.value = mode;
      drawingTool.promptPolarity.value = polarity;
      drawingTool.activeMode.value = null;
      drawingTool.applyMode();
      return;
    }
    if (type === "drawing_size_change") {
      const ppp = calculatePhysicalSizePerPixel(viewer);
      drawingTool.brushPhysicalSize.value = size;
      if (ppp) {
        const voxelSizes = calculatePhysicalSizePerVoxel(viewer);
        const minPx = voxelSizes ? Math.max(1, Math.round(Math.min(...voxelSizes) / ppp)) : 1;
        drawingTool.brushPixelSize.value = Math.max(minPx, size / ppp);
      } else {
        drawingTool.brushPixelSize.value = size;
      }
      drawingTool.applyMode();
      return;
    }
    if (type === "drawing_color_change") {
      drawingTool.strokeColor.value = color;
      return;
    }
    if (type === "eraser_mode_change") {
      drawingTool.isEraser.value = event.data.isEraser ?? false;
      drawingTool.applyMode();
      return;
    }
    if (type === "annotation_state_sync") {
      // Sync visual state with backend annotation state
      const { strokeCount } = event.data;
      if (strokeCount === 0) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        strokeData.length = 0;
      }
      if (lockedBBox) {
        drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
      }
      // Always trigger redraw to show updated LocalVolume data
      safeRedraw(viewer);
      return;
    }
    if (type === "drawing_clear") {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      strokeData.length = 0;
      // Redraw locked indicator if view is locked
      if (lockedBBox) {
        drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
      }
      safeRedraw(viewer);
      return;
    }
    if (type === "prompt_clear") {
      // [BUG-016] Original canvas-only clearing (commented out):
      // ctx.clearRect(0, 0, canvas.width, canvas.height);
      // Canvas still needs clearing for any non-annotation overlays (locked bbox indicator)
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      promptData.length = 0;
      // [BUG-016] Empty both NG annotation layers (positive + negative seed dots)
      getPromptMirror(viewer).invalidate();
      drawPrompts(viewer);
      // Redraw locked indicator if view is locked
      if (lockedBBox) {
        drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
      }
      safeRedraw(viewer);
      return;
    }
    if (type === "prompt_restore") {
      // [BUG-016] Restore seed dots from saved per-neuron data.
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      promptData.length = 0;
      if (lockedBBox) {
        drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
      }

      // Re-add saved prompts as annotations.
      //
      // This used to skip everything that was not a point, which quietly made
      // a restore destructive: the panel sends the whole list on a neuron
      // switch or an undo, and every box and scribble in it was dropped from
      // promptData. The next prompt the user drew was then reported back to
      // the panel on top of a list those prompts were no longer in.
      const restoredPrompts = event.data?.prompts || [];
      for (const p of restoredPrompts) {
        const prompt = promptFromPanel(p);
        if (!prompt) continue;
        promptData.push(prompt);
      }
      // Drawn from promptData, replacing whatever the layers held.
      getPromptMirror(viewer).invalidate();
      drawPrompts(viewer);
      safeRedraw(viewer);
      return;
    }
    if (type === "segment_hover") {
      const segId = event.data.segmentId;
      for (const managedLayer of viewer?.layerManager?.managedLayers ?? []) {
        const layer = (managedLayer as any)?.layer;
        if (layer?.type !== "segmentation") continue;
        const selectionState = layer?.displayState?.segmentSelectionState;
        if (selectionState) {
          if (segId !== null && segId !== undefined) {
            selectionState.set(BigInt(segId));
          } else {
            selectionState.set(null);
          }
        }
      }
      return;
    }
    if (type === "invalidate_chunks") {
      const layerId = event.data.layerId;
      const reloadLayer = event.data.reloadLayer === true;

      // A commit asks for the soft form (see layer_reload.ts): the one layer is
      // read again without being emptied, the draft is hidden once the layer
      // shows the new data, and the page is told with layer_reloaded. A message
      // without the commit's fields takes the invalidation below, as before,
      // and so does one whose layer no slice view draws under that name.
      const softRequest = softInvalidateRequest(event.data);
      if (
        softRequest !== undefined &&
        startSoftInvalidate(
          viewer as unknown as ViewerLike,
          softRequest,
          pageEnv(),
          draftHider,
          softRefreshes,
        )
      ) {
        return;
      }

      // If reloadLayer is requested with a layerId, reload the layer to refetch /info
      // This is needed for virtual stitching where tile offsets change
      if (reloadLayer && layerId) {
        const layerManager = viewer?.layerManager;
        const layerSpec = (viewer as any)?.layerSpecification;

        if (layerManager && layerSpec) {
          // Find layer by matching the source URL with the layerId
          let targetLayer: any = null;
          for (const managedLayer of layerManager.managedLayers) {
            const layerJson = managedLayer.toJSON();
            const source = layerJson?.source;
            // Check if source URL contains the layerId
            const sourceStr = typeof source === "string" ? source : JSON.stringify(source);
            if (sourceStr?.includes(layerId)) {
              targetLayer = managedLayer;
              break;
            }
          }

          if (targetLayer) {
            const layerName = targetLayer.name;
            const layerJson = targetLayer.toJSON();
            const layerIndex = layerManager.managedLayers.indexOf(targetLayer);

            // Remove the old layer
            layerManager.removeManagedLayer(targetLayer);

            // Recreate layer to force /info refetch
            import("#src/layer/index.js").then(({ makeLayer }) => {
              const newLayer = makeLayer(layerSpec, layerName, layerJson);
              layerManager.addManagedLayer(newLayer, layerIndex >= 0 ? layerIndex : undefined);
              console.log(`[invalidate_chunks] Reloaded layer: ${layerName}`);
              viewer.display.scheduleRedraw();
            }).catch((err) => {
              console.error("[invalidate_chunks] Failed to reload layer:", err);
            });
            return;
          }
        }
      }

      // Standard chunk cache invalidation (2D slice views + 3D)
      const invalidateTypes = new Set(event.data.layerTypes || []);
      viewer.display.panels.forEach((panel: any) => {
        // 2D slice view panels
        if (panel?.sliceView) {
          for (const managedLayer of panel.sliceView.visibleLayerList) {
            const layerType = managedLayer?.userLayer?.type;
            if (!invalidateTypes.has(layerType)) continue;
            const layerInfo = panel.sliceView.visibleLayers.get(managedLayer);
            layerInfo?.allSources?.flat().forEach((s: any) => s?.source?.invalidateCache?.());
          }
        }
        // 3D perspective panel
        if (panel?.perspectivePanel || panel?.viewer) {
          const targetPanel = panel.perspectivePanel || panel;
          targetPanel?.visibleLayerTracker?.visibleLayers?.forEach?.((renderLayer: any) => {
            renderLayer?.source?.invalidateCache?.();
          });
        }
      });

      // Also invalidate via layerManager for all render layers (catches 3D mesh/volume)
      viewer.layerManager?.managedLayers?.forEach?.((managedLayer: any) => {
        const layerType = managedLayer?.layer?.type;
        if (!invalidateTypes.has(layerType)) return;
        managedLayer?.layer?.renderLayers?.forEach?.((renderLayer: any) => {
          renderLayer?.source?.invalidateCache?.();
        });
      });

      setTimeout(() => {
        viewer.display.panels.forEach((panel: any) => {
          panel?.sliceView?.viewChanged?.dispatch?.();
        });
        viewer.display.scheduleRedraw();
      }, 100);
      return;
    }
    if (type === "get_viewer_state") {
      const state = (viewer.state as any).toJSON();
      window.parent.postMessage({ type: "viewer_state", state }, "*");
      return;
    }
    if (type === "view_locked") {
      // Store locked bbox and show visual indicator
      lockedBBox = event.data.bbox ?? null;
      lockRegion = parseLockRegion(event.data.region);
      lockReadScale = parseReadScale(event.data.readScale);
      // Store position and zoom for reset functionality
      const navState = viewer?.navigationState;
      if (navState?.position?.value) {
        lockedPosition = new Float32Array(navState.position.value);
      }
      if (navState?.zoomFactor?.value !== undefined) {
        lockedZoomFactor = navState.zoomFactor.value;
      }
      drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
      updateLockBadge();
      return;
    }
    if (type === "view_unlocked") {
      // Clear locked bbox indicator and stored position/zoom
      lockedBBox = null;
      lockedPosition = null;
      lockedZoomFactor = null;
      lockRegion = null;
      lockReadScale = null;
      insideLockOnly = false;
      updateLockBadge();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      safeRedraw(viewer);
      return;
    }
    if (type === "reset_to_locked_view") {
      // Restore position and zoom to locked state
      const navState = viewer?.navigationState;
      if (lockedPosition && navState?.position) {
        navState.position.value = new Float32Array(lockedPosition);
      }
      if (lockedZoomFactor !== null && navState?.zoomFactor) {
        navState.zoomFactor.value = lockedZoomFactor;
      }
      safeRedraw(viewer);
      return;
    }
    if (type === "reset_view") {
      resetView(viewer);
      safeRedraw(viewer);
      return;
    }
    if (type === "set_viewer_position") {
      // Set viewer position to center on a specific XYZ coordinate
      const navState = viewer?.navigationState;
      const coordSpace = viewer?.coordinateSpace?.value;
      if (!navState?.position || !coordSpace) return;

      const { x, y, z } = event.data.position ?? {};
      if (x === undefined || y === undefined || z === undefined) return;

      // Find dimension indices for x, y, z (coordinate space order may vary)
      const names = coordSpace.names ?? [];
      const idx_x = names.indexOf("x");
      const idx_y = names.indexOf("y");
      const idx_z = names.indexOf("z");

      if (idx_x < 0 || idx_y < 0 || idx_z < 0) return;

      // Create new position array in coordinate space order
      const newPos = new Float32Array(navState.position.value.length);
      newPos.set(navState.position.value); // Copy current values
      newPos[idx_x] = x;
      newPos[idx_y] = y;
      newPos[idx_z] = z;

      navState.position.value = newPos;
      safeRedraw(viewer);
      return;
    }
    if (type === "plugin_activated") {
      // A plugin has just started listening, so this is the first moment the
      // startup announcement below could reliably have been heard.
      sendBuildInfo(window.parent);
      activatePluginBindings(event.data.pluginId, event.data.shortcuts ?? []);
      return;
    }
    if (type === "plugin_deactivated") {
      deactivatePluginBindings();
      return;
    }
    if (type === "get_view_state") {
      // Get current view state for lock-view
      // Everything stays in mip 0 coordinates (global coordinate space)
      const navState = viewer?.navigationState;
      const pos = navState?.position?.value;
      const coordSpace = viewer?.coordinateSpace?.value;
      const bounds = coordSpace?.bounds;
      const physicalPerPixel = calculatePhysicalSizePerPixel(viewer);

      // Find dimension indices for x, y, z (coordinate space order may vary)
      const names = coordSpace?.names ?? [];
      const idx_x = names.indexOf("x");
      const idx_y = names.indexOf("y");
      const idx_z = names.indexOf("z");
      const hasValidIndices = idx_x >= 0 && idx_y >= 0 && idx_z >= 0;

      // Get base voxel sizes in XYZ order (not coordinate space order)
      let voxelSizes: [number, number, number] | null = null;
      if (coordSpace?.scales && coordSpace?.units && hasValidIndices) {
        const scales = Array.from(coordSpace.scales) as number[];
        const units = Array.from(coordSpace.units) as string[];
        voxelSizes = [
          convertLength(scales[idx_x], units[idx_x] ?? "m", "µm"),
          convertLength(scales[idx_y], units[idx_y] ?? "m", "µm"),
          convertLength(scales[idx_z], units[idx_z] ?? "m", "µm"),
        ];
      }

      // Calculate visible bbox in mip 0 coordinates
      //
      // ⚠️ It is the first slice window read as if it were XY, with all of Z.
      // A panel that does not know `seen` depends on exactly that, so it stays
      // as it is, also where it is wrong. `seen` is what the windows show.
      let bbox = null;
      let measured = NOTHING_SEEN;
      if (bounds && pos && physicalPerPixel && voxelSizes && hasValidIndices) {
        const panels = Array.from(viewer.display.panels);
        const panel = panels.find((p: any) => p?.sliceView) as any;

        if (panel?.sliceView) {
          const vpWidth = panel.element.offsetWidth ?? 800;
          const vpHeight = panel.element.offsetHeight ?? 600;

          // Viewport size in physical units (µm)
          const vpPhysWidth = vpWidth * physicalPerPixel;
          const vpPhysHeight = vpHeight * physicalPerPixel;

          // Convert to mip 0 voxels using XYZ voxel sizes
          const halfW = Math.ceil((vpPhysWidth / voxelSizes[0]) / 2);
          const halfH = Math.ceil((vpPhysHeight / voxelSizes[1]) / 2);

          // Get bounds in XYZ order
          const upperX = bounds.upperBounds[idx_x];
          const upperY = bounds.upperBounds[idx_y];
          const upperZ = bounds.upperBounds[idx_z];

          if (!isFinite(upperX) || !isFinite(upperY) || !isFinite(upperZ)) {
            window.parent.postMessage({
              type: "view_state",
              position: pos ? [pos[idx_x], pos[idx_y], pos[idx_z]] : null,
              scaleIndex: 0,
              bbox: null,
              voxelSizes: voxelSizes ?? null,
              scaleFactors: [1, 1, 1],
              ...measured,
              error: "Image bounds not available",
            }, "*");
            return;
          }

          measured = measureSeen({
            windows: sliceWindows(viewer),
            axes: displayAxes(viewer),
            position: { x: pos[idx_x], y: pos[idx_y], z: pos[idx_z] },
            micronsPerPixel: physicalPerPixel,
            voxelMicrons: {
              x: voxelSizes[0],
              y: voxelSizes[1],
              z: voxelSizes[2],
            },
            upper: { x: upperX, y: upperY, z: upperZ },
          });

          // Get position in XYZ order
          const posX = pos[idx_x];
          const posY = pos[idx_y];
          const posZ = pos[idx_z];

          // Z range: use the full Z extent of the image so that
          // algorithms (e.g. flood fill) can propagate across all slices.
          // Paint strokes still work per-slice via the user's scroll position.
          const z_start = 0;
          const z_end = Math.floor(upperZ);

          // Calculate bbox in mip 0 coords and clamp to image bounds
          const x_start = Math.max(0, Math.floor(posX - halfW));
          const x_end = Math.min(Math.floor(upperX), Math.ceil(posX + halfW));
          const y_start = Math.max(0, Math.floor(posY - halfH));
          const y_end = Math.min(Math.floor(upperY), Math.ceil(posY + halfH));

          // Ensure bbox has positive dimensions
          if (x_end > x_start && y_end > y_start && z_end > z_start) {
            bbox = { x_start, x_end, y_start, y_end, z_start, z_end };
          }
        }
      }

      // Calculate actual scale factor from zoom level (in XYZ order)
      // Scale factor = how many mip 0 voxels per screen pixel at current zoom
      let scaleFactors: [number, number, number] = [1, 1, 1];
      if (physicalPerPixel && voxelSizes) {
        scaleFactors = [
          physicalPerPixel / voxelSizes[0],
          physicalPerPixel / voxelSizes[1],
          physicalPerPixel / voxelSizes[2],
        ];
      }

      window.parent.postMessage({
        type: "view_state",
        position: pos && hasValidIndices ? [pos[idx_x], pos[idx_y], pos[idx_z]] : null,
        scaleIndex: 0,
        bbox,
        voxelSizes: voxelSizes ?? null,
        scaleFactors,
        ...measured,
      }, "*");
      return;
    }
    // -- Minimap handlers -----------------------------------------------------
    if (type === "minimap_toggle") {
      const minimap = getMinimap();
      if (minimap) {
        minimap.setEnabled(event.data.enabled ?? true);
      }
      return;
    }
  });

  // -- Initialize minimap ---------------------------------------------------
  initMinimap(viewer);

  // -- Zoom tracking --------------------------------------------------------

  let zoomRafId: number | null = null;
  const recalcPixelSize = () => {
    const ppp = calculatePhysicalSizePerPixel(viewer);
    if (ppp) {
      // Ensure cursor covers at least 1 voxel on screen
      const voxelSizes = calculatePhysicalSizePerVoxel(viewer);
      const minPx = voxelSizes ? Math.max(1, Math.round(Math.min(...voxelSizes) / ppp)) : 1;
      const next = Math.max(minPx, Math.round(drawingTool.brushPhysicalSize.value / ppp));
      if (next !== Math.round(drawingTool.brushPixelSize.value)) {
        drawingTool.brushPixelSize.value = next;
      }
    }
  };

  const navigationState = viewer?.navigationState;
  if (navigationState?.zoomFactor) {
    navigationState.zoomFactor.changed.add(() => {
      sendScaleBarUpdate(viewer);
      if (zoomRafId === null) {
        zoomRafId = window.requestAnimationFrame(() => {
          zoomRafId = null;
          recalcPixelSize();
        });
      }
    });
  }
  sendScaleBarUpdate(viewer);

  // -- Position tracking (for VirtualStitching auto-select) -----------------

  let positionRafId: number | null = null;
  let lastSentPosition: { x: number; y: number; z: number } | null = null;

  const sendPositionUpdate = () => {
    const pos = navigationState?.position?.value;
    const coordSpace = viewer?.coordinateSpace?.value;
    if (!pos || !coordSpace) return;

    // Get XYZ indices from coordinate space
    const names = coordSpace.names ?? [];
    const idx_x = names.indexOf("x");
    const idx_y = names.indexOf("y");
    const idx_z = names.indexOf("z");
    if (idx_x < 0 || idx_y < 0 || idx_z < 0) return;

    const x = pos[idx_x];
    const y = pos[idx_y];
    const z = pos[idx_z];

    // Skip if position hasn't changed significantly (within 0.5 voxel)
    if (lastSentPosition &&
        Math.abs(x - lastSentPosition.x) < 0.5 &&
        Math.abs(y - lastSentPosition.y) < 0.5 &&
        Math.abs(z - lastSentPosition.z) < 0.5) {
      return;
    }

    lastSentPosition = { x, y, z };
    window.parent.postMessage({
      type: "viewer_position_update",
      position: { x, y, z },
    }, "*");
  };

  if (navigationState?.position) {
    navigationState.position.changed.add(() => {
      // Debounce position updates with rAF
      if (positionRafId === null) {
        positionRafId = window.requestAnimationFrame(() => {
          positionRafId = null;
          sendPositionUpdate();
        });
      }
    });
  }

  // -- Segment color hash seed tracking -------------------------------------

  const sendColorHashSeed = () => {
    for (const managedLayer of viewer?.layerManager?.managedLayers ?? []) {
      const layer = (managedLayer as any)?.layer;
      if (layer?.type !== "segmentation") continue;
      const colorHash = layer?.displayState?.segmentationColorGroupState?.value?.segmentColorHash;
      if (colorHash) {
        window.parent.postMessage({
          type: "segment_color_seed",
          seed: colorHash.value ?? 0,
          layerName: managedLayer.name,
        }, "*");
        colorHash.changed.add(() => {
          window.parent.postMessage({
            type: "segment_color_seed",
            seed: colorHash.value ?? 0,
            layerName: managedLayer.name,
          }, "*");
        });
      }
    }
  };

  // -- Segment hover tracking (neuroglancer → parent) -----------------------

  // The last id sent, per layer: two layers can hold the same id under the
  // pointer, and the page counts a hover for the layer the message names.
  const lastHoveredSegId = new WeakMap<object, string | null>();
  const sendSegmentHoverState = () => {
    for (const managedLayer of viewer?.layerManager?.managedLayers ?? []) {
      const layer = (managedLayer as any)?.layer;
      if (layer?.type !== "segmentation") continue;
      const selectionState = layer?.displayState?.segmentSelectionState;
      if (selectionState?.changed) {
        selectionState.changed.add(() => {
          const raw = selectionState.value;
          const segId = raw !== undefined ? raw.toString() : null;
          if (segId !== (lastHoveredSegId.get(selectionState) ?? null)) {
            lastHoveredSegId.set(selectionState, segId);
            // Which layer the id is on: its name, as for the colour seed, and
            // its source, which a rename in the scene does not change.
            window.parent.postMessage({
              type: "segment_hover_sync",
              segmentId: segId !== null ? Number(segId) : null,
              layerName: managedLayer.name,
              layerSource: layer.dataSources?.[0]?.spec?.url,
            }, "*");
          }
        });
      }
    }
  };

  // Send initial seed after a short delay to ensure layers are loaded
  setTimeout(() => { sendColorHashSeed(); sendSegmentHoverState(); }, 500);

  // Re-check when layers change
  viewer?.layerManager?.layersChanged?.add?.(() => {
    setTimeout(() => { sendColorHashSeed(); sendSegmentHoverState(); }, 100);
  });

  // Prompt layers can appear three ways: we create them, a saved scene restores
  // them, or they are recreated after a clear. layersChanged is the one signal
  // all three pass through. The immediate call covers layers that already exist
  // by the time this handler is installed.
  armPromptLayerFade(viewer);
  viewer?.layerManager?.layersChanged?.add?.(() => {
    armPromptLayerFade(viewer);
    // The page replaces the viewer's whole state when it changes a layer
    // setting, which rebuilds the prompt layers empty or removes them. A burst
    // of these arrives for one rebuild, so wait for it to settle, then redraw
    // the prompts from promptData. Also when the list is empty: a rebuilt
    // layer can come back with the dots it was saved with.
    drawPrompts(viewer, PROMPT_REDRAW_INTERVAL_MS);
  });

  // -- Resize observer for locked region indicator --------------------------
  // Redraw the green bbox/badge when the panel size changes
  // Observe both the container AND individual slice view panels since neuroglancer
  // may resize panels independently (e.g., when dragging splitters)

  let resizeRafId: number | null = null;
  const observedElements = new Set<Element>();

  const onResize = () => {
    // Debounce with rAF to avoid excessive redraws
    if (resizeRafId === null) {
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = null;
        // Update canvas size first (match DrawingTool.updateSize)
        drawingTool.updateSize();
        // Redraw locked region indicator if view is locked
        if (lockedBBox) {
          drawLockedRegionIndicator(ctx, canvas, viewer, lockedBBox);
        }
      });
    }
  };

  const resizeObserver = new ResizeObserver(onResize);

  // Observe container
  resizeObserver.observe(container);
  observedElements.add(container);

  // Also observe individual slice view panels
  const observeSlicePanels = () => {
    const slicePanels = getSliceViewPanels(viewer);
    for (const { element } of slicePanels) {
      if (!observedElements.has(element)) {
        resizeObserver.observe(element);
        observedElements.add(element);
      }
    }
  };

  // Initial observation
  observeSlicePanels();

  // Re-observe when layout changes (use display changed signal)
  viewer?.display?.changed?.add?.(() => {
    setTimeout(observeSlicePanels, 100);
  });

  // Also watch for layer changes which may affect panel layout
  viewer?.layerManager?.layersChanged?.add?.(() => {
    setTimeout(observeSlicePanels, 100);
  });

  // -- Keyboard shortcut interception (capture phase) -----------------------
  // Uses a capture-phase keydown listener to intercept keys BEFORE
  // neuroglancer processes them, preventing conflicts with NG defaults.

  const portalShortcuts: Record<string, string> = {
    s: "portal-save-scene",
    d: "portal-download-roi",
    k: "portal-show-cheatsheet",
  };

  let activePluginId: string | null = null;
  let activePluginKeys = new Set<string>();

  document.addEventListener("keydown", (e: KeyboardEvent) => {
    const ctrlOrCmd = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    // Portal shortcuts: Ctrl/Cmd + S/D/K
    if (ctrlOrCmd && portalShortcuts[key]) {
      e.preventDefault();
      e.stopImmediatePropagation();
      window.parent.postMessage({
        type: "portal_action",
        action: portalShortcuts[key],
      }, "*");
      return;
    }

    // Undo/Redo shortcuts: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z
    if (activePluginId && ctrlOrCmd && key === "z") {
      e.preventDefault();
      e.stopImmediatePropagation();
      const shortcutKey = e.shiftKey
        ? (e.metaKey ? "cmd+shift+z" : "ctrl+shift+z")
        : (e.metaKey ? "cmd+z" : "ctrl+z");
      window.parent.postMessage({
        type: "plugin_shortcut",
        key: shortcutKey,
        pluginId: activePluginId,
      }, "*");
      return;
    }

    // Plugin shortcuts: plain keys (no ctrl/cmd/alt)
    if (activePluginId && !ctrlOrCmd && !e.altKey && activePluginKeys.has(key)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      window.parent.postMessage({
        type: "plugin_shortcut",
        key,
        pluginId: activePluginId,
      }, "*");
      return;
    }
  }, true); // capture phase

  // A press is enough for a shortcut that acts once, and every shortcut so far
  // has been one. A hold-to-use key is not: the panel needs to know when the
  // key came back up, and until now it had no way to find out, because the
  // keydown above swallows the event and the panel never sees the key at all.
  //
  // Only keys the panel declared are reported, so this adds nothing on a page
  // where no plugin is active. The release is swallowed on the same terms the
  // press was: if a modifier was down the press went through to neuroglancer,
  // and taking its release away would leave neuroglancer holding a key that is
  // no longer down.
  document.addEventListener("keyup", (e: KeyboardEvent) => {
    if (!activePluginId) return;
    const key = e.key.toLowerCase();
    if (!activePluginKeys.has(key)) return;

    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    window.parent.postMessage({
      type: "plugin_shortcut_up",
      key,
      pluginId: activePluginId,
    }, "*");
  }, true); // capture phase

  function activatePluginBindings(pluginId: string, shortcuts: string[]) {
    activePluginId = pluginId;
    activePluginKeys = new Set(shortcuts.map(k => k.toLowerCase()));
  }

  function deactivatePluginBindings() {
    activePluginId = null;
    activePluginKeys.clear();
  }
}
