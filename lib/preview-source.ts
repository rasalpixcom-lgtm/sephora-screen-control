import { createHash } from "node:crypto";
import { onSignToken } from "./onsign-stream";

export function previewSourceFingerprint(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function previewFingerprintForLink(liveUrl: string | null) {
  const token = liveUrl ? onSignToken(liveUrl) : null;
  return token ? previewSourceFingerprint(token) : null;
}
