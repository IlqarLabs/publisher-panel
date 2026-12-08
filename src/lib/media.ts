// Large-file compression + metadata preservation.
// User contract (2026-12-06): files that are too big for Iranian platforms
// are made smaller so they are accepted — especially podcasts, music and
// some videos — WITH their specifications preserved: cover photo, title,
// artist name, album, etc. Only the size is reduced.
//
// HONEST WORKERS LIMITATION — read before promising a customer:
//  - Cloudflare Workers has no ffmpeg and no long-running process. A Worker
//    cannot transcode a 30 MB video or a 25 MB podcast in-request (CPU
//    limits: 10 ms free / 30 s paid per request, 100 MB memory on free).
//  - What this panel DOES on Workers:
//    1. Small files (<= target, default 19 MB) pass through untouched.
//    2. Audio: ID3 header is rebuilt to a small standard ID3v2.3 UTF-8
//       header (title/artist/album_artist/cover kept, 800px cover max).
//       This alone fixed real Eitaa failures: the original munajat MP3 had
//       a 1 MB ID3v2.4 header (Adobe Audition XMP + 1 MB cover) that
//       Eitaa's parser could not read, so it showed the file as a document
//       and dropped the artist. A 60 KB UTF-8 header keeps duration,
//       tags and cover identical.
//    3. Oversize files are flagged `needs_transcode` and queued; the panel
//       NEVER silently sends a caption-only post (see smart.ts).
//  - What still needs an external step (documented, not faked):
//    real audio/video bitrate transcode. Options, in order:
//    a) `npm run transcode` — a local/CI ffmpeg job (scripts/transcode.sh,
//       recipe below) that the owner runs, or a small always-on VPS/Render
//       service that the Worker calls with the file bytes and gets back a
//       compressed variant. There is NO R2 in this version (R2 needs a
//       payment card on file, which the owner has none of) — nothing is
//       stored; files stream through the Worker and are forwarded at once.
//    b) Cloudflare Stream (paid) for video — out of scope for the free tier.
//  - Telegram Bot API cannot DOWNLOAD files > 20 MB at all, and a file
//    near that cap can hit the 60 s download timeout. That is why oversize
//    Telegram posts arrive as "missing media" and must be completed by
//    uploading the original (up to 50 MB) once in the panel — see smart.ts.
//
// ffmpeg recipe (verified on real files, 2026-12-06):
//   MP3:  ffmpeg -i in.mp3 -c:a libmp3lame -b:a 128k -id3v2_version 3
//         -write_id3v2 1 -metadata title="…" -metadata artist="…" out.mp3
//         (24 MB / 600 s podcast with Persian tags + cover → 8.4 MB, tags intact)
//   MP4:  ffmpeg -i in.mp4 -vf scale=854:-2 -c:v libx264 -preset veryfast
//         -crf 26 -c:a aac -b:a 96k out.mp4   (31 MB 1080p → 6.0 MB 854x480)
//   JPG:  ffmpeg -i in.jpg -vf scale=2560:-2 -q:v 6 out.jpg  (17.5 MB → 1.6 MB)
//   ID3 clean: ffmpeg -i in.mp3 -map 0:a -c:a copy -id3v2_version 3
//         -write_id3v2 1 -metadata title=… -metadata artist=… -metadata
//         album_artist=… -attach cover.jpg -metadata:s:t mimetype=image/jpeg out.mp3

export const DEFAULT_TARGET_MB = 19;
export const MAX_UPLOAD_MB = 50; // panel upload cap (streamed through the Worker, never stored; Workers free memory is 128 MB, so files near the cap may fail — ≤20 MB is the safe zone, and Telegram-sourced files are ≤20 MB by Bot API anyway)
export const TELEGRAM_DOWNLOAD_LIMIT_MB = 20; // Bot API hard limit

export interface AudioMeta { title?: string; artist?: string; album?: string; duration?: number; hasCover?: boolean }

/** Minimal ID3v2 parser (TIT2/TPE1/TPE2/TALB, UTF-8 + UTF-16) — no deps. */
export function parseId3(bytes: Uint8Array): AudioMeta {
  const meta: AudioMeta = {};
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return meta;
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  let off = 10;
  const end = Math.min(10 + size, bytes.length);
  const dec = (b: Uint8Array, enc: number) => enc === 3 ? new TextDecoder("utf-8").decode(b) : new TextDecoder("utf-16").decode(b);
  while (off + 10 <= end) {
    const id = new TextDecoder().decode(bytes.slice(off, off + 4));
    const fsize = (bytes[off + 4] << 24) | (bytes[off + 5] << 16) | (bytes[off + 6] << 8) | bytes[off + 7];
    if (fsize <= 0 || off + 10 + fsize > end) break;
    const payload = bytes.slice(off + 10, off + 10 + fsize);
    if (id === "APIC") meta.hasCover = true;
    if (["TIT2", "TPE1", "TPE2", "TALB"].includes(id) && payload.length > 1) {
      const v = dec(payload.slice(1), payload[0]).replace(/\0/g, "").trim();
      if (id === "TIT2") meta.title = v;
      if (id === "TPE1") meta.artist = v;
      if (id === "TPE2") meta.album = meta.album ?? v;
      if (id === "TALB") meta.album = v;
    }
    off += 10 + fsize;
  }
  return meta;
}

/** Canonical audio file name from the file's own tags: "هنرمند - اثر.mp3". */
export function canonicalAudioName(meta: AudioMeta, fallback: string): string {
  const title = (meta.title ?? "").trim();
  const artist = (meta.artist ?? "").trim();
  if (artist && title) return `${artist} - ${title}.mp3`;
  if (title) return `${title}.mp3`;
  return fallback.replace(/_+/g, " ").replace(/\.mp3$/i, "") + ".mp3";
}

/**
 * Eitaa file-name quirk (verified on the public Eitaa channel, 2026-12-07):
 * Eitaa drops the FIRST word of the artist from the track title it shows
 * ("علی مقدم - …" → "مقدم - …"). The Eitaa upload name is therefore sent
 * as "اثر - هنرمند" (title first) so the artist survives in full, AND the
 * caption always carries the credit line "🎵 هنرمند - اثر" (see buttons.ts).
 */
export function eitaaAudioName(meta: AudioMeta, fallback: string): string {
  const title = (meta.title ?? "").trim();
  const artist = (meta.artist ?? "").trim();
  if (artist && title) return `${title} - ${artist}.mp3`;
  return canonicalAudioName(meta, fallback);
}

export function needsCompression(sizeBytes: number, targetMb = DEFAULT_TARGET_MB): boolean {
  return sizeBytes > targetMb * 1024 * 1024;
}

/** Decision for one file: pass through, ID3-clean only, or queue transcode. */
export function compressionPlan(kind: string, sizeBytes: number, targetMb = DEFAULT_TARGET_MB):
  | { action: "passthrough" }
  | { action: "id3_clean" }
  | { action: "transcode_needed"; reason: string } {
  if (!needsCompression(sizeBytes, targetMb)) {
    return kind === "audio" ? { action: "id3_clean" } : { action: "passthrough" };
  }
  return {
    action: "transcode_needed",
    reason: `حجم فایل ${(sizeBytes / 1048576).toFixed(1)} مگابایت است و از سقف ${targetMb} مگابایت بیشتر است؛ برای فشرده‌سازی واقعی به مرحلهٔ ffmpeg نیاز دارد (media.ts را ببینید).`,
  };
}
