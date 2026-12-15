import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type Dispatch, type HTMLAttributes, type PointerEvent as ReactPointerEvent,
  type RefObject, type SetStateAction,
} from "react";
import { Maximize2, Minimize2, Minus, Plus } from "lucide-react";
import { useBackAction } from "../back-navigation.js";
import "./phone-viewport.css";

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Box = Point & Size;
type Viewport = Point & { zoom: number };
type Boxes = ReadonlyMap<string, Box>;

const INSET = 14;
const MAX_ZOOM = 2;
const DRAG_DISTANCE = 5;
const PINCH_DISTANCE = 10;
const ZOOM_STEP = 0.1;
const PRESETS = [0.75, 1, 1.25, 1.5];
const STORAGE_KEY = "tarobird.teamwork.phone-viewports.v1";
const MAX_REMEMBERED = 40;
const NODE = "[data-teamwork-phone-node], [data-node-id]";
const NATIVE_ACTION = "button, a[href], input, textarea, select, label, [contenteditable], [role=button], [role=link], [data-teamwork-phone-action]";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
const center = (size: Size): Point => ({ x: size.width / 2, y: size.height / 2 });
const boxCenter = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const percent = (zoom: number) => (zoom < 0.01 ? Number((zoom * 100).toPrecision(2)) : Math.round(zoom * 100)) + "%";

export function phoneGraphBounds(boxes: Boxes): Box | undefined {
  if (!boxes.size) return;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const box of boxes.values()) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function fitWidth(size: Size, box: Box): number {
  return Math.min(1, Math.max(1, size.width - INSET * 2) / box.width);
}

// A remembered view holds the graph point at the viewport center.
export function phoneWorldView(viewport: Viewport, size: Size): Viewport {
  return {
    x: (size.width / 2 - viewport.x) / viewport.zoom,
    y: (size.height / 2 - viewport.y) / viewport.zoom,
    zoom: viewport.zoom,
  };
}

export function phoneScreenView(world: Viewport, size: Size, bounds: Box): Viewport {
  const zoom = Math.min(world.zoom, MAX_ZOOM);
  return {
    x: size.width / 2 - clamp(world.x, bounds.x, bounds.x + bounds.width) * zoom,
    y: size.height / 2 - clamp(world.y, bounds.y, bounds.y + bounds.height) * zoom,
    zoom,
  };
}

export function phoneOverview(size: Size, bounds: Box): Viewport {
  const zoom = Math.min(fitWidth(size, bounds), Math.max(1, size.height - INSET * 2) / bounds.height);
  const point = boxCenter(bounds);
  return { x: size.width / 2 - point.x * zoom, y: size.height / 2 - point.y * zoom, zoom };
}

// Keep the corner controls clear of steps in a wide overview. Long, narrow
// graphs already fit beside them and can use the full canvas height.
const ZOOM_DOCK_TOP = 52;
const ZOOM_DOCK_WIDTH = 122;
export function phoneOverviewWithDock(size: Size, bounds: Box): Viewport {
  const full = phoneOverview(size, bounds);
  const right = full.x + (bounds.x + bounds.width) * full.zoom;
  const bottom = full.y + (bounds.y + bounds.height) * full.zoom;
  if (right < size.width - ZOOM_DOCK_WIDTH || bottom < size.height - ZOOM_DOCK_TOP || size.height < 100) return full;
  return phoneOverview({ ...size, height: size.height - ZOOM_DOCK_TOP }, bounds);
}

function minimumZoom(size: Size, bounds: Box): number {
  return Math.min(0.4, phoneOverview(size, bounds).zoom);
}

export function scalePhoneView(viewport: Viewport, zoom: number, from: Point, to: Point): Viewport {
  const ratio = zoom / viewport.zoom;
  return { x: to.x - (from.x - viewport.x) * ratio, y: to.y - (from.y - viewport.y) * ratio, zoom };
}

