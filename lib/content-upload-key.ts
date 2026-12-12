import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export const contentUploadKeyPattern = /^sha256-([a-f0-9]{64})-[a-f0-9]{32}$/;

const hashChunkBytes = 4 * 1024 * 1024;

export async function contentUploadKey(file: File, signal: AbortSignal) {
  const digest = sha256.create();
  for (let offset = 0; offset < file.size; offset += hashChunkBytes) {
    signal.throwIfAborted();
    const chunk = await file.slice(offset, offset + hashChunkBytes).arrayBuffer();
    signal.throwIfAborted();
    digest.update(new Uint8Array(chunk));
  }
  const filename = sha256(new TextEncoder().encode(file.name.trim()));
  return `sha256-${bytesToHex(digest.digest())}-${bytesToHex(filename.subarray(0, 16))}`;
}
