# Deploy — Publisher Panel on Cloudflare (Free tier)

## 0. پیش‌نیاز
- حساب Cloudflare با ایمیل `javad.rashidi.1995@gmail.com` (وارد شده: داشبورد https://dash.cloudflare.com/1a7adfd2b1205e1cfb5b326edb3d8c48/home)
- Node 18+ و `npm i -g wrangler` یا `npx wrangler`
- **گیت‌هاب:** ریپو هنوز ساخته نشده است — GitHub App نمی‌تواند ریپو بسازد (403: «You need admin access to the organization»). مالک سازمان باید ریپو را بسازد:
  1. https://github.com/organizations/IlqarLabs/repositories/new → نام `publisher-panel` → Public → Create
  2. بعد کد این پوشه را پوش کنید (دستورها پایین)، یا در GitHub Desktop / وب، فایل‌ها را بارگذاری کنید.
  3. بعد از ساخت ریپو، در GitHub App نصب‌شده Muse، همان ریپو را انتخاب کنید تا دسترسی داشته باشد.

## 1. پوش کد به گیت‌هاب (بعد از ساخت ریپو)
```bash
cd ~/workspace/cloudflare-panel
git init && git add -A && git commit -m "Publisher Panel v0.1 — Cloudflare Workers + D1 + R2"
git branch -M main
git remote add origin https://github.com/IlqarLabs/publisher-panel.git
git push -u origin main
```

## 2. ورود به Cloudflare و اتصال
```bash
npx wrangler login            # مرورگر باز می‌شود؛ با همان ایمیل وارد شوید
npx wrangler d1 list          # D1 موجود "ilqar" را ببینید و database_id آن را در wrangler.toml بگذارید
# اگر ilqar برای کار دیگری است:
npx wrangler d1 create publisher-panel   # و database_id جدید را جایگزین کنید
npx wrangler r2 bucket create publisher-panel-files
npx wrangler d1 execute DB --remote --file=./migrations/0001_init.sql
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
- ساخت ریپو در گیت‌هاب (بند 0) — دسترسی App کافی نیست.
- `database_id` در wrangler.toml — بعد از `wrangler d1 list` جایگزین شود.
- فرانت استاتیک: `public/index.html` باید در R2 با کلید `__panel__/index.html` بارگذاری شود، یا با Pages/Workers Assets سرو شود (در v0.2 به Workers Static Assets منتقل می‌شود).
- فشرده‌سازی واقعی ویدیو/صوت: `scripts/transcode.sh` (ffmpeg) — روی Worker انجام نمی‌شود.
- فروش/ثبت‌نام عمومی/پرداخت: در v1 نیست؛ معماری (user_id در همه جدول‌ها) آماده است.