function nearestNode(boxes: Boxes, point: Point, overviewZoom?: number): string | undefined {
  let nearest: string | undefined;
  let best = Infinity;
  for (const [id, box] of boxes) {
    const middle = boxCenter(box);
    if (overviewZoom !== undefined && (
      Math.abs(point.x - middle.x) * overviewZoom > Math.max(box.width * overviewZoom / 2 + 4, 16) ||
      Math.abs(point.y - middle.y) * overviewZoom > Math.max(box.height * overviewZoom / 2 + 4, 8)
    )) continue;
    const d = distance(point, middle);
    if (d < best) {
      nearest = id;
      best = d;
    }
  }
  return nearest;
}

export function phoneOverviewNodeAt(boxes: Boxes, viewport: Viewport, point: Point): string | undefined {
  return nearestNode(boxes, {
    x: (point.x - viewport.x) / viewport.zoom,
    y: (point.y - viewport.y) / viewport.zoom,
  }, viewport.zoom);
}

export function reframePhoneWorldView(world: Viewport, before: Boxes, after: Boxes): Viewport {
  const id = nearestNode(before, world);
  if (!id) return world;
  const previous = before.get(id);
  const current = after.get(id);
  if (!previous || !current) return world;
  const from = boxCenter(previous);
  const to = boxCenter(current);
  return { x: world.x + to.x - from.x, y: world.y + to.y - from.y, zoom: world.zoom };
}

type Gesture = { points: Map<number, Point>; moved: boolean; node?: string; nativeTap?: boolean };

export function movePhonePointers(
  gesture: Gesture,
  id: number,
  point: Point,
  viewport: Viewport,
  minZoom: number,
  stageOrigin: Point,
): Viewport | undefined {
  const previous = gesture.points.get(id);
  if (!previous || (previous.x === point.x && previous.y === point.y)
    || (!gesture.moved && distance(previous, point) < DRAG_DISTANCE)) return;
  gesture.moved = true;
  const other = [...gesture.points].find(([pointerId]) => pointerId !== id)?.[1];
  gesture.points.set(id, point);
  if (!other) {
    return { ...viewport, x: viewport.x + point.x - previous.x, y: viewport.y + point.y - previous.y };
  }
  const before = midpoint(previous, other);
  const after = midpoint(point, other);
  const ratio = Math.max(PINCH_DISTANCE, distance(point, other)) / Math.max(PINCH_DISTANCE, distance(previous, other));
  return scalePhoneView(
    viewport, clamp(viewport.zoom * ratio, minZoom, MAX_ZOOM),
    { x: before.x - stageOrigin.x, y: before.y - stageOrigin.y },
    { x: after.x - stageOrigin.x, y: after.y - stageOrigin.y },
  );
}

type Remembered = [string, Viewport];
type MemoryKey = { value: string; persistent: boolean };

const pageMemory = new Map<string, Viewport>();

export async function phoneViewportMemoryKey(value: string): Promise<MemoryKey> {
  try {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return { value: Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join(""), persistent: true };
  } catch {
    return { value, persistent: false };
  }
}

function savedViews(): Remembered[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((entry): Remembered[] => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !/^[a-f0-9]{64}$/.test(entry[0])) return [];
      const view = entry[1];
      return !!view && Number.isFinite(view.x) && Number.isFinite(view.y)
        && Number.isFinite(view.zoom) && view.zoom > 0 && view.zoom <= MAX_ZOOM
        ? [[entry[0], { x: view.x, y: view.y, zoom: view.zoom }]] : [];
    }).slice(0, MAX_REMEMBERED);
  } catch {
    return [];
  }
}

export function readPhoneViewport(key: MemoryKey): Viewport | undefined {
  return (key.persistent ? savedViews().find(([id]) => id === key.value)?.[1] : undefined) ?? pageMemory.get(key.value);
}

