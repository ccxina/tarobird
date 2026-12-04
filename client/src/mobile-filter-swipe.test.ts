import { describe, expect, it } from 'vitest';
import {
  BOUNDARY_MAX_OFFSET_PX,
  MOBILE_INBOX_FILTERS,
  SYSTEM_BACK_EDGE_PX,
  adjacentMobileFilter,
  computeRecentVelocityX,
  computeSettleDurationMs,
  computeSwipeTrackOffset,
  isSystemBackEdge,
  mobileFilterDirection,
  resolveSwipeAxis,
  shouldCommitFilterSwipe,
} from './mobile-filter-swipe.js';

describe('mobile-filter-swipe', () => {
  it('follows the five-filter order and clamps at both ends without wrapping', () => {
    expect(MOBILE_INBOX_FILTERS).toEqual(['all', 'unread', 'attention', 'working', 'groups']);
    expect(adjacentMobileFilter('all', -1)).toBeNull();
    expect(adjacentMobileFilter('all', 1)).toBe('unread');
    expect(adjacentMobileFilter('unread', -1)).toBe('all');
    expect(adjacentMobileFilter('unread', 1)).toBe('attention');
    expect(adjacentMobileFilter('attention', -1)).toBe('unread');
    expect(adjacentMobileFilter('attention', 1)).toBe('working');
    expect(adjacentMobileFilter('working', -1)).toBe('attention');
    expect(adjacentMobileFilter('working', 1)).toBe('groups');
    expect(adjacentMobileFilter('groups', -1)).toBe('working');
    expect(adjacentMobileFilter('groups', 1)).toBeNull();
    expect(mobileFilterDirection('all', 'groups')).toBe(1);
    expect(mobileFilterDirection('groups', 'unread')).toBe(-1);
    expect(mobileFilterDirection('unread', 'unread')).toBe(0);
  });

  it('excludes both left and right system edge-back zones including safe-area insets', () => {
    expect(SYSTEM_BACK_EDGE_PX).toBeGreaterThan(24);
    expect(isSystemBackEdge(12, 390, 0, 0)).toBe(true);
    expect(isSystemBackEdge(28, 390, 0, 0)).toBe(true);
    expect(isSystemBackEdge(29, 390, 0, 0)).toBe(false);
    expect(isSystemBackEdge(361, 390, 0, 0)).toBe(false);
    expect(isSystemBackEdge(362, 390, 0, 0)).toBe(true);
    expect(isSystemBackEdge(382, 390, 0, 0)).toBe(true);
    // Landscape notch / home-indicator safe-area insets widen the guarded bands.
    expect(isSystemBackEdge(60, 844, 44, 44)).toBe(true);
    expect(isSystemBackEdge(73, 844, 44, 44)).toBe(false);
    expect(isSystemBackEdge(780, 844, 44, 44)).toBe(true);
    expect(isSystemBackEdge(770, 844, 44, 44)).toBe(false);
  });

  it('locks gesture axis cleanly between horizontal swipes and vertical scrolls', () => {
    expect(resolveSwipeAxis(6, 2)).toBe('undecided');
    expect(resolveSwipeAxis(11, 0)).toBe('undecided');
    expect(resolveSwipeAxis(-14, 4)).toBe('horizontal');
    expect(resolveSwipeAxis(16, 10)).toBe('horizontal');
    // Steep diagonal or vertical movement yields to vertical scroll.
    expect(resolveSwipeAxis(12, 12)).toBe('vertical');
    expect(resolveSwipeAxis(4, -9)).toBe('vertical');
    expect(resolveSwipeAxis(-9, 10)).toBe('vertical');
  });

  it('clamps active track drag within one page and applies soft resistance at boundaries', () => {
    expect(computeSwipeTrackOffset(-120, 390, true)).toBe(-120);
    expect(computeSwipeTrackOffset(-600, 390, true)).toBe(-390);
    expect(computeSwipeTrackOffset(500, 390, true)).toBe(390);

    const rightEdge = computeSwipeTrackOffset(-120, 390, false);
    expect(rightEdge).toBeLessThan(0);
    expect(Math.abs(rightEdge)).toBeLessThanOrEqual(BOUNDARY_MAX_OFFSET_PX);

    const leftEdge = computeSwipeTrackOffset(400, 390, false);
    expect(leftEdge).toBe(BOUNDARY_MAX_OFFSET_PX);
  });

  it('computes recent velocity safely and ignores sub-threshold synthetic timestamps', () => {
    expect(computeRecentVelocityX([{ x: 200, t: 10 }, { x: 150, t: 11 }])).toBe(0);
    expect(computeRecentVelocityX([{ x: 200, t: 100 }, { x: 150, t: 150 }])).toBeCloseTo(-1.0, 4);
    // Samples older than the trailing window do not dilute a recent direction reversal.
    expect(computeRecentVelocityX([
      { x: 300, t: 0 },
      { x: 150, t: 150 },
      { x: 210, t: 210 },
    ])).toBeCloseTo(1.0, 4);
  });

  it('commits deliberate drags and fast flicks, while rejecting short, cancelled, boundary, or reversed gestures', () => {
    // Deliberate distance drag -> commits.
    expect(shouldCommitFilterSwipe({ dx: -80, containerWidth: 390, velocityX: 0, hasAdjacentTarget: true, cancelled: false })).toBe(true);
    expect(shouldCommitFilterSwipe({ dx: 80, containerWidth: 390, velocityX: 0, hasAdjacentTarget: true, cancelled: false })).toBe(true);
    // Fast flick past minimum distance -> commits.
    expect(shouldCommitFilterSwipe({ dx: -36, containerWidth: 390, velocityX: -0.6, hasAdjacentTarget: true, cancelled: false })).toBe(true);
    expect(shouldCommitFilterSwipe({ dx: 36, containerWidth: 390, velocityX: 0.6, hasAdjacentTarget: true, cancelled: false })).toBe(true);
    // Short drag -> cancels.
    expect(shouldCommitFilterSwipe({ dx: -35, containerWidth: 390, velocityX: -0.1, hasAdjacentTarget: true, cancelled: false })).toBe(false);
    // Rapid reversal back toward origin -> cancels even if net displacement was large.
    expect(shouldCommitFilterSwipe({ dx: -85, containerWidth: 390, velocityX: 0.5, hasAdjacentTarget: true, cancelled: false })).toBe(false);
    // Cancelled pointer or missing boundary target -> never commits.
    expect(shouldCommitFilterSwipe({ dx: -150, containerWidth: 390, velocityX: -0.8, hasAdjacentTarget: true, cancelled: true })).toBe(false);
    expect(shouldCommitFilterSwipe({ dx: -150, containerWidth: 390, velocityX: -0.8, hasAdjacentTarget: false, cancelled: false })).toBe(false);

    expect(computeSettleDurationMs(0, 390)).toBe(135);
    expect(computeSettleDurationMs(390, 390)).toBe(230);
  });
});
