import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { addGlobalListener } from './global-event-hub.js';
import {
  VELOCITY_WINDOW_MS,
  adjacentMobileFilter,
  computeRecentVelocityX,
  computeSettleDurationMs,
  computeSwipeTrackOffset,
  isSystemBackEdge,
  mobileFilterDirection,
  prefersReducedMotion,
  readHorizontalSafeInsets,
  resolveSwipeAxis,
  shouldCommitFilterSwipe,
  type MobileInboxFilter,
  type SwipeAxis,
  type SwipeSample,
} from './mobile-filter-swipe.js';

type AdjacentSide = 'left' | 'right';

type PagerViewState =
  | { phase: 'idle' }
  | {
    phase: 'dragging';
    adjacentFilter: MobileInboxFilter | null;
    adjacentSide: AdjacentSide | null;
    scrollTop: number;
    viewportHeight: number;
  }
  | {
    phase: 'settling';
    mode: 'preview' | 'departing';
    adjacentFilter: MobileInboxFilter | null;
    adjacentSide: AdjacentSide | null;
    scrollTop: number;
    viewportHeight: number;
    startOffsetPx: number;
    fadeIn?: boolean;
    durationMs: number;
    direction: -1 | 0 | 1;
    id: number;
  };

function hasOpenOverlay(): boolean {
  // Avoid `:modal` (WebKit >= iOS 15.6; deployment target is iOS 15.0):
  // HTML `<dialog>` opened via `showModal()` or `show()` always sets `[open]`.
  return [...document.querySelectorAll('dialog[open]:not([role="group"]), [role="menu"], [aria-modal="true"]')]
    .some(node => node.getClientRects().length > 0 && !node.closest('[hidden],[inert]'));
}

