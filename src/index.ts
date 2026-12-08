// Publisher Panel — Cloudflare Worker entry point.
// Owner + workspace admins (v2): the owner adds their own admin(s); an admin
// logs in with their own email/password and can publish + view history in
// the owner's workspace, but CANNOT see tokens or change channels/settings
// or manage users. Every query is scoped by workspace owner id; adding
// signup later = inserting users.
// Env bindings: DB (D1), ASSETS (Static Assets: public/index.html).
// NO R2: R2 cannot be enabled without a payment card on file and the user
// has none — files are streamed through the Worker and forwarded
// immediately, never stored (see README.md). Secrets: SESSION_SECRET, TOKEN_KEY.
// Cron: scheduled() runs the smart-publish poll once a minute (see smart.ts).

import { decryptToken, encryptToken, hashPassword, importTokenKey, newSalt, signSession, verifySession } from "./lib/crypto";
import { buildPlatformText, type WatchButton } from "./lib/buttons";
import { canonicalAudioName, compressionPlan, eitaaAudioName, parseId3, DEFAULT_TARGET_MB, MAX_UPLOAD_MB } from "./lib/media";
import { downloadTelegramFile, downloadTimeoutMs, isOversizeForTelegramDownload, normalizeChannelPost, type NormalizedPost, type PendingEntry, type TelegramUpdate } from "./lib/smart";
import { sendMediaGroup, sendToPlatform, testConnection, type MediaKind, type Platform, type SendInput } from "./lib/platforms";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  TOKEN_KEY: string;
  ADMIN_EMAIL?: string;
  EITAAYAR_API_URL?: string;
}

const PLATFORMS: Platform[] = ["telegram", "bale", "rubika", "eitaa"];
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const uid = () => crypto.randomUUID();

interface AuthUser { id: string; email: string; role: string; ownerId: string | null }

async function currentUser(env: Env, req: Request): Promise<AuthUser | null> {
  const cookie = req.headers.get("cookie") ?? "";
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;
  const userId = await verifySession(env.SESSION_SECRET, m[1]);
  if (!userId) return null;
  const row: any = await env.DB.prepare("SELECT id, email, role, owner_id FROM users WHERE id = ?").bind(userId).first();
  if (!row) return null;
  // Legacy rows (pre-v2) have no role/owner_id: they are owners.
  return { id: row.id, email: row.email, role: row.role ?? "owner", ownerId: row.owner_id ?? null };
}

/** The workspace every query is scoped to: the owner themself, or an admin's owner. */
function workspaceOwnerId(auth: AuthUser): string {
  return auth.role === "admin" && auth.ownerId ? auth.ownerId : auth.id;
}
function isOwner(auth: AuthUser): boolean {
  return auth.role !== "admin";
}

async function getChannels(env: Env, userId: string, hideTokens = false) {
  const { results } = await env.DB.prepare("SELECT id, platform, name, address, token_hint, link_finder_url, channel_link, enabled FROM channels WHERE user_id = ?").bind(userId).all();
  const rows = (results ?? []) as any[];
  // Admins must never see even the token hint.
  if (hideTokens) return rows.map(({ token_hint, ...rest }: any) => rest);
  return rows;
}

async function getToken(env: Env, userId: string, platform: Platform): Promise<string | null> {
  const row: any = await env.DB.prepare("SELECT token_enc FROM channels WHERE user_id = ? AND platform = ?").bind(userId, platform).first();
  if (!row?.token_enc) return null;
  return decryptToken(await importTokenKey(env.TOKEN_KEY), row.token_enc);
}

async function getSettings(env: Env, userId: string): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE user_id = ?").bind(userId).all();
  const out: Record<string, string> = {};
  for (const r of results ?? []) out[(r as any).key] = (r as any).value;
  return out;
}

function footerFor(channels: any[], platform: Platform): { link: string; handle: string } {
  const c = channels.find((x) => x.platform === platform);
  const defaults: Record<Platform, string> = {
    telegram: "https://t.me/spiritual_mind",
    bale: "https://ble.ir/spiritual_mind1",
    rubika: "https://rubika.ir/spiritual_mind",
    eitaa: "https://eitaa.com/spiritual_mind1",
  };
  return { link: c?.channel_link || defaults[platform], handle: (c?.address ?? "").replace(/^@/, "") };
}

/** Deliver one album (multiple files, one caption) to all enabled targets
 *  as ONE grouped post; records one delivery row per platform. Telegram +
 *  Bale get a real sendMediaGroup (verified); Rubika + Eitaa get consecutive
 *  files with the caption only on the first. Chunks of 10 (Telegram's max).
 *  Never caption-only: if a platform's send fails, it is recorded failed. */