export function rememberPhoneViewport(key: MemoryKey, viewport: Viewport): void {
  const { x, y, zoom } = viewport;
  const view = { x, y, zoom };
  pageMemory.delete(key.value);
  pageMemory.set(key.value, view);
  if (pageMemory.size > MAX_REMEMBERED) pageMemory.delete(pageMemory.keys().next().value!);
  if (!key.persistent) return;
  try {
    const recent = savedViews().filter(([id]) => id !== key.value).slice(0, MAX_REMEMBERED - 1);
    localStorage.setItem(STORAGE_KEY, JSON.stringify([[key.value, view], ...recent]));
  } catch {
    // The current window still remembers the view when browser storage is unavailable.
  }
}

type PhoneViewportOptions = {
  enabled: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  viewport: Viewport;
  setViewport: Dispatch<SetStateAction<Viewport>>;
  boxes: Boxes;
  storageKey: string | undefined;
  focusId?: string;
};

type Session = {
  storageKey?: string;
  size: Size;
  boxes: Boxes;
  returnView?: Viewport;
};

type PhoneStageProps = HTMLAttributes<HTMLDivElement> & {
  "data-teamwork-phone-viewport"?: string;
  "data-teamwork-phone-overview"?: string;
  "data-teamwork-phone-view-pending"?: string;
};