function hasHorizontalScrollAncestor(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement) {
      const overflowX = getComputedStyle(node).overflowX;
      if ((overflowX === 'auto' || overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 1) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

type ActiveGesture = {
  pointerId: number;
  startX: number;
  startY: number;
  lastDx: number;
  lastOffsetPx: number;
  axis: SwipeAxis;
  width: number;
  scrollTop: number;
  viewportHeight: number;
  adjacentFilter: MobileInboxFilter | null;
  adjacentSide: AdjacentSide | null;
  samples: SwipeSample[];
};

export function MobileFilterSwipeViewport({
  filter,
  visible,
  disabled = false,
  resetKey,
  bodyRef,
  onSelectFilter,
  renderPane,
}: {
  filter: MobileInboxFilter;
  visible: boolean;
  disabled?: boolean;
  resetKey: string;
  bodyRef: RefObject<HTMLDivElement | null>;
  onSelectFilter: (next: MobileInboxFilter) => void;
  renderPane: (paneFilter: MobileInboxFilter, active: boolean) => ReactNode;
}) {
  const pagerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<PagerViewState>({ phase: 'idle' });
  const viewRef = useRef<PagerViewState>(view);
  viewRef.current = view;

  const filterRef = useRef(filter);
  const prevFilterRef = useRef(filter);
  const animSeqRef = useRef(0);
  const settleTimerRef = useRef<number | undefined>(undefined);
  const swipeCommittedFilterRef = useRef<MobileInboxFilter | null>(null);
  const gestureRef = useRef<ActiveGesture | null>(null);
  const suppressClickUntilRef = useRef(0);
  const activeTouchIdsRef = useRef(new Set<number>());
  const multiTouchBlockedRef = useRef(false);
  const onSelectFilterRef = useRef(onSelectFilter);
  onSelectFilterRef.current = onSelectFilter;

  const clearSettleTimer = () => {
    if (settleTimerRef.current !== undefined) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
  };

  const resetVisualsImmediately = () => {
    clearSettleTimer();
    const track = trackRef.current;
    if (track) {
      track.style.transition = '';
      track.style.transform = '';
      track.style.opacity = '';
    }
    setView(current => (current.phase === 'idle' ? current : { phase: 'idle' }));
  };

  const abandonActiveGesture = (clearPointers = false) => {
    const active = gestureRef.current;
    gestureRef.current = null;
    if (active?.axis === 'horizontal') {
      suppressClickUntilRef.current = Date.now() + 500;
    }
    if (clearPointers) {
      activeTouchIdsRef.current.clear();
      multiTouchBlockedRef.current = false;
    }
  };

  const prevResetKeyRef = useRef(resetKey);

  // Synchronously abandon any active touch gesture and reset visuals when the
  // surface hides, disables, or list scope/search changes so an old drag can
  // never continue moving or commit on the new list.
  useLayoutEffect(() => {
    const scopeChanged = prevResetKeyRef.current !== resetKey;
    prevResetKeyRef.current = resetKey;
    if (!visible || disabled || scopeChanged) {
      abandonActiveGesture(!visible || disabled);
      resetVisualsImmediately();
    }
  }, [visible, disabled, resetKey]);

  useEffect(() => () => { clearSettleTimer(); }, []);

  // Trigger a crisp single-pane directional slide when `filter` changes via chip tap
  // (keeps zero departing pane mounted so immediate clicks/assertions never collide).
  useLayoutEffect(() => {
    const previous = prevFilterRef.current;
    prevFilterRef.current = filter;
    filterRef.current = filter;
    if (previous === filter) return;
    if (swipeCommittedFilterRef.current === filter) {
      swipeCommittedFilterRef.current = null;
      return;
    }
    swipeCommittedFilterRef.current = null;
    abandonActiveGesture(false);
    if (!visible || disabled || prefersReducedMotion()) {
      resetVisualsImmediately();
      return;
    }
    const width = pagerRef.current?.clientWidth || bodyRef.current?.clientWidth || 0;
    const direction = mobileFilterDirection(previous, filter);
    if (width <= 0 || direction === 0) {
      resetVisualsImmediately();
      return;
    }
    clearSettleTimer();
    const id = ++animSeqRef.current;
    setView({
      phase: 'settling',
      mode: 'departing',
      adjacentFilter: null,
      adjacentSide: null,
      scrollTop: 0,
      viewportHeight: 0,
      startOffsetPx: direction * Math.min(48, Math.round(width * 0.14)),
      fadeIn: true,
      durationMs: 180,
      direction,
      id,
    });
  }, [filter, visible, disabled, bodyRef]);

  // Run the CSS transform transition whenever entering a `settling` phase.
  useLayoutEffect(() => {
    if (view.phase !== 'settling') return;
    const track = trackRef.current;
    if (!track || prefersReducedMotion()) {
      resetVisualsImmediately();
      return;
    }
    clearSettleTimer();
    const activeId = view.id;
    const finish = () => {
      clearSettleTimer();
      const node = trackRef.current;
      if (node) {
        node.style.transition = '';
        node.style.transform = '';
        node.style.opacity = '';
      }
      setView(current => (current.phase === 'settling' && current.id === activeId ? { phase: 'idle' } : current));
    };
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === track && event.propertyName === 'transform') {
        finish();
      }
    };
    track.addEventListener('transitionend', onTransitionEnd);
    track.style.transition = 'none';
    track.style.transform = `translate3d(${view.startOffsetPx}px, 0, 0)`;
    track.style.opacity = view.fadeIn ? '0.78' : '';
    // Flush initial transform synchronously before the browser paints so the
    // transition starts seamlessly from the exact finger/page offset.
    void track.offsetWidth;
    track.style.transition = view.fadeIn
      ? `transform ${view.durationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${view.durationMs}ms ease-out`
      : `transform ${view.durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
    track.style.transform = 'translate3d(0px, 0, 0)';
    if (view.fadeIn) track.style.opacity = '1';
    settleTimerRef.current = window.setTimeout(finish, view.durationMs + 80);
    return () => {
      track.removeEventListener('transitionend', onTransitionEnd);
      clearSettleTimer();
    };
  }, [view.phase === 'settling' ? view.id : 0]);

  // Touch horizontal swipe gesture recognizer.
  useEffect(() => {
    if (!visible || disabled) return;
    const pager = pagerRef.current;
    if (!pager) return;

    const nowOf = (event: { timeStamp?: number }) => (typeof event.timeStamp === 'number' && event.timeStamp > 0 ? event.timeStamp : performance.now());

    const pushSample = (g: ActiveGesture, x: number, t: number) => {
      g.samples.push({ x, t });
      while (g.samples.length > 2 && t - g.samples[0]!.t > VELOCITY_WINDOW_MS) {
        g.samples.shift();
      }
    };

    const finishGesture = (cancelled: boolean, releaseX?: number, releaseT?: number) => {
      const active = gestureRef.current;
      gestureRef.current = null;
      if (!active) return;

      if (active.axis !== 'horizontal') return;
      suppressClickUntilRef.current = Date.now() + 500;

      if (releaseX !== undefined && releaseT !== undefined) {
        pushSample(active, releaseX, releaseT);
        active.lastDx = releaseX - active.startX;
      }

      const overlayOpen = hasOpenOverlay();
      const effectiveCancelled = cancelled || overlayOpen;
      const reduced = prefersReducedMotion();
      const currentFilter = filterRef.current;
      const width = active.width || pager.clientWidth || bodyRef.current?.clientWidth || 0;
      const direction: -1 | 1 | 0 = active.lastDx < 0 ? 1 : active.lastDx > 0 ? -1 : 0;
      const targetFilter = direction !== 0 ? adjacentMobileFilter(currentFilter, direction) : null;
      const velocityX = computeRecentVelocityX(active.samples);

      const commit = !effectiveCancelled
        && targetFilter !== null
        && shouldCommitFilterSwipe({
          dx: active.lastDx,
          containerWidth: width,
          velocityX,
          hasAdjacentTarget: true,
          cancelled: false,
        });

      if (commit && targetFilter) {
        if (reduced) {
          resetVisualsImmediately();
          swipeCommittedFilterRef.current = targetFilter;
          onSelectFilterRef.current(targetFilter);
          return;
        }
        const clampedDx = computeSwipeTrackOffset(active.lastDx, width, true);
        // Incoming pane was at `direction * width + clampedDx`. After swapping `filter`
        // to `targetFilter` (slot 0), starting the track at that exact pixel continues
        // seamlessly to `0px` with zero jump.
        const startOffsetPx = direction * width + clampedDx;
        const durationMs = computeSettleDurationMs(startOffsetPx, width);
        const id = ++animSeqRef.current;
        clearSettleTimer();
        swipeCommittedFilterRef.current = targetFilter;
        setView({
          phase: 'settling',
          mode: 'departing',
          adjacentFilter: currentFilter,
          adjacentSide: direction > 0 ? 'left' : 'right',
          scrollTop: active.scrollTop,
          viewportHeight: active.viewportHeight,
          startOffsetPx,
          durationMs,
          direction: direction as -1 | 1,
          id,
        });
        onSelectFilterRef.current(targetFilter);
        return;
      }

      // Cancelled, short, overlay-interrupted, or outward boundary drag -> restore the original view cleanly.
      const offsetPx = active.lastOffsetPx;
      if (reduced || overlayOpen || Math.abs(offsetPx) < 1) {
        resetVisualsImmediately();
        return;
      }
      const durationMs = computeSettleDurationMs(offsetPx, Math.max(width, 1));
      const id = ++animSeqRef.current;
      clearSettleTimer();
      setView({
        phase: 'settling',
        mode: 'preview',
        adjacentFilter: active.adjacentFilter,
        adjacentSide: active.adjacentSide,
        scrollTop: active.scrollTop,
        viewportHeight: active.viewportHeight,
        startOffsetPx: offsetPx,
        durationMs,
        direction: 0,
        id,
      });
    };

    const onPointerDown = (event: PointerEvent) => {
      // A fresh press always belongs to a new interaction, never a delayed
      // synthetic click from an earlier horizontal swipe. Also finish any
      // in-flight settle transition so tapping/clicking a row or starting a
      // rapid follow-up swipe lands cleanly on stationary rows.
      if (event.isPrimary) {
        suppressClickUntilRef.current = 0;
        if (viewRef.current.phase === 'settling' && pager.contains(event.target as Node | null)) {
          resetVisualsImmediately();
        }
      }
      if (event.pointerType !== 'touch') return;
      if (event.isPrimary) {
        // A primary touch starts a fresh contact sequence; clear any stale pointer IDs.
        activeTouchIdsRef.current.clear();
        multiTouchBlockedRef.current = false;
      }
      activeTouchIdsRef.current.add(event.pointerId);
      // Multi-touch (including pinch-zoom) cancels any active swipe cleanly and stays
      // blocked until all fingers lift.
      if (!event.isPrimary || activeTouchIdsRef.current.size > 1 || multiTouchBlockedRef.current || gestureRef.current) {
        multiTouchBlockedRef.current = true;
        finishGesture(true);
        return;
      }
      if (event.button !== 0 || hasOpenOverlay()) return;
      if (!pager.contains(event.target as Node | null)) return;
      if (hasHorizontalScrollAncestor(event.target, pager)) return;

      const viewportWidth = window.innerWidth || document.documentElement.clientWidth || pager.clientWidth;
      const safe = readHorizontalSafeInsets(pager);
      if (isSystemBackEdge(event.clientX, viewportWidth, safe.left, safe.right)) return;

      const width = pager.clientWidth || bodyRef.current?.clientWidth || viewportWidth;
      const scrollTop = bodyRef.current?.scrollTop ?? 0;
      const viewportHeight = bodyRef.current?.clientHeight || pager.clientHeight || 0;
      const t = nowOf(event);
      gestureRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastDx: 0,
        lastOffsetPx: 0,
        axis: 'undecided',
        width,
        scrollTop,
        viewportHeight,
        adjacentFilter: null,
        adjacentSide: null,
        samples: [{ x: event.clientX, t }],
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      const active = gestureRef.current;
      if (!active || event.pointerId !== active.pointerId) return;
      if (multiTouchBlockedRef.current || activeTouchIdsRef.current.size > 1 || hasOpenOverlay()) {
        finishGesture(true);
        return;
      }
      const currentScrollTop = bodyRef.current?.scrollTop ?? active.scrollTop;
      if (active.axis === 'undecided' && Math.abs(currentScrollTop - active.scrollTop) > 4) {
        active.axis = 'vertical';
        return;
      }
      const dx = event.clientX - active.startX;
      const dy = event.clientY - active.startY;
      const t = nowOf(event);

      if (active.axis === 'undecided') {
        const nextAxis = resolveSwipeAxis(dx, dy);
        if (nextAxis === 'undecided') return;
        active.axis = nextAxis;
        if (nextAxis === 'vertical') {
          return;
        }
        suppressClickUntilRef.current = Infinity;
      }
      if (active.axis !== 'horizontal') return;

      active.lastDx = dx;
      pushSample(active, event.clientX, t);

      const direction: -1 | 1 | 0 = dx < 0 ? 1 : dx > 0 ? -1 : 0;
      const reduced = prefersReducedMotion();
      const nextAdjacent = !reduced && direction !== 0 ? adjacentMobileFilter(filterRef.current, direction) : null;
      const nextSide: AdjacentSide | null = nextAdjacent ? (direction > 0 ? 'right' : 'left') : null;
      const offsetPx = reduced ? 0 : computeSwipeTrackOffset(dx, active.width, nextAdjacent !== null);
      active.lastOffsetPx = offsetPx;

      const track = trackRef.current;
      if (track) {
        track.style.transition = 'none';
        track.style.transform = reduced ? '' : `translate3d(${offsetPx}px, 0, 0)`;
      }

      if (
        !reduced
        && (
          viewRef.current.phase !== 'dragging'
          || active.adjacentFilter !== nextAdjacent
          || active.adjacentSide !== nextSide
        )
      ) {
        active.adjacentFilter = nextAdjacent;
        active.adjacentSide = nextSide;
        setView({
          phase: 'dragging',
          adjacentFilter: nextAdjacent,
          adjacentSide: nextSide,
          scrollTop: active.scrollTop,
          viewportHeight: active.viewportHeight,
        });
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        activeTouchIdsRef.current.delete(event.pointerId);
        if (activeTouchIdsRef.current.size === 0) multiTouchBlockedRef.current = false;
      }
      if (!gestureRef.current || event.pointerId !== gestureRef.current.pointerId) return;
      finishGesture(hasOpenOverlay(), event.clientX, nowOf(event));
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        activeTouchIdsRef.current.delete(event.pointerId);
        if (activeTouchIdsRef.current.size === 0) multiTouchBlockedRef.current = false;
      }
      if (!gestureRef.current || event.pointerId !== gestureRef.current.pointerId) return;
      finishGesture(true);
    };

    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length > 1) {
        multiTouchBlockedRef.current = true;
        if (gestureRef.current) finishGesture(true);
        return;
      }
      if (gestureRef.current?.axis === 'horizontal' && event.cancelable) {
        event.preventDefault();
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      if (Date.now() < suppressClickUntilRef.current && pager.contains(event.target as Node | null)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressClickUntilRef.current = 0;
      }
    };

    const onInterrupt = () => {
      activeTouchIdsRef.current.clear();
      multiTouchBlockedRef.current = false;
      if (gestureRef.current) finishGesture(true);
    };

    const onNativeBack = () => {
      if (gestureRef.current) finishGesture(true);
    };

    const onFocusIn = () => {
      if (gestureRef.current && hasOpenOverlay()) finishGesture(true);
    };

    pager.addEventListener('touchmove', onTouchMove, { passive: false });
    const cleanups = [
      addGlobalListener(document, 'pointerdown', onPointerDown, { capture: true }),
      addGlobalListener(document, 'pointermove', onPointerMove, { capture: true }),
      addGlobalListener(document, 'pointerup', onPointerUp, { capture: true }),
      addGlobalListener(document, 'pointercancel', onPointerCancel, { capture: true }),
      addGlobalListener(document, 'click', onClickCapture, { capture: true }),
      addGlobalListener(document, 'focusin', onFocusIn, { capture: true }),
      addGlobalListener(window, 'blur', onInterrupt),
      addGlobalListener(document, 'visibilitychange', onInterrupt),
      addGlobalListener(window, 'tarocub-native-back', onNativeBack, { capture: true }),
    ];

    return () => {
      pager.removeEventListener('touchmove', onTouchMove);
      if (gestureRef.current) {
        abandonActiveGesture(true);
        resetVisualsImmediately();
      } else {
        activeTouchIdsRef.current.clear();
        multiTouchBlockedRef.current = false;
      }
      for (const cleanup of cleanups) cleanup();
    };
  }, [visible, disabled, bodyRef]);

  const pagerHeight = pagerRef.current?.clientHeight ?? 0;
  const adjacent = view.phase !== 'idle' && view.adjacentFilter && view.adjacentSide
    ? {
      filter: view.adjacentFilter,
      side: view.adjacentSide,
      mode: view.phase === 'settling' ? view.mode : 'preview' as const,
      scrollTop: view.scrollTop,
      viewportHeight: view.viewportHeight,
      height: view.phase === 'settling' && view.mode === 'departing'
        ? view.viewportHeight
        : pagerHeight > view.scrollTop
          ? Math.min(view.viewportHeight || pagerHeight, pagerHeight - view.scrollTop)
          : view.viewportHeight,
    }
    : null;

  return (
    <div
      ref={pagerRef}
      className="mh-filter-pager"
      data-filter={filter}
      data-swipe-phase={view.phase}
      data-swipe-direction={view.phase === 'settling' ? String(view.direction) : undefined}
    >
      <div ref={trackRef} className="mh-filter-track">
        <div className="mh-filter-pane" data-role="current" data-filter={filter}>
          {renderPane(filter, true)}
        </div>
        {adjacent && (
          <div
            className="mh-filter-pane"
            data-role="adjacent"
            data-adjacent-mode={adjacent.mode}
            data-side={adjacent.side}
            data-filter={adjacent.filter}
            aria-hidden="true"
            inert={true}
            style={{
              top: adjacent.mode === 'preview' ? `${adjacent.scrollTop}px` : '0px',
              ...(adjacent.height > 0 ? { height: `${adjacent.height}px` } : {}),
            }}
          >
            <div
              className="mh-filter-pane-scroll"
              style={adjacent.mode === 'departing' && adjacent.scrollTop > 0 ? { transform: `translateY(${-adjacent.scrollTop}px)` } : undefined}
            >
              {renderPane(adjacent.filter, false)}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
