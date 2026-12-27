import { mimeType } from "./savefile/media-types.ts";
import type { ProjectSession } from "./session.ts";

const CHUNK = 256 * 1024;

const COMMON_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
  "X-Content-Type-Options": "nosniff",
};

const failure = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { ...COMMON_HEADERS, "Cache-Control": "no-store", ...headers } });

/** Returns an inclusive byte range, `null` for the whole file, or "invalid". */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  if (match[1] === "") {
    const length = Number(match[2]);
    return length === 0 || size === 0 ? "invalid" : { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start >= size || end < start ? "invalid" : { start, end };
}

/** Serves `media://<asset-id>/` and `media://<asset-id>/thumb` for assets of the open project only. */
export async function handleMediaRequest(request: Request, session: ProjectSession | null): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return failure(405);
  const url = new URL(request.url);
  const asset = session?.asset(url.hostname);
  if (!session || !asset) return failure(404);

  if (url.pathname === "/thumb") {
    const bytes = await session.readThumbnail(asset.id).catch(() => null);
    if (!bytes) return failure(404);
    return new Response(new Uint8Array(bytes), {
      headers: { ...COMMON_HEADERS, "Content-Type": "image/webp", "Cache-Control": "max-age=31536000, immutable" },
    });
  }
  if (!(await session.hasMedia(asset.id))) return failure(404);

  const size = asset.byteLength;
  const range = parseRange(request.headers.get("range"), size);
  if (range === "invalid") return failure(416, { "Content-Range": `bytes */${size}` });
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const headers = {
    ...COMMON_HEADERS,
    "Accept-Ranges": "bytes",
    "Cache-Control": "max-age=31536000, immutable",
    "Content-Type": mimeType(asset.extension),
    "Content-Length": String(end - start + 1),
    ...(range && { "Content-Range": `bytes ${start}-${end}/${size}` }),
  };
  let position = start;
  // Each chunk is looked up afresh, so a stream keeps working when a save replaces the archive.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (position > end) return controller.close();
        try {
          const chunk = await session.readMedia(asset.id, position, Math.min(CHUNK, end - position + 1));
          position += chunk.length;
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch (error) {
          controller.error(error);
        }
      },
    },
    { highWaterMark: 2 },
  );
  return new Response(request.method === "HEAD" ? null : body, { status: range ? 206 : 200, headers });
}