export function usePhoneViewport({ enabled, stageRef, viewport, setViewport, boxes, storageKey, focusId }: PhoneViewportOptions) {
  const bounds = useMemo(() => phoneGraphBounds(boxes), [boxes]);
  const [stageSize, setStageSize] = useState<Size>({ width: 0, height: 0 });
  const [overview, setOverview] = useState(false);
  const [storage, setStorage] = useState<{ scope: string; key: MemoryKey }>();
  const key = storage?.scope === storageKey ? storage?.key : undefined;
  const dimensions = enabled && bounds && stageSize.width > 0 && stageSize.height > 0
    && (!storageKey || key) ? { size: stageSize, bounds } : undefined;
  const session = useRef<Session | null>(null);
  const view = useRef(viewport);
  const gesture = useRef<Gesture>({ points: new Map(), moved: false });
  const suppressClick = useRef(0);
  const focusAction = useRef<{ storageKey?: string; run: (nodeId: string) => void }>({ run: () => {} });
  const pendingFocus = useRef<{ storageKey?: string; nodeId: string } | undefined>(undefined);

  useEffect(() => {
    if (!enabled || !storageKey) return;
    let current = true;
    void phoneViewportMemoryKey(storageKey).then(key => {
      if (current) setStorage({ scope: storageKey, key });
    });
    return () => { current = false; };
  }, [enabled, storageKey]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = stage;
      setStageSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      window.visualViewport?.addEventListener("resize", measure);
      return () => {
        window.removeEventListener("resize", measure);
        window.visualViewport?.removeEventListener("resize", measure);
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [enabled, stageRef, storageKey]);

  useLayoutEffect(() => { view.current = viewport; }, [viewport]);

  const publish = (next: Viewport) => {
    const previous = view.current;
    if (previous.x === next.x && previous.y === next.y && previous.zoom === next.zoom) return;
    view.current = next;
    setViewport(next);
  };

  useLayoutEffect(() => {
    if (session.current && (!enabled || session.current.storageKey !== storageKey)) {
      session.current = null;
      gesture.current.points.clear();
      setOverview(false);
    }
    if (!dimensions) return;
    const { size, bounds } = dimensions;
    const previous = session.current;
    if (!previous) {
      const remembered = key && readPhoneViewport(key);
      const box = (focusId && boxes.get(focusId)) || boxes.values().next().value!;
      session.current = { storageKey, size, boxes };
      // Start near the top of an idle long graph. Keep a short flow fully
      // visible instead of clipping its last action under the zoom controls.
      const zoom = fitWidth(size, box);
      const first = boxCenter(box);
      if (bounds.height * zoom <= size.height - INSET * 2) {
        // Keep text at the normal scale. Center both columns when they
        // already fit, without shrinking a wide or long graph.
        if (bounds.width * zoom <= size.width) first.x = boxCenter(bounds).x;
        const margin = (size.height - bounds.height * zoom) / 2;
        const lift = Math.min(margin - INSET, Math.max(0, ZOOM_DOCK_TOP + 5 - margin));
        first.y = boxCenter(bounds).y + lift / zoom;
      } else if (!focusId && box.y === bounds.y) {
        first.y = bounds.y + (size.height / 2 - INSET) / zoom;
      }
      publish(phoneScreenView(remembered ?? { ...first, zoom }, size, bounds));
    } else if (previous.size !== size || previous.boxes !== boxes) {
      const world = reframePhoneWorldView(phoneWorldView(view.current, previous.size), previous.boxes, boxes);
      if (previous.returnView) previous.returnView = reframePhoneWorldView(previous.returnView, previous.boxes, boxes);
      previous.size = size;
      previous.boxes = boxes;
      publish(previous.returnView ? phoneOverviewWithDock(size, bounds) : phoneScreenView(world, size, bounds));
    }
    const pending = pendingFocus.current;
    if (pending && pending.storageKey === storageKey && boxes.has(pending.nodeId)) {
      pendingFocus.current = undefined;
      focusNode(pending.nodeId);
    }
  });

  function rememberCurrentView() {
    if (key && dimensions) rememberPhoneViewport(key, phoneWorldView(view.current, dimensions.size));
  }

  function closeOverview() {
    if (session.current?.returnView) {
      session.current.returnView = undefined;
      setOverview(false);
    }
  }

  function focusNode(nodeId: string) {
    const box = boxes.get(nodeId);
    if (!dimensions || !box) return;
    const { size, bounds } = dimensions;
    const zoom = session.current?.returnView ? fitWidth(size, box) : Math.max(view.current.zoom, fitWidth(size, box));
    closeOverview();
    publish(phoneScreenView({ ...boxCenter(box), zoom }, size, bounds));
    rememberCurrentView();
  }

  useLayoutEffect(() => {
    focusAction.current = {
      storageKey,
      run: nodeId => {
        if (!enabled) return;
        if (!dimensions || !boxes.has(nodeId)) {
          pendingFocus.current = { storageKey, nodeId };
          return;
        }
        focusNode(nodeId);
      },
    };
  });
  const focus = useCallback((nodeId: string) => {
    if (enabled && focusAction.current.storageKey === storageKey) focusAction.current.run(nodeId);
  }, [enabled, storageKey]);

  function toggleOverview() {
    const current = session.current;
    if (!dimensions || !current) return;
    const { size, bounds } = dimensions;
    if (current.returnView) {
      const before = current.returnView;
      closeOverview();
      publish(phoneScreenView(before, size, bounds));
    } else {
      current.returnView = phoneWorldView(view.current, size);
      publish(phoneOverviewWithDock(size, bounds));
      setOverview(true);
    }
  }

  function zoomTo(value: number | "fit") {
    if (!dimensions) return;
    const { size, bounds } = dimensions;
    const zoom = value === "fit" ? fitWidth(size, bounds) : clamp(value, minimumZoom(size, bounds), MAX_ZOOM);
    const world = phoneWorldView(view.current, size);
    if (value === "fit") world.x = bounds.x + bounds.width / 2;
    closeOverview();
    publish(phoneScreenView({ ...world, zoom }, size, bounds));
    rememberCurrentView();
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!dimensions || event.button !== 0 || !(event.target instanceof Element)) return;
    const current = gesture.current;
    const stage = event.currentTarget;
    if (!current.points.size) {
      suppressClick.current = 0;
      const node = event.target.closest<HTMLElement>(NODE);
      const action = event.target.closest(NATIVE_ACTION);
      current.node = node?.dataset.teamworkPhoneNode ?? node?.dataset.nodeId;
      current.moved = false;
      current.nativeTap = false;
      if (action && !action.matches(".teamwork-node-identity") && !(overview && node)) {
        if (!node) return;
        current.nativeTap = true;
        current.points.set(event.pointerId, { x: event.clientX, y: event.clientY });
        action.setPointerCapture(event.pointerId);
        return;
      }
    } else {
      current.moved = true;
      // A second finger turns even a gesture that started on an action into
      // a canvas gesture. Move capture before that first finger can click.
      for (const id of current.points.keys()) stage.setPointerCapture(id);
    }
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    if (current.points.size >= 2) return;
    current.points.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }

  function movePointer(event: ReactPointerEvent<HTMLDivElement>, capture = true) {
    const current = gesture.current;
    if (!dimensions || !current.points.has(event.pointerId)) return;
    const { size, bounds } = dimensions;
    const rect = event.currentTarget.getBoundingClientRect();
    const wasTap = !current.moved && current.nativeTap;
    const next = movePhonePointers(current, event.pointerId, { x: event.clientX, y: event.clientY },
      view.current, Math.min(view.current.zoom, minimumZoom(size, bounds)), { x: rect.left, y: rect.top });
    if (next && wasTap && capture) event.currentTarget.setPointerCapture(event.pointerId);
    if (!next || (next.x === view.current.x && next.y === view.current.y && next.zoom === view.current.zoom)) return;
    closeOverview();
    publish(phoneScreenView(phoneWorldView(next, size), size, bounds));
  }

  function endPointer(event: ReactPointerEvent<HTMLDivElement>, cancelled = false) {
    const current = gesture.current;
    if (!current.points.has(event.pointerId)) return;
    if (!cancelled) movePointer(event, false);
    current.points.delete(event.pointerId);
    if (current.moved || !current.nativeTap) suppressClick.current = Date.now() + 450;
    if (current.points.size) return;
    if (current.moved) {
      if (!session.current?.returnView) rememberCurrentView();
    } else if (!cancelled && !current.nativeTap) {
      const rect = event.currentTarget.getBoundingClientRect();
      const tapped = current.node ?? (session.current?.returnView && phoneOverviewNodeAt(boxes, view.current, {
        x: event.clientX - rect.left, y: event.clientY - rect.top,
      }));
      if (tapped) focusNode(tapped);
    }
  }

  const stageProps: PhoneStageProps = enabled ? {
    "data-teamwork-phone-viewport": "",
    "data-teamwork-phone-overview": overview ? "" : undefined,
    "data-teamwork-phone-view-pending": bounds && !dimensions ? "" : undefined,
    onPointerDownCapture: onPointerDown,
    onPointerMove: movePointer,
    onPointerUp: endPointer,
    onPointerCancel: event => endPointer(event, true),
    onLostPointerCapture: event => {
      if (event.target === event.currentTarget) endPointer(event, true);
    },
    onClickCapture: event => {
      const current = gesture.current;
      if (event.detail !== 0 && (Date.now() < suppressClick.current || (current.moved && current.points.size))) {
        event.preventDefault();
        event.stopPropagation();
      } else if (event.target instanceof Element) {
        const node = event.target.closest<HTMLElement>(NODE);
        const action = event.target.closest(NATIVE_ACTION);
        if (node && (overview || !action || action.matches(".teamwork-node-identity"))) {
          event.preventDefault();
          event.stopPropagation();
          const id = node.dataset.teamworkPhoneNode ?? node.dataset.nodeId;
          if (id) focusNode(id);
        }
      }
    },
  } : {};

  const visibleNode = dimensions && nearestNode(boxes, phoneWorldView(viewport, dimensions.size));
  const controls: PhoneZoomState = {
    ready: !!dimensions,
    overview,
    zoom: viewport.zoom,
    stageHeight: stageSize.height,
    widthZoom: dimensions && fitWidth(dimensions.size, dimensions.bounds),
    minZoom: dimensions ? minimumZoom(dimensions.size, dimensions.bounds) : viewport.zoom,
    count: boxes.size,
    index: visibleNode ? [...boxes.keys()].indexOf(visibleNode) + 1 : 0,
    zoomTo,
    toggleOverview,
  };

  return { stageProps, controls, focus };
}

