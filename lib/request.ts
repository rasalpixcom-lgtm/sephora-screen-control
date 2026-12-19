import { MIMEType } from "node:util";

export class RequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

// PostgreSQL text cannot represent NUL, and unpaired UTF-16 surrogates lose data in UTF-8.
export const validDatabaseText = (value: string) => value.isWellFormed() && !value.includes("\0");
export const validInventoryReference = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && validDatabaseText(value);

// The native multipart parser decodes text with replacement characters. Check
// their original bytes while leaving multipart syntax and files to that parser.
export async function parseUtf8FormData(bytes: Buffer<ArrayBuffer>, contentType: string): Promise<FormData> {
  const form = await new Response(bytes, { headers: { "Content-Type": contentType } }).formData();
  const values = Array.from(form.values());
  if (!values.some(value => typeof value === "string" && value.includes("\uFFFD"))) return form;

  const boundary = new MIMEType(contentType).params.get("boundary");
  if (!boundary) throw new Error("Invalid multipart boundary.");
  const delimiter = Buffer.from(`--${boundary}`);
  const nextDelimiter = Buffer.from(`\r\n--${boundary}`);
  const lineEnd = Buffer.from("\r\n");
  const headersEnd = Buffer.from("\r\n\r\n");
  const first = bytes.indexOf(delimiter);
  if (first === -1) throw new Error("Invalid multipart boundary.");
  let position = first + delimiter.length;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  // FormData keeps the original part order, including duplicate fields.
  for (const value of values) {
    if (!bytes.subarray(position, position + 2).equals(lineEnd)) throw new Error("Invalid multipart part.");
    const headersStart = position + 2;
    const headerEnd = bytes.indexOf(headersEnd, headersStart);
    if (headerEnd === -1) throw new Error("Invalid multipart headers.");
    const contentStart = headerEnd + headersEnd.length;
    const contentEnd = bytes.indexOf(nextDelimiter, contentStart);
    if (contentEnd === -1) throw new Error("Invalid multipart part.");
    if (typeof value === "string" && value.includes("\uFFFD")) {
      const headers = bytes.toString("latin1", headersStart, headerEnd);
      // Match the native parser's optional base64 transfer encoding.
      const transferEncodings = [...headers.matchAll(/^[ \t]*content-transfer-encoding[ \t]*:[ \t]*([^\r\n]*)/gim)];
      const encoded = transferEncodings.at(-1)?.[1].replace(/[ \t]+$/, "") === "base64";
      const content = bytes.subarray(contentStart, contentEnd);
      const textBytes = encoded ? Buffer.from(decoder.decode(content), "base64") : content;
      if (decoder.decode(textBytes) !== value) throw new Error("Invalid multipart text.");
    }
    position = contentEnd + nextDelimiter.length;
  }
  if (bytes.toString("ascii", position, position + 2) !== "--") throw new Error("Invalid multipart boundary.");
  return form;
}

// Bound streamed bodies too: Content-Length is not always present or trustworthy.
export async function readObject(request: Request, maxBytes = 65_536): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new RequestError("Send a JSON request.", 415);
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError("Invalid request body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new RequestError("Request is too large.", 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw new RequestError("Invalid JSON request."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError("Request must be a JSON object.");
  return value as Record<string, unknown>;
}

export function requestFailure(error: unknown) {
  if (error instanceof RequestError) return Response.json({ error: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
  // Do not put SQL parameters, password hashes, or connection strings into logs.
  console.error("Server request failed", (error as { code?: string })?.code || "unavailable");
  return Response.json({ error: "The service is temporarily unavailable. Please try again." }, { status: 503, headers: { "Cache-Control": "no-store" } });
}
