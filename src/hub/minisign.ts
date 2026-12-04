import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

export const MAX_MINISIGN_SIGNATURE_BYTES = 4096;

export type ParsedMinisignPublicKey = {
  keyId: Buffer;
  keyIdHex: string;
  key: KeyObject;
};

export type VerifiedMinisignSignature = {
  algorithm: "Ed" | "ED";
  keyIdHex: string;
  trustedComment: string;
  trustedFields: ReadonlyMap<string, readonly string[]>;
};

function decodeStrictBase64(value: string, errorCode: string): Buffer {
  if (
    typeof value !== "string"
    || !value
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error(errorCode);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new Error(errorCode);
  }
  return bytes;
}

function decodeStrictUtf8(bytes: Buffer, errorCode: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(errorCode);
  }
}

/** Validates and parses a Tauri/desktop-updater base64-encoded minisign public key file.
 * Format matches `client/scripts/desktop-update-manifest.mjs` and `src-desktop-updater/src/signature.rs`. */
export function parseMinisignPublicKey(encodedPublicKey: string): ParsedMinisignPublicKey {
  const trimmed = encodedPublicKey.trim();
  if (!trimmed || trimmed.length > MAX_MINISIGN_SIGNATURE_BYTES) {
    throw new Error("catalog_public_key_invalid");
  }
  const keyText = (
    trimmed.startsWith("untrusted comment:")
      ? trimmed
      : decodeStrictUtf8(decodeStrictBase64(trimmed, "catalog_public_key_invalid"), "catalog_public_key_invalid").trim()
  );
  const keyLines = keyText.split(/\r?\n/);
  if (keyLines.length !== 2 || !keyLines[0]!.startsWith("untrusted comment:")) {
    throw new Error("catalog_public_key_invalid");
  }
  const keyBytes = decodeStrictBase64(keyLines[1]!, "catalog_public_key_invalid");
  if (keyBytes.length !== 42 || keyBytes.subarray(0, 2).toString("ascii") !== "Ed") {
    throw new Error("catalog_public_key_invalid");
  }
  const keyId = Buffer.from(keyBytes.subarray(2, 10));
  const rawPublicKey = keyBytes.subarray(10);
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawPublicKey]),
    format: "der",
    type: "spki",
  });
  return {
    keyId,
    keyIdHex: keyId.toString("hex"),
    key,
  };
}

/** Verifies a base64-encoded minisign signature (both `ED` prehashed BLAKE2b-512
 * and legacy `Ed`) plus the global signature binding `trusted comment`.
 * Trusted comment fields are parsed and checked ONLY after both Ed25519
 * signatures succeed. */
export function verifyMinisignSignature(options: {
  data: Uint8Array | Buffer;
  encodedSignature: string;
  encodedPublicKey: string;
  requiredTrustedFields?: Readonly<Record<string, string>>;
}): VerifiedMinisignSignature {
  const parsedKey = parseMinisignPublicKey(options.encodedPublicKey);
  const sigTrimmed = options.encodedSignature.trim();
  if (!sigTrimmed || sigTrimmed.length > MAX_MINISIGN_SIGNATURE_BYTES) {
    throw new Error("catalog_signature_invalid");
  }
  const sigText = (
    sigTrimmed.startsWith("untrusted comment:")
      ? sigTrimmed
      : decodeStrictUtf8(decodeStrictBase64(sigTrimmed, "catalog_signature_invalid"), "catalog_signature_invalid")
  );
  const lines = sigText.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (
    lines.length !== 4
    || !lines[0]!.startsWith("untrusted comment:")
    || !lines[2]!.startsWith("trusted comment: ")
  ) {
    throw new Error("catalog_signature_invalid");
  }

  const signatureBytes = decodeStrictBase64(lines[1]!, "catalog_signature_invalid");
  const globalSignature = decodeStrictBase64(lines[3]!, "catalog_signature_invalid");
  const algorithm = signatureBytes.subarray(0, 2).toString("ascii");
  if (
    signatureBytes.length !== 74
    || globalSignature.length !== 64
    || (algorithm !== "Ed" && algorithm !== "ED")
  ) {
    throw new Error("catalog_signature_invalid");
  }
  if (!signatureBytes.subarray(2, 10).equals(parsedKey.keyId)) {
    throw new Error("catalog_signature_invalid");
  }

  const rawSignature = signatureBytes.subarray(10);
  const trustedComment = lines[2]!.slice("trusted comment: ".length);
  const dataBuffer = Buffer.isBuffer(options.data)
    ? options.data
    : Buffer.from(options.data.buffer, options.data.byteOffset, options.data.byteLength);

  // Minisign ED signs BLAKE2b-512(data); Ed signs raw data.
  // The global signature covers rawSignature || trustedComment without packet header.
  const message = algorithm === "ED"
    ? createHash("blake2b512").update(dataBuffer).digest()
    : dataBuffer;
  if (!verify(null, message, parsedKey.key, rawSignature)) {
    throw new Error("catalog_signature_invalid");
  }
  if (!verify(null, Buffer.concat([rawSignature, Buffer.from(trustedComment, "utf8")]), parsedKey.key, globalSignature)) {
    throw new Error("catalog_signature_invalid");
  }

  // Parse trusted comment fields ONLY after cryptographic verification succeeded.
  const fields = new Map<string, string[]>();
  for (const token of trustedComment.split("\t")) {
    const colon = token.indexOf(":");
    if (colon <= 0) continue;
    const fieldName = token.slice(0, colon);
    const fieldValue = token.slice(colon + 1);
    const list = fields.get(fieldName);
    if (list) list.push(fieldValue);
    else fields.set(fieldName, [fieldValue]);
  }

  if (options.requiredTrustedFields) {
    for (const [fieldName, expectedValue] of Object.entries(options.requiredTrustedFields)) {
      const values = fields.get(fieldName);
      if (!values || values.length !== 1 || values[0] !== expectedValue) {
        throw new Error("catalog_signature_context_mismatch");
      }
    }
  }

  return {
    algorithm,
    keyIdHex: parsedKey.keyIdHex,
    trustedComment,
    trustedFields: fields,
  };
}