type PhoneZoomState = {
  ready: boolean;
  overview: boolean;
  zoom: number;
  stageHeight: number;
  widthZoom?: number;
  minZoom: number;
  count: number;
  index: number;
  zoomTo: (value: number | "fit") => void;
  toggleOverview: () => void;
};

type PhoneZoomLabels = {
  zoomIn: string;
  zoomOut: string;
  zoomLevel: string;
  fitWidth: string;
  overview: string;
  returnFromOverview: string;
  nodePosition: (index: number, count: number) => string;
  nodeCount: (count: number) => string;
};

export function PhoneZoomControls({
  ready, overview, zoom, stageHeight, widthZoom, minZoom, count, index, zoomTo, toggleOverview, labels,
}: PhoneZoomState & { labels: PhoneZoomLabels }) {
  const barRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const levelRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);

  const dismiss = () => {
    setMenuOpen(false);
    levelRef.current?.focus({ preventScroll: true });
  };
  useBackAction(menuRef, dismiss, 120);
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !barRef.current?.contains(event.target)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [menuOpen]);

  const choose = (value: number | "fit") => {
    dismiss();
    zoomTo(value);
  };

  const position = overview || !index ? labels.nodeCount(count) : labels.nodePosition(index, count);
  const OverviewIcon = overview ? Minimize2 : Maximize2;
  return (
    <div className="teamwork-phone-zoom" ref={barRef} onKeyDown={event => {
      if (menuOpen && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    }}>
      <span className="teamwork-phone-zoom__position">{position}</span>
      <div className="teamwork-phone-zoom__group">
        <button type="button" ref={levelRef} className="teamwork-phone-zoom__level" aria-label={`${labels.zoomLevel} ${percent(zoom)}`}
          aria-expanded={ready && menuOpen} aria-controls={ready && menuOpen ? menuId : undefined} disabled={!ready}
          onClick={() => setMenuOpen(open => !open)}>
          {percent(zoom)}
        </button>
        <button type="button" className="teamwork-phone-zoom__overview" aria-pressed={overview} disabled={!ready}
          aria-label={overview ? labels.returnFromOverview : labels.overview}
          onClick={() => { setMenuOpen(false); toggleOverview(); }}>
          <OverviewIcon size={16} aria-hidden="true" />
        </button>
        {ready && menuOpen && (
          <div ref={menuRef} id={menuId} className="teamwork-phone-zoom__presets"
            style={{ maxHeight: Math.min(282, Math.max(1, stageHeight - ZOOM_DOCK_TOP - 8)) }}>
            <div className="teamwork-phone-zoom__steps">
              <button type="button" aria-label={labels.zoomOut} disabled={zoom <= minZoom + 0.0001}
                onClick={() => zoomTo(Math.max(minZoom, zoom - ZOOM_STEP))}>
                <Minus size={17} aria-hidden="true" />
              </button>
              <span>{position}</span>
              <button type="button" aria-label={labels.zoomIn} disabled={zoom >= MAX_ZOOM - 0.0001}
                onClick={() => zoomTo(Math.min(MAX_ZOOM, zoom + ZOOM_STEP))}>
                <Plus size={17} aria-hidden="true" />
              </button>
            </div>
            <button type="button" aria-pressed={widthZoom !== undefined && Math.abs(zoom - widthZoom) < 0.001}
              onClick={() => choose("fit")}>{labels.fitWidth}</button>
            {PRESETS.map(preset => (
              <button type="button" key={preset} aria-pressed={Math.abs(zoom - preset) < 0.001}
                onClick={() => choose(preset)}>{percent(preset)}</button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
