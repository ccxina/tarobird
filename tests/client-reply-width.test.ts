import { expect, it } from "vitest";
import {
  REPLY_READING_WIDTH,
  REPLY_WIDTH_ROOM,
  canOfferReplyWidth,
  hasReplyWidthRoom,
  isReplyWide,
  replyWidthAvailableWidth,
  replyWidthKey,
  setReplyWide,
} from "../client/src/reply-width.js";

it("keeps equal message IDs isolated by host, paired device and conversation", () => {
  const first = replyWidthKey("host-a", "device-a", "chat-a", "reply");
  const others = [
    replyWidthKey("host-b", "device-a", "chat-a", "reply"),
    replyWidthKey("host-a", "device-b", "chat-a", "reply"),
    replyWidthKey("host-a", "device-a", "chat-b", "reply"),
    replyWidthKey("host-a", "device-a", "chat-a", "next-reply"),
  ];
  try {
    setReplyWide(first, true);
    expect(isReplyWide(first)).toBe(true);
    for (const key of others) expect(isReplyWide(key)).toBe(false);
    setReplyWide(others[0]!, true);
    setReplyWide(first, false);
    expect(isReplyWide(first)).toBe(false);
    expect(isReplyWide(others[0]!)).toBe(true);
  } finally {
    for (const key of [first, ...others]) setReplyWide(key, false);
  }
});

it("measures usable chat pane width excluding padding and classic scrollbars", () => {
  expect(replyWidthAvailableWidth(1093, 1093, 24, 24)).toBe(1045);
  expect(replyWidthAvailableWidth(910, 895, 20, 20)).toBe(855);
  expect(replyWidthAvailableWidth(390, 390, 12, 12)).toBe(366);
  expect(replyWidthAvailableWidth(20, 20, 24, 24)).toBe(0);
});

it("bases reply-width eligibility on actual main-pane room, not device type", () => {
  expect(REPLY_WIDTH_ROOM).toBe(REPLY_READING_WIDTH + 96);
  // Narrow panes (portrait phone, iPad Split View, iPad portrait with sidebar open) have no extra room.
  for (const narrow of [0, 366, 656, 727, REPLY_WIDTH_ROOM - 1, Number.NaN]) {
    expect(hasReplyWidthRoom(narrow)).toBe(false);
    expect(canOfferReplyWidth(false, narrow)).toBe(false);
  }
  // Wide main panes (desktop, 13-inch iPad landscape, iPad portrait sidebar closed, large phone landscape) qualify.
  for (const wide of [REPLY_WIDTH_ROOM, 884, 976, 1045, 1318]) {
    expect(hasReplyWidthRoom(wide)).toBe(true);
    expect(canOfferReplyWidth(false, wide)).toBe(true);
  }
  // ADHD panes never offer per-reply widening regardless of width.
  expect(canOfferReplyWidth(true, 1318)).toBe(false);
});
