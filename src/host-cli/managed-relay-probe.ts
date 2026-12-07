import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { z } from "zod";

const healthBody = z.object({ ok: z.literal(true), publicKey: z.string() });

/** Checks the public ingress, the local business certificate and the original
 * Hub identity through the same TLS path used by a paired device. */
export function probeManagedRelay(origin: URL, publicKey: string, fingerprint?: string, ca?: string, signal?: AbortSignal) {
  return new Promise<{ fingerprint256: string; expiresAt: string }>((resolve, reject) => {
    const deadline = AbortSignal.timeout(8_000);
    let certificate: { fingerprint256: string; expiresAt: string } | undefined;
    const probe = request(new URL("/health", origin), {
      agent: false, ca, rejectUnauthorized: true, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { Accept: "application/json" },
      checkServerIdentity: (host, cert) => {
        const error = checkServerIdentity(host, cert);
        if (error) return error;
        if (fingerprint !== undefined && cert.fingerprint256 !== fingerprint) {
          return new Error("managed_relay_probe_certificate_mismatch");
        }
        const expiry = Date.parse(cert.valid_to);
        if (!Number.isFinite(expiry)) return new Error("managed_relay_probe_certificate_invalid_expiry");
        certificate = { fingerprint256: cert.fingerprint256, expiresAt: new Date(expiry).toISOString() };
        return undefined;
      },
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error("managed_relay_probe_unavailable"));
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 4096) response.destroy(new Error("managed_relay_probe_response_too_large"));
        else chunks.push(chunk);
      });
      response.once("end", () => {
        try {
          const result = healthBody.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          if (result.publicKey !== publicKey) throw new Error("managed_relay_probe_identity_mismatch");
          if (!certificate) throw new Error("managed_relay_probe_certificate_missing");
          resolve(certificate);
        } catch (error) {
          reject(error);
        }
      });
    });
    probe.once("error", reject);
    probe.end();
  });
}