async function deliverAlbum(env: Env, userId: string, post: any, files: { kind: string; bytes: Uint8Array; name: string; mime: string }[]): Promise<void> {
  const channels = await getChannels(env, userId);
  const settings = await getSettings(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  const chunks: typeof files[] = [];
  for (let i = 0; i < files.length; i += 10) chunks.push(files.slice(i, i + 10));
  for (const platform of PLATFORMS) {
    const ch = channels.find((c: any) => c.platform === platform && c.enabled);
    if (!ch) continue;
    const token = await getToken(env, userId, platform);
    if (!token) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", "توکن وارد نشده است", 0, Date.now()).run();
      continue;
    }
    // Oversize files for Iranian platforms need the ffmpeg step — never send a partial album as "sent".
    const needsTranscode = platform !== "telegram" && files.some((f) => compressionPlan(f.kind as MediaKind, f.bytes.length, targetMb).action === "transcode_needed");
    if (needsTranscode) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", "یکی از فایل‌های آلبوم بزرگ است و نیاز به فشرده‌سازی دارد — از مرحلهٔ ffmpeg استفاده کنید.", 0, Date.now()).run();
      continue;
    }
    const footer = footerFor(channels, platform);
    const linkFinder = String(ch.link_finder_url || settings[`${platform}_link_finder_url`] || "");
    const { text, buttons } = buildPlatformText({
      platform, text: post.text, footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinder,
    });
    const caption = text.length > 1024 ? text.slice(0, 1024) : text;
    const followUp = text.length > 1024 ? text.slice(1024) : null;
    let ok = true; let error: string | undefined; let externalId: string | undefined;
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const res = await sendMediaGroup(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, {
        text: ci === 0 ? caption : "", files: chunk,
        buttons: ci === 0 && (platform === "telegram" || platform === "bale") ? buttons : undefined,
      });
      if (!res.ok) { ok = false; error = res.error; break; }
      if (ci === 0) externalId = res.externalId;
    }
    // Long caption remainder, as its own message after the whole album.
    if (ok && followUp) {
      const r = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, { text: followUp, kind: "text" });
      if (!r.ok) { ok = false; error = r.error; }
    }
    await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(uid(), post.id, platform, ok ? "sent" : "failed", externalId ?? null, error ?? null, 1, Date.now()).run();
  }
}

/** Deliver one post to all enabled targets; records a delivery row per platform.
 *  `only` restricts delivery to given platforms (used by /api/retry so a
 *  failed Eitaa copy can be re-sent without duplicating Telegram/Bale/Rubika).
 *  `variant` is the browser-converted (smaller) copy of the file: Telegram
 *  always gets the original, Bale/Rubika/Eitaa get the variant when present,
 *  so a converted file is never judged by the original's size. */
