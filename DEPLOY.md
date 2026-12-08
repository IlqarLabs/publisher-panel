# Deploy — Publisher Panel on Cloudflare (Free tier)

## 0. پیش‌نیاز
- حساب Cloudflare با ایمیل `javad.rashidi.1995@gmail.com` (وارد شده: داشبورد https://dash.cloudflare.com/1a7adfd2b1205e1cfb5b326edb3d8c48/home)
- Node 18+ و `npm i -g wrangler` یا `npx wrangler`
- **بدون R2 (نسخه 0.2):** R2 برای فعال‌سازی کارت بانکی می‌خواهد و مالک کارتی ندارد — این نسخه هیچ باکت R2 نمی‌سازد و نیازی به آن ندارد. فایل‌ها مستقیم از Worker فوروارد می‌شوند.
- **گیت‌هاب:** ریپو ساخته شده است: https://github.com/IlqarLabs/publisher-panel (اپ GitHub «Meta Muse AI» روی سازمان IlqarLabs نصب شده، دسترسی All repositories).

## 1. پوش کد به گیت‌هاب
```bash
cd ~/workspace/cloudflare-panel
git add -A && git commit -m "Publisher Panel v0.2 — no R2, stream-through Worker"
git push origin main
```

## 2. ورود به Cloudflare و اتصال
```bash
export CLOUDFLARE_API_TOKEN="<token>"   # توکن «Wrangler Workers Deployment» (Workers/D1 Edit)
npx wrangler whoami
npx wrangler d1 list          # D1 موجود "ilqar" (d67a2996-…) — database_id آن از قبل در wrangler.toml است
npx wrangler d1 execute DB --remote --file=./migrations/0001_init.sql
# توجه: R2 در این نسخه نیست — دستور r2 bucket create لازم نیست.
```

## 3. Secrets (هرگز در گیت نروند)
```bash
npx wrangler secret put SESSION_SECRET   # رشته تصادفی 32+ بایت
npx wrangler secret put TOKEN_KEY        # openssl rand -base64 32
# ADMIN_EMAIL در wrangler.toml نیست؛ در داشبورد Workers → Settings → Variables بگذارید:
# ADMIN_EMAIL=javad.rashidi.1995@gmail.com
```

## 4. دیپلوی
```bash
npm install
npm run typecheck
npm run deploy
# آدرس: https://publisher-panel.<your-subdomain>.workers.dev
```

## 5. اولین ورود
1. `POST /api/setup` با `{email, password}` — حساب مالک ساخته می‌شود (فقط ADMIN_EMAIL).
2. وارد شوید، در «تنظیمات کانال‌ها» برای هر پلتفرم توکن + آدرس کانال را بدهید و «تست اتصال» بزنید:
   - تلگرام/بله: `@username` کافی است؛ ربات باید ادمین کانال باشد.
   - روبیکا: GUID کانال (c0…) — با دکمه «دریافت خودکار» در نسخه Muse گرفته می‌شود؛ در این نسخه GUID را از getUpdates (POST) بخوانید.
   - ایتا: توکن ایتایار + شناسه عددی کانال؛ ربات SENDER ایتایار باید ادمین کانال باشد.
3. یک پست آزمایشی کوچک بفرستید؛ بعد یک صوت و یک ویدیوی کوتاه.

## 6. دامنه اختصاصی (بعداً، اختیاری)
Workers → Custom Domains → `panel.ilqarlabs.com` (دامنه ilqarlabs.com هنوز ثبت نشده؛ اول دامنه را ثبت کنید، بعد DNS را به Cloudflare بدهید).

## 7. چه چیزی هنوز دستی است
- فرانت استاتیک: `public/index.html` با Workers Static Assets (بخش `[assets]` در wrangler.toml) سرو می‌شود — بدون R2.
- فشرده‌سازی واقعی ویدیو/صوت: `scripts/transcode.sh` (ffmpeg) — روی Worker انجام نمی‌شود.
- فروش/ثبت‌نام عمومی/پرداخت: در v1 نیست؛ معماری (user_id در همه جدول‌ها) آماده است.
