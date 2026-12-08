// Platform adapters — Telegram, Bale, Rubika, Eitaa (via EitaaYar).
// Ported behaviour from the Muse panel (pnl-ntshr-hmzmn), verified live 2026-12-06/07:
//  - Telegram: official Bot API, api.telegram.org/bot<token>/
//  - Bale: mirrors Telegram, tapi.bale.ai/bot<token>/ (same method names)
//  - Rubika: POST-only API, botapi.rubika.ir/v3/{token}/{method}; sendFile
//    takes the caption as `text`, NOT `caption` (verified fix 2026-12-06);
//    channel is addressed by GUID (c0...), never by username; getUpdates
//    is POST-only — a browser GET returns only the version string "1.0.67".
//  - Eitaa: NO official Bot API. Route is EitaaYar (eitaayar.ir): main API
//    token, its SENDER bot must be channel admin, channel id is numeric.
//    EitaaYar is send-only (no edit/delete), has NO sendAudio method and
//    NO title/performer parameter (Title is only shown inside the EitaaYar
//    dashboard). Audio therefore goes via sendFile and Eitaa renders it
//    from the uploaded file name + ID3 tags — see media.ts. EitaaYar is
//    credit-based; a credit error must be surfaced, never silently swallowed.

export type Platform = "telegram" | "bale" | "rubika" | "eitaa";
export type MediaKind = "text" | "photo" | "audio" | "video" | "document";

export interface SendInput {
  text: string; // caption / message text (already footer-deduped, see buttons.ts)
  kind: MediaKind;
  file?: { bytes: Uint8Array; name: string; mime: string };
  buttons?: { text: string; url: string }[]; // Telegram + Bale only (inline keyboards)
  title?: string; // audio title (Telegram/Bale performer/title params)
  performer?: string; // audio artist
  duration?: number; // audio seconds
  thumb?: Uint8Array; // audio cover (Telegram/Bale thumb)
}

export interface SendResult {
  ok: boolean;
  externalId?: string;
  error?: string;
  retryable?: boolean; // network/timeout/5xx — safe to retry; 4xx validation is not
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; json: any }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    let json: any = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    return { status: res.status, json };
  } finally { clearTimeout(t); }
}

/** Telegram-style send (Telegram + Bale share this shape). */
async function telegramStyleSend(base: string, token: string, chatId: string, input: SendInput): Promise<SendResult> {
  const cap = input.text.length > 1024 && input.kind !== "text";
  // Captions >1024 chars: file first, long text as a separate message (mirrors Telegram).
  const caption = cap ? input.text.slice(0, 1024) : input.text;
  const followUp = cap ? input.text.slice(1024) : null;

  const form = new FormData();
  form.append("chat_id", chatId);
  if (input.buttons?.length) {
    form.append("reply_markup", JSON.stringify({ inline_keyboard: input.buttons.map((b) => [{ text: b.text, url: b.url }]) }));
  }
  let method = "sendMessage";
  if (input.kind === "text") {
    form.append("text", input.text);
  } else {
    method = { photo: "sendPhoto", audio: "sendAudio", video: "sendVideo", document: "sendDocument" }[input.kind];
    if (!input.file) return { ok: false, error: "فایل ضمیمه نشده است", retryable: false };
    form.append({ photo: "photo", audio: "audio", video: "video", document: "document" }[input.kind],
      new Blob([input.file.bytes], { type: input.file.mime }), input.file.name);
    form.append("caption", caption);
    if (input.kind === "audio") {
      if (input.title) form.append("title", input.title);
      if (input.performer) form.append("performer", input.performer);
      if (input.duration) form.append("duration", String(input.duration));
      if (input.thumb) form.append("thumb", new Blob([input.thumb], { type: "image/jpeg" }), "cover.jpg");
    }
  }
  // A 20–50 MB file upload to Telegram/Bale routinely exceeds 30s, so a
  // media send gets 60s per attempt (text stays at 30s). The old 30s cap
  // made large composer uploads fail on every attempt.
  const timeoutMs = input.file ? 60_000 : 30_000;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { status, json } = await fetchJson(`${base}/bot${token}/${method}`, { method: "POST", body: form }, timeoutMs);
      if (json?.ok) {
        const id = String(json.result?.message_id ?? "");
        if (followUp) {
          await fetchJson(`${base}/bot${token}/sendMessage`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: followUp }),
          }, 20_000);
        }
        return { ok: true, externalId: id };
      }
      const retryable = status >= 500 || status === 429;
      if (!retryable) return { ok: false, error: json?.description ?? `خطای ${status}`, retryable: false };
      await sleep(1000 * (attempt + 1));
    } catch (e) {
      if (attempt === 2) return { ok: false, error: "ارتباط با سرور پیام‌رسان برقرار نشد یا مهلتش تمام شد؛ دوباره تلاش کنید.", retryable: true };
      await sleep(1000 * (attempt + 1));
    }
  }
  return { ok: false, error: "ارسال ناموفق بود", retryable: true };
}

