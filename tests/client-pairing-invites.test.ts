import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { pairingLink, parsePairingLink } from "../client/src/pairing-link.js";
import { hostPairingLink } from "../src/host-cli/pairing.js";
import { pairingRequestIdSchema } from "../src/client-protocol/pairing-invites.js";
const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
const base = { v: 1 as const, kind: "connect" as const, hubPublicKey: key, routes: [{ name: "Direct" as const, url: "https://100.64.0.1:8788" }] };
const invite = randomBytes(32).toString("base64url");
describe("strict invitations with route-only legacy QR compatibility", () => {
  it("keeps v1 data byte-for-byte for legacy route repair while carrying a separate invitation", () => {
    const old = pairingLink(base), link = pairingLink({ ...base, invite });
    expect(new URL(link).searchParams.get("data")).toBe(new URL(old).searchParams.get("data"));
    // Old readers consume the v1 data field. The public registration endpoint,
    // independently tested, rejects requests that omit the invitation.
    expect(JSON.parse(new URL(link).searchParams.get("data")!)).toEqual(base);
    expect(parsePairingLink(link)).toEqual({ ...base, invite });
    expect(parsePairingLink(old)).toEqual(base);
    expect(parsePairingLink(hostPairingLink(key, base.routes, invite))).toEqual({ ...base, invite });
  });
  it("reads the same invitations and approvals when a WebView treats the custom authority as a path", () => {
    const NativeURL = URL;
    class OpaqueURL extends NativeURL {
      override get hostname() { return this.protocol === "tarocub:" ? "" : super.hostname; }
      override get pathname() { return this.protocol === "tarocub:" ? "//" + super.hostname + super.pathname : super.pathname; }
    }
    const route = { name: "Tailscale" as const, url: base.routes[0]!.url, certificateAuthority: "A".repeat(120) };
    const payloads = [
      base, { ...base, routes: [route], invite },
      { ...base, v: 2 as const, invite, routes: [route, { ...route, name: "Direct" as const, url: "https://desk.example.test" }] },
      { v: 1 as const, kind: "approve" as const, hubPublicKey: key, code: "01234567" },
    ];
    try {
      vi.stubGlobal("URL", OpaqueURL);
      for (const payload of payloads) {
        const link = pairingLink(payload);
        expect(parsePairingLink(link)).toEqual(payload);
        expect(parsePairingLink("  " + link.replace("tarocub:", "TAROCUB:") + "  ")).toEqual(payload);
      }
    } finally { vi.unstubAllGlobals(); }
  });
  it("requires the exact pairing endpoint without credentials, port, path or fragment", () => {
    const link = pairingLink({ ...base, invite });
    for (const target of ["", "other", "pair.test", "pair/", "pair/path", "user@pair", "pair:443", "pair?", "%70air"]) {
      expect(() => parsePairingLink(link.replace("//pair", "//" + target))).toThrow();
    }
    expect(() => parsePairingLink(link.replace("tarocub:", "https:"))).toThrow();
    expect(() => parsePairingLink(link + "#fragment")).toThrow();
    expect(() => parsePairingLink("tarocub://pair")).toThrow("配对信息不完整");
  });
  it("rejects ambiguous query parameters and invitation injection into approval codes", () => {
    const link = pairingLink({ ...base, invite });
    for (const bad of [link + "&invite=" + invite, link + "&data=%7B%7D", link + "&extra=x", link.replace(invite, "short"), link + "#fragment"]) expect(() => parsePairingLink(bad)).toThrow();
    const approval = pairingLink({ v: 1, kind: "approve", hubPublicKey: key, code: "12345678" });
    expect(parsePairingLink(approval)).toMatchObject({ kind: "approve", code: "12345678" });
    expect(() => parsePairingLink(approval + "&invite=" + invite)).toThrow();
    expect(() => hostPairingLink(key, base.routes, "")).toThrow();
    expect(pairingRequestIdSchema.safeParse(crypto.randomUUID()).success).toBe(false);
    expect(pairingRequestIdSchema.safeParse(randomBytes(32).toString("base64url")).success).toBe(true);
  });
});
