import { z } from "zod";

// Self-contained (zod only) so index.ts, pairing-invites.ts and
// private-network.ts can all import it without an import cycle.

/** Device platforms that every released Host and App parse (a strict enum
 * there). Anything sent to a Hub, a peer Hub or into a network manifest uses
 * one of these, so a newer device never breaks an older Host or App. */
export const RELEASED_DEVICE_PLATFORMS = ["web", "macos", "windows", "ios", "android"] as const;
export type ReleasedDevicePlatform = (typeof RELEASED_DEVICE_PLATFORMS)[number];

/** The released value closest to a local platform. Linux maps to "web", which
 * is what the Linux host CLI has always reported; unknown values do the same. */
export function wireDevicePlatform(platform: string | undefined): ReleasedDevicePlatform {
  return (RELEASED_DEVICE_PLATFORMS as readonly string[]).includes(platform ?? "") ? platform as ReleasedDevicePlatform : "web";
}

/** Received device platform: a released value, "linux", or a later short
 * token, kept unchanged (it may be covered by a signature). A label only. */
export const devicePlatformSchema = z.string().min(1).max(32).regex(/^[a-z][a-z0-9_-]*$/);