/** Rubika send. sendFile caption field is `text` (NOT `caption`). */
async function rubikaSend(token: string, chatId: string, input: SendInput): Promise<SendResult> {
  const base = `https://botapi.rubika.ir/v3/${token}`;
  if (input.kind === "text") {
    const { json } = await fetchJson(`${base}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: input.text }),
    }, 20_000);
    return json?.data ? { ok: true, externalId: String(json.data.message_id ?? "") } : { ok: false, error: "روبیکا خطا داد", retryable: false };
  }
  if (!input.file) return { ok: false, error: "فایل ضمیمه نشده است", retryable: false };
  // 1) request upload address, 2) upload bytes, 3) sendFile — fresh URL per attempt, max 3.
  const methodByKind = { photo: "sendImage", audio: "sendMusic", video: "sendVideo", document: "sendFile" } as const;
  const fileField = { photo: "image", audio: "music", video: "video", document: "file" } as const;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const up = await fetchJson(`${base}/requestSendFile`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ file_name: input.file.name, mime: input.file.mime, size: input.file.bytes.length }),
      }, 30_000);
      const uploadUrl = up.json?.data?.upload_url ?? up.json?.data?.url;
      const fileId = up.json?.data?.file_id ?? up.json?.data?.id;
      if (!uploadUrl || !fileId) return { ok: false, error: "روبیکا آدرس آپلود نداد", retryable: true };
      const upRes = await fetch(uploadUrl, { method: "PUT", body: input.file.bytes, headers: { "content-type": input.file.mime } });
      if (!upRes.ok) continue;
      const send = await fetchJson(`${base}/${methodByKind[input.kind]}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, [fileField[input.kind]]: fileId, text: input.text.slice(0, 1024) }),
      }, 30_000);
      if (send.json?.data) return { ok: true, externalId: String(send.json.data.message_id ?? "") };
      const msg = JSON.stringify(send.json ?? {});
      if (msg.includes("INVALID_INPUT")) return { ok: false, error: "روبیکا ورودی را نپذیرفت (INVALID_INPUT)", retryable: false };
    } catch { /* retry with a fresh upload URL */ }
    await sleep(1000 * (attempt + 1));
  }
  return { ok: false, error: "روبیکا در دسترس نبود؛ دوباره تلاش کنید.", retryable: true };
}

/** Eitaa via EitaaYar — send-only. No sendAudio, no title/performer params.
 *  Root cause of the 2026-12-08 failure (post «یانور», text-only): this
 *  function sent EVERYTHING — including plain text — to /sendFile with no
 *  file attached, and EitaaYar rejected it. Text must go to /sendMessage.
 *  Two more bugs hid the real cause: (1) EitaaYar answers in Telegram
 *  shape {ok, error_code, description} — the code only read json.message,
 *  so the real error was swallowed and replaced by a generic fallback;
 *  (2) the documented URL form is /api/TOKEN/METHOD — token in the path,
 *  not only in the body. Both are fixed here. */