async function deliver(env: Env, userId: string, post: any, files: { kind: string; bytes: Uint8Array; name: string; mime: string }[], only?: Platform[], variant?: { kind: string; bytes: Uint8Array; name: string; mime: string }): Promise<void> {
  if (files.length > 1) { await deliverAlbum(env, userId, post, files); return; }
  const channels = await getChannels(env, userId);
  const settings = await getSettings(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  const file = files[0];
  const kind: MediaKind = (post.kind as MediaKind) ?? "text";
  // Audio metadata from the file's own tags (never trust Telegram's mangled name alone).
  let meta: { title?: string; artist?: string; album?: string } = {};
  let canonicalName = post.file_name;
  if (file && kind === "audio") {
    meta = parseId3(file.bytes);
    canonicalName = canonicalAudioName(meta, post.file_name ?? "audio.mp3");
  } else if (!file && variant && kind === "audio") {
    // Phase-2 publish (variant only): read the tags from the variant bytes.
    meta = parseId3(variant.bytes);
    canonicalName = canonicalAudioName(meta, post.file_name ?? "audio.mp3");
  }
  for (const platform of PLATFORMS) {
    if (only && !only.includes(platform)) continue;
    const ch = channels.find((c: any) => c.platform === platform && c.enabled);
    if (!ch) continue;
    const token = await getToken(env, userId, platform);
    if (!token) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", "توکن وارد نشده است", 0, Date.now()).run();
      continue;
    }
    const footer = footerFor(channels, platform);
    const linkFinder = String(ch.link_finder_url || settings[`${platform}_link_finder_url`] || "");
    const audioCredit = kind === "audio" && meta.artist && meta.title ? `🎵 ${meta.artist} - ${meta.title}` : undefined;
    // Converted variant (if any) goes to Iranian platforms; Telegram always
    // gets the original file untouched. BUG FIX (2026-12-08): the old
    // condition required `file` to be present, so /api/publish-variant —
    // which calls deliver() with files=[] and only the variant — always
    // computed sendFile=undefined and every Iranian send failed with
    // "فایل ضمیمه نشده است". The variant must win whenever it exists,
    // even when the original file is absent.
    const baseFile = (platform !== "telegram" && variant) ? variant : file;
    const sendFile = baseFile ? {
      ...baseFile,
      name: platform === "eitaa" && kind === "audio" ? eitaaAudioName(meta, baseFile.name) : (kind === "audio" ? canonicalName : baseFile.name),
    } : undefined;
    const { text, buttons } = buildPlatformText({
      platform, text: post.text, footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinder, audioCredit,
    });
    const input: SendInput = {
      text, kind, file: sendFile, buttons: buttons.length ? buttons : undefined,
      title: meta.title, performer: meta.artist,
    };
    // Compression policy: original to Telegram; oversize files for Iranian
    // platforms need the ffmpeg step (see media.ts) — never send caption-only.
    // Judged on the file actually being sent (the converted variant, if any),
    // not on the original — a browser-converted file passes this check.
    if (sendFile && platform !== "telegram" && compressionPlan(kind, sendFile.bytes.length, targetMb).action === "transcode_needed") {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", `فایل بزرگ است و نیاز به فشرده‌سازی دارد (${(sendFile.bytes.length / 1048576).toFixed(1)} مگابایت) — از مرحلهٔ ffmpeg استفاده کنید.`, 0, Date.now()).run();
      continue;
    }
    const res = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, input);
    await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(uid(), post.id, platform, res.ok ? "sent" : "failed", res.externalId ?? null, res.error ?? null, 1, Date.now()).run();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // --- Static frontend (Workers Static Assets: public/index.html) ---
    if (path === "/" || path === "/index.html") {
      if (env.ASSETS) {
        const asset = await env.ASSETS.fetch(new Request(`${url.origin}/index.html`, req)).catch(() => null);
        if (asset && asset.status === 200) return asset;
      }
      return new Response("پنل هنوز فرانت‌اش بارگذاری نشده.", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // --- Auth: single-owner v1. First login creates the owner account from ADMIN_EMAIL + password (set once via /api/setup). ---
    if (path === "/api/setup" && req.method === "POST") {
      const { email, password } = await req.json() as any;
      if (email !== (env.ADMIN_EMAIL ?? "javad.rashidi.1995@gmail.com")) return json({ ok: false, error: "ایمیل مجاز نیست" }, 403);
      if (typeof password !== "string" || password.length < 6) return json({ ok: false, error: "رمز عبور باید حداقل ۶ حرف باشد" }, 400);
      const existing: any = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ ok: false, error: "حساب قبلاً ساخته شده است" }, 409);
      const salt = newSalt();
      const id = uid();
      await env.DB.prepare("INSERT INTO users (id, email, password_hash, password_salt, plan, role, owner_id, created_at) VALUES (?,?,?,?,?,?,NULL,?)")
        .bind(id, email, await hashPassword(password, salt), salt, "owner", "owner", Date.now()).run();
      await env.DB.prepare("INSERT OR IGNORE INTO smart_state (user_id) VALUES (?)").bind(id).run();
      return json({ ok: true });
    }
    if (path === "/api/login" && req.method === "POST") {
      const { email, password } = await req.json() as any;
      const user: any = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
      if (!user || (await hashPassword(password, user.password_salt)) !== user.password_hash) return json({ ok: false, error: "ایمیل یا رمز اشتباه است" }, 401);
      const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
      const cookie = await signSession(env.SESSION_SECRET, user.id, exp);
      const role = user.role ?? "owner";
      return new Response(JSON.stringify({ ok: true, role, email: user.email }), { headers: { "content-type": "application/json", "set-cookie": `session=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 3600}` } });
    }

    const auth = await currentUser(env, req);
    if (!auth) return json({ ok: false, error: "وارد شوید" }, 401);
    // Workspace scoping: an admin works inside their owner's workspace.
    const userId = workspaceOwnerId(auth);
    const ownerOnly = !isOwner(auth);

    // --- Who am I (role for the frontend) ---
    if (path === "/api/me" && req.method === "GET") {
      return json({ ok: true, email: auth.email, role: auth.role, isAdmin: auth.role === "admin" });
    }

    // --- Admin management (owner only) ---
    // The owner creates an admin with their own email/password; the admin
    // logs in with the same /api/login and works in the owner's workspace.
    if (path === "/api/admins" && req.method === "GET") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { results } = await env.DB.prepare("SELECT id, email, created_at FROM users WHERE owner_id = ? AND role = 'admin' ORDER BY created_at").bind(auth.id).all();
      return json({ ok: true, admins: results ?? [] });
    }
    if (path === "/api/admins" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { email, password } = await req.json() as any;
      if (typeof email !== "string" || !email.includes("@")) return json({ ok: false, error: "ایمیل معتبر نیست" }, 400);
      if (typeof password !== "string" || password.length < 6) return json({ ok: false, error: "رمز عبور باید حداقل ۶ حرف باشد" }, 400);
      const existing: any = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ ok: false, error: "این ایمیل قبلاً ثبت شده است" }, 409);
      const salt = newSalt();
      const id = uid();
      await env.DB.prepare("INSERT INTO users (id, email, password_hash, password_salt, plan, role, owner_id, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, email, await hashPassword(password, salt), salt, "admin", "admin", auth.id, Date.now()).run();
      return json({ ok: true });
    }
    if (path === "/api/admins" && req.method === "DELETE") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه ادمین لازم است" }, 400);
      await env.DB.prepare("DELETE FROM users WHERE id = ? AND owner_id = ? AND role = 'admin'").bind(id, auth.id).run();
      return json({ ok: true });
    }

    // --- Channels (admins: read-only, token hint hidden; writes are owner-only) ---
    if (path === "/api/channels" && req.method === "GET") return json({ ok: true, channels: await getChannels(env, userId, ownerOnly) });
    if (path === "/api/channels" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک می‌تواند کانال‌ها را تغییر دهد" }, 403);
      const { platform, name, address, token, link_finder_url, channel_link } = await req.json() as any;
      if (!PLATFORMS.includes(platform)) return json({ ok: false, error: "پلتفرم نامعتبر" }, 400);
      const key = await importTokenKey(env.TOKEN_KEY);
      const id = uid();
      await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, link_finder_url, channel_link, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id, platform) DO UPDATE SET name=excluded.name, address=excluded.address,
        token_enc=COALESCE(excluded.token_enc, channels.token_enc), token_hint=excluded.token_hint,
        link_finder_url=excluded.link_finder_url, channel_link=excluded.channel_link`)
        .bind(id, userId, platform, name, address, token ? await encryptToken(key, token) : null, token ? token.slice(-4) : null, link_finder_url ?? null, channel_link ?? null, Date.now()).run();
      return json({ ok: true });
    }
    if (path === "/api/test-connection" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { platform, token: bodyToken } = await req.json() as any;
      // A token in the request body is tested as-is (never saved); otherwise
      // fall back to the stored token. This lets "تست اتصال" work right after
      // typing a token, without a separate save first.
      const token = (typeof bodyToken === "string" && bodyToken.trim())
        ? bodyToken.trim()
        : await getToken(env, userId, platform);
      if (!token) return json({ ok: false, error: "اول توکن را وارد و «ذخیره» را بزنید، بعد «تست اتصال»" }, 400);
      return json(await testConnection(platform, token, env.EITAAYAR_API_URL));
    }

    // --- Upload: REMOVED in the no-R2 version. Files are sent together with
    // the publish request (multipart /api/publish) and streamed straight
    // through the Worker — nothing is stored anywhere. ---
    if (path === "/api/upload" && req.method === "POST") {
      return json({ ok: false, error: "بارگذاری جداگانه حذف شده است — فایل را همراه با انتشار بفرستید (multipart /api/publish)؛ فایل ذخیره نمی‌شود و مستقیم فوروارد می‌شود." }, 410);
    }

    // --- Publish from the panel ---
    // Accepts multipart/form-data (text + kind + file) — file is read into
    // memory, delivered to all channels immediately, and never stored — or
    // JSON {text, kind} for text-only posts.
    if (path === "/api/publish" && req.method === "POST") {
      const contentType = req.headers.get("content-type") ?? "";
      let text = "";
      let kind = "text";
      let fileName: string | null = null;
      const files: { kind: string; bytes: Uint8Array; name: string; mime: string }[] = [];
      let variant: { kind: string; bytes: Uint8Array; name: string; mime: string } | undefined;
      let only: Platform[] | undefined;
      if (contentType.includes("multipart/form-data")) {
        let form: FormData;
        try { form = await req.formData(); }
        catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — حجم فایل زیاد است یا اتصال قطع شد؛ دوباره تلاش کنید." }, 400); }
        text = String(form.get("text") ?? "");
        const onlyRaw = String(form.get("only") ?? "");
        if (onlyRaw) only = onlyRaw.split(",").map((s) => s.trim()).filter((s) => (PLATFORMS as string[]).includes(s)) as Platform[];
        const f = form.get("file") as File | null;
        if (f && f.size > 0) {
          if (f.size > MAX_UPLOAD_MB * 1024 * 1024) return json({ ok: false, error: `حجم فایل از ${MAX_UPLOAD_MB} مگابایت بیشتر است` }, 400);
          kind = String(form.get("kind") ?? "") || (f.type.startsWith("image/") ? "photo" : f.type.startsWith("audio/") ? "audio" : f.type.startsWith("video/") ? "video" : "document");
          fileName = f.name;
          try { files.push({ kind, bytes: new Uint8Array(await f.arrayBuffer()), name: f.name, mime: f.type || "application/octet-stream" }); }
          catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — اتصال قطع شد؛ دوباره تلاش کنید." }, 400); }
        } else {
          kind = String(form.get("kind") ?? "text") || "text";
        }
        // Browser-converted smaller copy (same kind/name): Telegram gets the
        // original above; Bale/Rubika/Eitaa get this variant (see deliver()).
        const fv = form.get("file_ir") as File | null;
        if (fv && fv.size > 0 && files.length === 1) {
          try { variant = { kind, bytes: new Uint8Array(await fv.arrayBuffer()), name: f?.name ?? fv.name, mime: fv.type || files[0].mime }; }
          catch { return json({ ok: false, error: "خواندن نسخه کم‌حجم ناموفق بود — دوباره تلاش کنید." }, 400); }
        }
      } else {
        const body = await req.json() as any;
        if (body.file_key) return json({ ok: false, error: "فایل ذخیره‌شده پشتیبانی نمی‌شود — فایل را همراه با انتشار بفرستید (multipart)." }, 400);
        text = body.text ?? "";
        kind = body.kind ?? "text";
        fileName = body.file_name ?? null;
      }
      const postId = uid();
      // Record sizes (original + variant) so a future failure can be
      // diagnosed from D1 alone — 2026-12-08 had to guess the variant's
      // format/size because nothing was recorded.
      await env.DB.prepare("INSERT INTO posts (id, user_id, source, text, kind, file_name, file_size, status, created_at) VALUES (?,?,?,?,?,?,?, 'published', ?)")
        .bind(postId, userId, "panel", text, kind, fileName, files[0] ? files[0].bytes.length : null, Date.now()).run();
      await deliver(env, userId, { id: postId, text, kind, file_name: fileName }, files, only, variant);
      const { results: dels } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
      return json({ ok: true, post_id: postId, deliveries: dels ?? [] });
    }

    // --- Publish phase 2: converted copy to Bale/Rubika/Eitaa only ---
    // The frontend sends the original to Telegram first (/api/publish with
    // only=telegram), then this endpoint with the browser-converted smaller
    // file. Splitting the two uploads is what fixed the silent publish
    // failure: one request carrying original + variant (e.g. 30MB + 6MB)
    // could die before the post was even saved. This endpoint never creates
    // a new post and never touches Telegram — safe to retry on its own.
    if (path === "/api/publish-variant" && req.method === "POST") {
      let form: FormData;
      try { form = await req.formData(); }
      catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — اتصال قطع شد؛ دوباره تلاش کنید." }, 400); }
      const postId = String(form.get("post_id") ?? "");
      const fv = form.get("file_ir") as File | null;
      if (!postId || !fv || fv.size === 0) return json({ ok: false, error: "پست یا فایل کم‌حجم پیدا نشد — از اول منتشر کنید." }, 400);
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(postId, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      let variant: { kind: string; bytes: Uint8Array; name: string; mime: string };
      try { variant = { kind: post.kind, bytes: new Uint8Array(await fv.arrayBuffer()), name: post.file_name ?? fv.name, mime: fv.type || "application/octet-stream" }; }
      catch { return json({ ok: false, error: "خواندن نسخه کم‌حجم ناموفق بود — دوباره تلاش کنید." }, 400); }
      await deliver(env, userId, post, [], ["bale", "rubika", "eitaa"], variant);
      const { results } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
      return json({ ok: true, post_id: postId, deliveries: results ?? [] });
    }

    // --- Retry a failed delivery (text posts only) ---
    // Files are never stored in the no-R2 panel, so a failed file post
    // cannot be re-sent from history — it must be published again from the
    // composer. A text post re-sends ONLY the failed platform(s) (or the
    // platform named in the body), never the ones that already succeeded.
    if (path === "/api/retry" && req.method === "POST") {
      const { post_id, platform } = await req.json() as any;
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(post_id, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      if (post.kind !== "text") return json({ ok: false, error: "فایل این پست ذخیره نشده — برای ارسال دوباره، از اول منتشر کنید." }, 400);
      const { results: drows } = await env.DB.prepare("SELECT platform FROM deliveries WHERE post_id = ? AND status = 'failed'").bind(post_id).all();
      let targets = (drows ?? []).map((d: any) => d.platform as Platform);
      if (typeof platform === "string" && PLATFORMS.includes(platform as Platform)) targets = [platform as Platform];
      if (!targets.length) return json({ ok: false, error: "این پست تحویل ناموفقی ندارد" }, 400);
      await deliver(env, userId, post, [], targets);
      const { results: after } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(post_id).all();
      return json({ ok: true, deliveries: after ?? [] });
    }

    // --- History / retry / smart status ---
    if (path === "/api/posts" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(userId).all();
      const posts = results ?? [];
      for (const p of posts as any[]) {
        const { results: d } = await env.DB.prepare("SELECT platform, status, error, external_id FROM deliveries WHERE post_id = ?").bind(p.id).all();
        p.deliveries = d ?? [];
      }
      return json({ ok: true, posts });
    }
    if (path === "/api/smart-status" && req.method === "GET") {
      const row: any = await env.DB.prepare("SELECT * FROM smart_state WHERE user_id = ?").bind(userId).first();
      const settings = await getSettings(env, userId);
      return json({ ok: true, lastRunAt: row?.last_run_at ?? null, lastNote: row?.last_note ?? null, offset: row?.telegram_offset ?? 0, webhookActive: !!row?.webhook_active, smartEnabled: settings.smart_enabled !== "0" });
    }
    if (path === "/api/settings" && req.method === "GET") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک می‌تواند تنظیمات را ببیند" }, 403);
      return json({ ok: true, settings: await getSettings(env, userId) });
    }
    if (path === "/api/settings" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک می‌تواند تنظیمات را تغییر دهد" }, 403);
      const body = await req.json() as any;
      for (const [k, v] of Object.entries(body)) {
        await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value").bind(userId, k, String(v)).run();
      }
      return json({ ok: true });
    }
    return json({ ok: false, error: "یافت نشد" }, 404);
  },

  /** Cron trigger: 1-minute smart-publish poll (see smart.ts for the full contract). */
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    // Only owners have a workspace to poll; admins share their owner's.
    const { results } = await env.DB.prepare("SELECT id AS user_id FROM users WHERE owner_id IS NULL").all();
    for (const u of results ?? []) {
      const userId = (u as any).user_id;
      const state: any = await env.DB.prepare("SELECT * FROM smart_state WHERE user_id = ?").bind(userId).first();
      if (!state) continue;
      // Master switch: when smart publishing is off, skip entirely — no
      // lock, no Telegram call, so a second panel can own the same bot.
      const settings = await getSettings(env, userId);
      if (settings.smart_enabled === "0") continue;
      if (Date.now() < (state.poll_lock_until ?? 0)) continue; // one poll at a time
      await env.DB.prepare("UPDATE smart_state SET poll_lock_until = ? WHERE user_id = ?").bind(Date.now() + 90_000, userId).run();
      try {
        const token = await getToken(env, userId, "telegram");
        if (!token) continue;
        const forwarded: number[] = JSON.parse(state.forwarded_ids ?? "[]");
        const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${state.telegram_offset + 1}&timeout=30`, { signal: AbortSignal.timeout(35_000) });
        const data: any = await res.json().catch(() => null);
        if (data?.error_code === 409) {
          // A webhook (e.g. Make.com) on the same bot blocks getUpdates.
          await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { method: "POST" });
          await env.DB.prepare("UPDATE smart_state SET webhook_active=1, last_note=? WHERE user_id = ?").bind("وب‌هوک دیگری روی همین ربات فعال بود و حذف شد؛ انتشار هوشمند با ربات جدا برای هر دو لازم است.", userId).run();
          continue;
        }
        const updates: TelegramUpdate[] = data?.result ?? [];
        let maxOffset = state.telegram_offset;
        let count = 0;
        const pollStart = Date.now();
        // --- Pending queue: albums split across polls are buffered here
        // (smart_state.pending_queue) until complete; singles after an
        // incomplete album wait behind it, so Telegram order is kept. ---
        let queue: PendingEntry[] = [];
        try { queue = JSON.parse(state.pending_queue ?? "[]") as PendingEntry[]; } catch { queue = []; }
        const groupsSeenThisPoll = new Set<string>();
        const forwardedSet = new Set<number>(forwarded);

        // Self-loop guard (D1 2026-12-08: message 6709 was the panel's own
        // Telegram copy of a panel post, re-forwarded by the poll to
        // Bale/Rubika/Eitaa — duplicates when the file is small, failed
        // rows when it is >20 MB). Fingerprint: the panel appends the
        // channel footer link to every Telegram copy, so strip footer
        // links/handles from the caption and compare the remainder + kind
        // + file name with panel posts from the last 60 minutes.
        const pollChannels = await getChannels(env, userId);
        const footerBits = [...new Set([...pollChannels.map((c: any) => c.channel_link).filter(Boolean),
          "https://t.me/spiritual_mind", "https://ble.ir/spiritual_mind1",
          "https://rubika.ir/spiritual_mind", "https://eitaa.com/spiritual_mind1",
          "@spiritual_mind", "@spiritual_mind1"])];
        const { results: recentPanel } = await env.DB.prepare(
          "SELECT text, kind, file_name FROM posts WHERE user_id = ? AND source = 'panel' AND created_at > ? ORDER BY created_at DESC LIMIT 20")
          .bind(userId, Date.now() - 60 * 60 * 1000).all();
        const panelPosts = (recentPanel ?? []) as any[];
        const ownGroups = new Set<string>();
        const stripFooter = (t: string) => { let s = t ?? ""; for (const b of footerBits) s = s.split(b).join(""); return s.trim(); };
        const isOwnCopy = (n: NormalizedPost) => {
          if (n.groupId && ownGroups.has(n.groupId)) return true;
          const stripped = stripFooter(n.text);
          const hit = panelPosts.some((p) => (p.text ?? "").trim() === stripped && p.kind === (n.media?.kind ?? "text")
            && ((n.media?.fileName ?? null) === (p.file_name ?? null) || n.media?.kind === "photo"));
          if (hit && n.groupId) ownGroups.add(n.groupId);
          return hit;
        };

        // Forward one single post (text or one file) — the pre-album behaviour.
        const forwardSingle = async (norm: NormalizedPost): Promise<void> => {
          const media = norm.media;
          const text = norm.text;
          const postId = uid();
          const missing: { name: string; size?: number; reason: string }[] = [];
          let fileBytes: Uint8Array | null = null;
          const fileName = media?.fileName ?? `file_${norm.messageId}`;
          if (media) {
            if (isOversizeForTelegramDownload(media.size)) {
              missing.push({ name: fileName, size: media.size, reason: "فایل بزرگ‌تر از ۲۰ مگابایت است و ربات تلگرام آن را تحویل نمی‌دهد" });
            } else {
              fileBytes = await downloadTelegramFile(token, media.fileId, downloadTimeoutMs(media.size));
              if (!fileBytes) missing.push({ name: fileName, size: media.size, reason: "دانلود از تلگرام ناموفق بود" });
            }
          }
          await env.DB.prepare("INSERT INTO posts (id, user_id, source, telegram_message_id, text, kind, file_name, status, missing_files, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .bind(postId, userId, "telegram", norm.messageId, text, media?.kind ?? "text", fileName, "published", JSON.stringify(missing), Date.now()).run();
          if (fileBytes && media) {
            await deliver(env, userId, { id: postId, text, kind: media.kind, file_name: fileName },
              [{ kind: media.kind, bytes: fileBytes, name: fileName, mime: "application/octet-stream" }]);
          } else if (media) {
            // Missing media: deliveries FAILED with the reason — never "sent", never caption-only.
            for (const p of ["bale", "rubika", "eitaa"]) {
              await env.DB.prepare("INSERT INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
                .bind(uid(), postId, p, "failed", missing[0]?.reason ?? "فایل ناقص", 0, Date.now()).run();
            }
          } else {
            await deliver(env, userId, { id: postId, text, kind: "text", file_name: null }, []);
          }
          forwarded.push(norm.messageId);
          forwardedSet.add(norm.messageId);
          count++;
        };

        // Forward one complete album as ONE grouped post.
        const forwardAlbum = async (group: Extract<PendingEntry, { type: "group" }>): Promise<void> => {
          const items = group.items;
          const caption = items.map((i) => i.text).find((t) => t) ?? "";
          const postId = uid();
          const missing: { name: string; size?: number; reason: string }[] = [];
          const downloaded: { kind: string; bytes: Uint8Array; name: string; mime: string }[] = [];
          for (const item of items) {
            const media = item.media;
            if (!media) continue;
            const fileName = media.fileName ?? (media.kind === "photo" ? `photo_${item.messageId}.jpg` : media.kind === "video" ? `video_${item.messageId}.mp4` : `file_${item.messageId}`);
            if (isOversizeForTelegramDownload(media.size)) {
              missing.push({ name: fileName, size: media.size, reason: "فایل بزرگ‌تر از ۲۰ مگابایت است و ربات تلگرام آن را تحویل نمی‌دهد" });
              continue;
            }
            const bytes = await downloadTelegramFile(token, media.fileId, downloadTimeoutMs(media.size));
            if (!bytes) { missing.push({ name: fileName, size: media.size, reason: "دانلود از تلگرام ناموفق بود" }); continue; }
            downloaded.push({ kind: media.kind, bytes, name: fileName, mime: "application/octet-stream" });
          }
          const firstName = downloaded[0]?.name ?? `album_${items[0]?.messageId ?? 0}`;
          await env.DB.prepare("INSERT INTO posts (id, user_id, source, telegram_message_id, text, kind, file_name, status, missing_files, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .bind(postId, userId, "telegram", items[0]?.messageId ?? null, caption, "album", firstName, "published", JSON.stringify(missing), Date.now()).run();
          if (downloaded.length === 0) {
            // Nothing downloadable: deliveries FAILED — never caption-only.
            for (const p of ["bale", "rubika", "eitaa"]) {
              await env.DB.prepare("INSERT INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
                .bind(uid(), postId, p, "failed", missing[0]?.reason ?? "فایل ناقص", 0, Date.now()).run();
            }
          } else {
            await deliver(env, userId, { id: postId, text: caption, kind: "album", file_name: firstName }, downloaded);
          }
          for (const item of items) { forwarded.push(item.messageId); forwardedSet.add(item.messageId); }
          count++;
        };

        // Ingest this poll's updates into the queue, in Telegram order.
        for (const upd of updates) {
          maxOffset = Math.max(maxOffset, upd.update_id);
          const post = upd.channel_post;
          if (!post || forwardedSet.has(post.message_id)) continue;
          const norm = normalizeChannelPost(post, upd.update_id);
          if (isOwnCopy(norm)) { forwarded.push(post.message_id); forwardedSet.add(post.message_id); continue; }
          if (norm.groupId) {
            groupsSeenThisPoll.add(norm.groupId);
            const existing = queue.find((e): e is Extract<PendingEntry, { type: "group" }> => e.type === "group" && e.groupId === norm.groupId);
            if (existing) {
              if (!existing.items.some((i) => i.messageId === norm.messageId)) existing.items.push(norm);
              existing.items.sort((a, b) => a.messageId - b.messageId);
              existing.lastSeenAt = Date.now();
            } else {
              queue.push({ type: "group", groupId: norm.groupId, items: [norm], createdAt: Date.now(), lastSeenAt: Date.now() });
            }
          } else if (!queue.some((e) => e.type === "single" && e.post.messageId === norm.messageId)) {
            queue.push({ type: "single", post: norm });
          }
        }

        // Process the queue in order; stop at the first incomplete album
        // (everything behind it waits for the next poll, order preserved).
        const remaining: PendingEntry[] = [];
        let blocked = false;
        for (const entry of queue) {
          if (blocked) { remaining.push(entry); continue; }
          try {
            if (entry.type === "single") {
              await forwardSingle(entry.post);
            } else {
              const complete = entry.items.length >= 10
                || (Date.now() - entry.createdAt > 10 * 60 * 1000)
                || (entry.createdAt < pollStart && !groupsSeenThisPoll.has(entry.groupId));
              if (!complete) { blocked = true; remaining.push(entry); continue; }
              await forwardAlbum(entry);
            }
          } catch (e) {
            // One bad entry must not stall the whole poll: record it and move on.
            await env.DB.prepare("UPDATE smart_state SET last_note=? WHERE user_id = ?")
              .bind("خطا در فوروارد یک پست: " + String(e), userId).run();
            remaining.push(entry);
          }
        }
        await env.DB.prepare("UPDATE smart_state SET telegram_offset=?, forwarded_ids=?, pending_queue=?, last_run_at=?, last_note=?, poll_lock_until=0 WHERE user_id = ?")
          .bind(maxOffset, JSON.stringify(forwarded.slice(-500)), JSON.stringify(remaining), Date.now(), count ? `${count} پست تازه فوروارد شد` : (remaining.length ? "آلبوم در حال کامل شدن است — در بررسی بعد فوروارد می‌شود." : "پست تازه‌ای در کانال تلگرام نیست."), userId).run();
      } catch (e) {
        await env.DB.prepare("UPDATE smart_state SET last_note=?, poll_lock_until=0 WHERE user_id = ?").bind("خطا در بررسی: " + String(e), userId).run();
      }
    }
  },
};
