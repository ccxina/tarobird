/** Shared order for the phone filter buttons and swipe pager. */
// 群组 is not a separate filter (owner, 2026-12-05: 「不要列群组，桌面也没单独拿出来」); groups stay in 全部.
export const MOBILE_INBOX_FILTERS = ['all', 'unread', 'attention', 'working'] as const;
export type MobileInboxFilter = typeof MOBILE_INBOX_FILTERS[number];

/** Strictly wider than iOS KeyboardInsetGeometry.isBackEdge (24pt) and covers
 * Android left/right system gesture navigation edges. */
export const SYSTEM_BACK_EDGE_PX = 28;
export const HORIZONTAL_SWIPE_LOCK_PX = 12;
export const VERTICAL_SCROLL_LOCK_PX = 8;
export const HORIZONTAL_AXIS_DOMINANCE = 1.25;
export const BOUNDARY_RESISTANCE_FACTOR = 0.22;
export const BOUNDARY_MAX_OFFSET_PX = 36;
export const FLICK_MIN_DISTANCE_PX = 28;
export const FLICK_VELOCITY_PX_PER_MS = 0.42;
export const REVERSE_CANCEL_VELOCITY_PX_PER_MS = 0.25;
export const VELOCITY_WINDOW_MS = 100;
export const VELOCITY_MIN_DURATION_MS = 12;

export type SwipeAxis = 'undecided' | 'horizontal' | 'vertical';

export function filterIndex(filter: MobileInboxFilter): number {
  const index = MOBILE_INBOX_FILTERS.indexOf(filter);
  return index >= 0 ? index : 0;
}

/** Returns the adjacent filter in the given horizontal direction (+1 = swipe left -> next, -1 = swipe right -> previous). */
export function adjacentMobileFilter(filter: MobileInboxFilter, direction: -1 | 1): MobileInboxFilter | null {
  const next = filterIndex(filter) + direction;
  return next >= 0 && next < MOBILE_INBOX_FILTERS.length ? MOBILE_INBOX_FILTERS[next]! : null;
}

export function mobileFilterDirection(from: MobileInboxFilter, to: MobileInboxFilter): -1 | 0 | 1 {
  const delta = filterIndex(to) - filterIndex(from);
  return delta > 0 ? 1 : delta < 0 ? -1 : 0;
}

/** Excludes both left and right system edge-back zones (including horizontal safe-area insets). */
export function isSystemBackEdge(clientX: number, viewportWidth: number, safeLeft = 0, safeRight = 0): boolean {
  if (!Number.isFinite(clientX) || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return true;
  const left = Math.max(0, Number.isFinite(safeLeft) ? safeLeft : 0);
  const right = Math.max(0, Number.isFinite(safeRight) ? safeRight : 0);
  return clientX <= left + SYSTEM_BACK_EDGE_PX || clientX >= viewportWidth - right - SYSTEM_BACK_EDGE_PX;
}

function parseCssPixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function readHorizontalSafeInsets(
  element?: HTMLElement | null,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): { left: number; right: number } {
  if (typeof getComputedStyle !== 'function') return { left: 0, right: 0 };
  let left = 0;
  let right = 0;
  if (element) {
    // Length properties resolve `env(safe-area-inset-*)` to concrete px values,
    // whereas custom properties remain raw token strings.
    const pagerStyles = getComputedStyle(element);
    left = parseCssPixels(pagerStyles.scrollMarginLeft);
    right = parseCssPixels(pagerStyles.scrollMarginRight);
  }
  if (doc?.documentElement) {
    const rootStyles = getComputedStyle(doc.documentElement);
    left = Math.max(left, parseCssPixels(rootStyles.getPropertyValue('--app-safe-left')));
    right = Math.max(right, parseCssPixels(rootStyles.getPropertyValue('--app-safe-right')));
  }
  return { left, right };
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Locks a touch gesture to horizontal filter swipe or native vertical scroll. */
export function resolveSwipeAxis(dx: number, dy: number): SwipeAxis {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX >= HORIZONTAL_SWIPE_LOCK_PX && absX > absY * HORIZONTAL_AXIS_DOMINANCE) return 'horizontal';
  if (absY >= VERTICAL_SCROLL_LOCK_PX && absY >= absX) return 'vertical';
  return 'undecided';
}

/** Computes visual track translation in px during an active horizontal drag.
 * Clamps within one page width when an adjacent filter exists and applies
 * soft boundary resistance at either end of the filter strip. */
export function computeSwipeTrackOffset(rawDx: number, containerWidth: number, hasAdjacentTarget: boolean): number {
  if (!Number.isFinite(rawDx) || !Number.isFinite(containerWidth) || containerWidth <= 0 || rawDx === 0) return 0;
  if (hasAdjacentTarget) {
    return Math.max(-containerWidth, Math.min(containerWidth, rawDx));
  }
  return Math.sign(rawDx) * Math.min(BOUNDARY_MAX_OFFSET_PX, Math.abs(rawDx) * BOUNDARY_RESISTANCE_FACTOR);
}

export interface SwipeSample {
  x: number;
  t: number;
}

/** Computes recent horizontal velocity in px/ms (+ right, - left). Returns 0 if elapsed time is too short. */
export function computeRecentVelocityX(samples: readonly SwipeSample[]): number {
  if (samples.length < 2) return 0;
  const latest = samples[samples.length - 1]!;
  let oldest = samples[0]!;
  for (let i = samples.length - 2; i >= 0; i--) {
    const candidate = samples[i]!;
    if (latest.t - candidate.t <= VELOCITY_WINDOW_MS) {
      oldest = candidate;
    } else {
      break;
    }
  }
  const dt = latest.t - oldest.t;
  if (!Number.isFinite(dt) || dt < VELOCITY_MIN_DURATION_MS) return 0;
  return (latest.x - oldest.x) / dt;
}

export function swipeCommitThresholdPx(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 72;
  return Math.min(72, Math.max(44, containerWidth * 0.2));
}

export function shouldCommitFilterSwipe(input: {
  dx: number;
  containerWidth: number;
  velocityX: number;
  hasAdjacentTarget: boolean;
  cancelled: boolean;
}): boolean {
  const { dx, containerWidth, velocityX, hasAdjacentTarget, cancelled } = input;
  if (cancelled || !hasAdjacentTarget || !Number.isFinite(dx) || !Number.isFinite(containerWidth) || containerWidth <= 0 || dx === 0) {
    return false;
  }
  const progress = Math.abs(dx);
  // Positive velocity toward the indicated swipe target (left swipe -> negative velocityX).
  const velocityTowardTarget = dx < 0 ? -velocityX : velocityX;
  if (Number.isFinite(velocityTowardTarget) && velocityTowardTarget < -REVERSE_CANCEL_VELOCITY_PX_PER_MS) {
    return false;
  }
  if (progress >= swipeCommitThresholdPx(containerWidth)) return true;
  if (progress >= FLICK_MIN_DISTANCE_PX && Number.isFinite(velocityTowardTarget) && velocityTowardTarget >= FLICK_VELOCITY_PX_PER_MS) {
    return true;
  }
  return false;
}

export function computeSettleDurationMs(remainingPx: number, containerWidth: number): number {
  if (!Number.isFinite(remainingPx) || !Number.isFinite(containerWidth) || containerWidth <= 0) return 200;
  const ratio = Math.min(1, Math.max(0, Math.abs(remainingPx) / containerWidth));
  return Math.round(135 + ratio * 95);
}