export async function eitaaSend(apiUrl: string, token: string, channelId: string, input: SendInput): Promise<SendResult> {
  const endpoint = apiUrl.replace(/\/$/, "");
  const isText = input.kind === "text" || !input.file;
  const method = isText ? "sendMessage" : "sendFile";
  // Text: 3 attempts x 20s; file: 2 attempts (size-based timeout). Transient/5xx only.
  const attempts = isText ? 3 : 2;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const form = new FormData();
      form.append("token", token);
      form.append("chat_id", channelId);
      form.append("text", input.text);
      if (!isText && input.file) form.append("file", new Blob([input.file.bytes], { type: input.file.mime }), input.file.name);
      const { status, json } = await fetchJson(`${endpoint}/${token}/${method}`, { method: "POST", body: form },
        isText ? 20_000 : 60_000);
      if (json?.ok || json?.status === "ok") return { ok: true };
      if (status >= 500) { await sleep(1000 * (attempt + 1)); continue; }
      // EitaaYar error shape is Telegram-like: {ok:false, error_code, description}.
      const detail = json?.description ?? json?.message ?? json?.error ?? null;
      const code = json?.error_code ?? status;
      if (code === 401 || code === 403) return { ok: false, error: `توکن ایتایار معتبر نیست (خطای ${code}) — توکن را دوباره وارد کنید`, retryable: false };
      return { ok: false, error: detail ? `ایتایار خطا داد (${code}): ${detail}` : `ایتایار خطا داد (کد ${code}) — اعتبار یا توکن را بررسی کنید`, retryable: false };
    } catch {
      if (attempt === attempts - 1) return { ok: false, error: "ارتباط با سرور ایتایار برقرار نشد یا مهلتش تمام شد؛ دوباره تلاش کنید.", retryable: true };
      await sleep(1000 * (attempt + 1));
    }
  }
  return { ok: false, error: "ارسال به ایتا ناموفق بود", retryable: true };
}

export interface MediaGroupFile { kind: "photo" | "video"; bytes: Uint8Array; name: string; mime: string }
export interface MediaGroupInput {
  text: string; // caption (already footer-deduped); only the first item carries it
  files: { kind: string; bytes: Uint8Array; name: string; mime: string }[];
  buttons?: { text: string; url: string }[]; // Telegram + Bale only
}

async function deleteTelegramMessage(base: string, token: string, chatId: string, messageId: number): Promise<void> {
  try {
    await fetchJson(`${base}/bot${token}/deleteMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    }, 15_000);
  } catch { /* best effort — the singles are already the failure mode */ }
}

/** Real sendMediaGroup (Telegram + Bale). Verifies the response is ONE
 *  group: result must be an array with exactly one message per item and a
 *  single shared media_group_id. If the platform instead returns split
 *  singles (different media_group_id per message, or a short array), the
 *  singles are deleted and the group is sent once more; a second split
 *  is reported as a failure instead of leaving singles behind. */
async function telegramStyleSendMediaGroup(base: string, token: string, chatId: string, input: MediaGroupInput): Promise<SendResult> {
  const files = input.files.filter((f) => f.kind === "photo" || f.kind === "video") as MediaGroupFile[];
  if (files.length !== input.files.length) return { ok: false, error: "آلبوم فقط عکس و ویدیو را گروهی می‌فرستد", retryable: false };
  const caption = input.text.length > 1024 ? input.text.slice(0, 1024) : input.text;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("media", JSON.stringify(files.map((f, i) => ({
        type: f.kind, media: `attach://f${i}`, ...(i === 0 && caption ? { caption } : {}),
      }))));
      if (input.buttons?.length) {
        form.append("reply_markup", JSON.stringify({ inline_keyboard: input.buttons.map((b) => [{ text: b.text, url: b.url }]) }));
      }
      files.forEach((f, i) => form.append(`f${i}`, new Blob([f.bytes], { type: f.mime }), f.name));
      const { status, json } = await fetchJson(`${base}/bot${token}/sendMediaGroup`, { method: "POST", body: form }, 60_000);
      if (!json?.ok || !Array.isArray(json.result)) {
        if (status >= 500 || status === 429) { await sleep(1000 * (attempt + 1)); continue; }
        return { ok: false, error: json?.description ?? `خطای ${status}`, retryable: false };
      }
      const msgs: any[] = json.result;
      const groupIds = new Set(msgs.map((m) => m.media_group_id).filter(Boolean));
      const split = msgs.length !== files.length || groupIds.size > 1;
      if (!split) return { ok: true, externalId: String(msgs[0]?.message_id ?? "") };
      // Split singles: delete them, then re-send grouped once.
      for (const m of msgs) if (m.message_id) await deleteTelegramMessage(base, token, chatId, Number(m.message_id));
      if (attempt === 0) continue;
      return { ok: false, error: "پلتفرم آلبوم را تکی فرستاد؛ گروهی ارسال نشد", retryable: true };
    } catch {
      if (attempt === 0) { await sleep(1000); continue; }
      return { ok: false, error: "ارتباط با سرور پیام‌رسان برقرار نشد یا مهلتش تمام شد؛ دوباره تلاش کنید.", retryable: true };
    }
  }
  return { ok: false, error: "ارسال آلبوم ناموفق بود", retryable: true };
}

