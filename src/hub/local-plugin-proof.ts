import {
  LOCAL_PLUGIN_TRUSTED_PURPOSE,
  localPluginProofSchema,
  parseLocalPluginManifestJson,
} from "../client-protocol/local-plugin-package.js";
import { verifyMinisignSignature } from "./minisign.js";

export function verifyLocalPluginProof(manifestJson: string, signature: string, publicKey: string) {
  const proof = localPluginProofSchema.parse({ manifestJson, signature });
  const verified = verifyMinisignSignature({
    data: new TextEncoder().encode(proof.manifestJson),
    encodedSignature: proof.signature,
    encodedPublicKey: publicKey,
    requiredTrustedFields: { purpose: LOCAL_PLUGIN_TRUSTED_PURPOSE },
  });
  if (verified.trustedFields.has("version") || verified.trustedFields.has("catalog")) {
    throw new Error("local_plugin_untrusted");
  }
  const manifest = parseLocalPluginManifestJson(proof.manifestJson);
  if (!manifest.official) throw new Error("local_plugin_untrusted");
  return manifest;
}
