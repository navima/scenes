const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
};

export const mimeType = (extension: string) => MIME[extension] ?? "application/octet-stream";

export const SNIFF_BYTES = 4096;

/** Identifies a supported format from its content. File name extensions are not trusted. */
export function sniffMedia(head: Buffer): { kind: "image" | "audio"; extension: string } | null {
  if (head.length < 16) return null;
  const ascii = (start: number, end: number) => head.toString("latin1", start, end);
  const image = (extension: string) => ({ kind: "image" as const, extension });
  const audio = (extension: string) => ({ kind: "audio" as const, extension });

  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return image("png");
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return image("jpg");
  if (ascii(0, 4) === "RIFF") {
    if (ascii(8, 12) === "WEBP") return image("webp");
    if (ascii(8, 12) === "WAVE") return audio("wav");
    return null;
  }
  if (ascii(4, 8) === "ftyp") {
    const brands = ascii(8, Math.min(head.length, Math.max(12, head.readUInt32BE(0))));
    if (/avi[fs]/.test(brands)) return image("avif");
    return /M4A |M4B |mp4[12]|isom|iso2|dash/.test(brands) ? audio("m4a") : null;
  }
  if (ascii(0, 4) === "fLaC") return audio("flac");
  if (ascii(0, 4) === "OggS") {
    const firstPage = ascii(0, 128);
    if (firstPage.includes("OpusHead")) return audio("opus");
    return firstPage.includes("\x01vorbis") ? audio("ogg") : null;
  }
  if (ascii(0, 3) === "ID3") return audio("mp3");
  if (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) {
    if ((head[1]! & 0x06) !== 0) return audio("mp3");
    return (head[1]! & 0xf0) === 0xf0 ? audio("aac") : null;
  }
  return null;
}