/** Send an album to one platform. Telegram + Bale: real sendMediaGroup
 *  (verified, see above). Rubika + Eitaa have no album method: consecutive
 *  files, caption only on the first, no extra message between them. */
export async function sendMediaGroup(platform: Platform, creds: { token: string; chatId: string; eitaaApiUrl?: string }, input: MediaGroupInput): Promise<SendResult> {
  if ((platform === "telegram" || platform === "bale") && input.files.every((f) => f.kind === "photo" || f.kind === "video")) {
    const base = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
    return telegramStyleSendMediaGroup(base, creds.token, creds.chatId, input);
  }
  // Rubika / Eitaa (no album method), and mixed-kind groups: sequential,
  // caption only on the first file, no extra message between files.
  let firstId: string | undefined;
  for (let i = 0; i < input.files.length; i++) {
    const f = input.files[i];
    const res = await sendToPlatform(platform, creds, {
      text: i === 0 ? input.text : "", kind: f.kind as MediaKind,
      file: { bytes: f.bytes, name: f.name, mime: f.mime },
    });
    if (!res.ok) return { ok: false, error: res.error, retryable: res.retryable };
    if (i === 0) firstId = res.externalId;
  }
  return { ok: true, externalId: firstId };
}

export async function sendToPlatform(platform: Platform, creds: { token: string; chatId: string; eitaaApiUrl?: string }, input: SendInput): Promise<SendResult> {
  switch (platform) {
    case "telegram": return telegramStyleSend("https://api.telegram.org", creds.token, creds.chatId, input);
    case "bale": return telegramStyleSend("https://tapi.bale.ai", creds.token, creds.chatId, input);
    case "rubika": return rubikaSend(creds.token, creds.chatId, input);
    case "eitaa": return eitaaSend(creds.eitaaApiUrl ?? "https://eitaayar.ir/api", creds.token, creds.chatId, input);
  }
}

/** Connection test: Telegram/Bale getMe, Rubika getMe (POST), EitaaYar getMe.
 * Rubika getMe is a real method (rubika.ir/botapi/methods: POST, no params,
 * output field `bot`) — its response is {data:{bot:{username,...}}}, so the
 * name lives under data.bot, not data.username. */
export async function testConnection(platform: Platform, token: string, eitaaApiUrl?: string): Promise<{ ok: boolean; name?: string; error?: string }> {
  try {
    if (platform === "rubika") {
      const { json } = await fetchJson(`https://botapi.rubika.ir/v3/${token}/getMe`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, 20_000);
      const bot = json?.data?.bot ?? json?.data;
      if (json?.data && bot) return { ok: true, name: bot.username ?? bot.first_name ?? json.data.username };
      return { ok: false, error: "توکن روبیکا معتبر نیست" };
    }
    if (platform === "eitaa") {
      // Documented form: /api/TOKEN/getMe (token in the path). EitaaYar
      // errors are Telegram-shaped: {ok:false, error_code, description}.
      const base = (eitaaApiUrl ?? "https://eitaayar.ir/api").replace(/\/$/, "");
      const { json } = await fetchJson(`${base}/${token}/getMe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }, 20_000);
      if (json?.ok) return { ok: true };
      const detail = json?.description ?? json?.message ?? json?.error;
      return { ok: false, error: detail ? `ایتایار: ${detail} (کد ${json?.error_code ?? "؟"})` : "توکن ایتایار معتبر نیست" };
    }
    const base = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
    const { status, json } = await fetchJson(`${base}/bot${token}/getMe`, { method: "GET" }, 20_000);
    if (json?.ok) return { ok: true, name: json.result?.username };
    if (status === 401) return { ok: false, error: "توکن اشتباه است (خطای ۴۰۱ تلگرام/بله)" };
    return { ok: false, error: json?.description ?? "توکن معتبر نیست" };
  } catch {
    return { ok: false, error: "ارتباط برقرار نشد؛ دوباره تلاش کنید." };
  }
}
