import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const BODY_LIMIT = 8192;

export function json(
  response: ServerResponse, status: number, data: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  });
  response.end(JSON.stringify(data));
}

export function digest(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Compares SHA-256 hashes so even length mismatches take constant-time equality. */
export function secretEquals(supplied: unknown, expected: string): boolean {
  if (typeof supplied !== "string" || !supplied) return false;
  const actual = createHash("sha256").update(supplied).digest();
  const correct = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actual, correct);
}

export function hasExactlyOneHeader(request: IncomingMessage, headerName: string): boolean {
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i]?.toLowerCase() === headerName) count++;
  }
  return count === 1;
}

export class BodyTooLargeError extends Error {}

export async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const size = request.headers["content-length"];
  if (size && Number(size) > BODY_LIMIT) {
    request.resume();
    throw new BodyTooLargeError("Request too large.");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > BODY_LIMIT) {
      request.resume();
      throw new BodyTooLargeError("Request too large.");
    }
    chunks.push(buffer);
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SyntaxError("Invalid JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new SyntaxError("Expected a JSON object.");
  }
  return data as Record<string, unknown>;
}
