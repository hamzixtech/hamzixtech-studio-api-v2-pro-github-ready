# HamzixTech Studio API v2 Pro

Website ke AI tools ke liye apni API — Cloudflare Workers AI par, **bilkul muft**.
Browser mein koi key nahi jati: visitors sirf tayyar endpoints call kar sakte hain,
system prompts server par locked hain, har visitor par rate limit + roz ki had hai.
Ye **aik hi final version** hai — baar baar upload ki zaroorat nahi.

## Kya kya hai (v2 Pro)

### 20 AI tools — `POST /v1/tools/<tool>`
ai-writer · paraphraser · grammar-checker · summarizer · translator · email-writer ·
caption-generator · story-generator · business-name · slogan · ad-copy · code-helper ·
homework-solver · chat · roman-urdu · image-describe (vision) · ocr-ai (vision) ·
resume-helper · cover-letter · blog-idea

Har tool: professional system prompt + **format rules** + **few-shot misal** +
silent quality self-check. Options: `language` en|ur|roman-urdu|ar|fr|es,
`tone`, `length` short|medium|long, `stream: true` (lafz-ba-lafz jawab, har text
tool par; stream fail ho to khud JSON jawab), `redact_pii: true`.
Vision tools ke liye `image_base64` (max 2.5 MB).

### Document Q&A + summary
- `POST /v1/documents/ask` — `{document, question}` document se hi jawab
  (embeddings se relevant hisay chun kar, RAG-lite; jawab document mein na ho
  to saaf keh deta hai)
- `POST /v1/documents/summarize` — lambi document ka map-reduce summary
- Document ka **extracted text** bhejen (PDF text website browser mein nikaalti
  hai, file upload nahi hoti). Max 60,000 characters.

### Voice
- `POST /v1/audio/transcriptions` — Whisper, awaz se text (Urdu bhi),
  `audio_base64` max 4 MB, public had 5/day per visitor
- `POST /v1/audio/speech` — text se awaz (WAV ya `format:"json"` base64),
  max 500 characters, public had 10/day. **Sachai:** muft model mein sirf
  English/Spanish/French awaz hai, Urdu voice abhi nahi — API saaf bata deti hai.

### Image generation
- `POST /v1/images/generate` — public, **sakht had 2/day per visitor**,
  global cap 100/day, style: photo|illustration|3d|logo|poster, safety filter
- `POST /v1/images/generations` — key wala version (visitor cap nahi)

### Admin + docs
- `/admin` — dashboard page: admin key se login, usage per tool, aaj ki had
  baqi, model health, limits (key sirf browser tab mein rehti hai)
- `/docs`, `/playground` (tool + document + image test), `/status`, `/health`
- `/openapi.json` — mukammal OpenAPI 3 spec
- Errors bilingual: `message` English + `message_ur` Roman Urdu

### Key wale endpoints (server-to-server)
- `POST /v1/chat/completions` (scope: chat) · `POST /v1/embeddings` (embeddings)
- `GET /v1/usage`, `GET /v1/admin/stats` (admin)
- Key holders public endpoints bhi baghair visitor cap ke call kar sakte hain
  (scopes: tools, documents, audio, images)

## Boss ke steps — sirf AIK upload

1. GitHub par naya repo banayen: `hamzixtech-studio-api` — is ZIP ki **tamam
   files** (folders samait, `.github` bhi) upload karke **Commit** kar dein.
2. Bhai ke Cloudflare account mein **Workers & Pages → Create → Workers →
   Import a repository** se ye repo connect karen. Worker ka naam
   `hamzixtech-studio-api` rakhen. Build command khaali,
   deploy command: `npx wrangler deploy`
3. Deploy ho jaye to Worker khol kar **Settings → Variables and Secrets** mein
   secret add karen:
   - `STUDIO_API_KEY` = aik lambi random key (khud banayen, kisi ko na bhejen,
     chat mein na likhen) — yehi admin dashboard ki key hai
4. Browser mein `https://hamzixtech-studio-api.<subdomain>.workers.dev/health`
   kholen — `version: 2.0.0` aana chahiye. `/playground` par test karen,
   `/admin` par key daal kar dashboard dekhen.
5. API ka link Muse ko bata dein — phir website ke AI tools is se jor diye
   jayenge. Us ke baad aap ko dobara upload nahi karna parega.

## Optional settings

- **KV namespace** (recommended): Cloudflare mein KV bana kar `wrangler.toml`
  mein commented block uncomment karke id dal dein — counters/cache restart ke
  baad bhi mehfooz. Na ho to memory fallback chalta hai.
- **Custom domain** `api.hamzixtechstudio.dpdns.org`: boss ke Cloudflare DNS
  mein CNAME `api` → `hamzixtech-studio-api.<bhai-subdomain>.workers.dev`
  (proxy OFF / DNS only). Code change nahi chahiye. Tafseel `wrangler.toml` mein.
- **Client keys**: secret `CLIENT_KEYS_JSON`
  `[{"id":"client-1","key_hash":"SHA256_HEX","scopes":["tools","documents"],"daily_limit":500}]`
- **HMAC**: secret `HMAC_SECRET` se key wali requests par signature lazmi.
- Limits `wrangler.toml` vars se: rate, visitor/global had, image/voice caps.

## Security

- Public mode sirf `hamzixtechstudio.dpdns.org` (+ www, localhost) origin se
- System prompts server par locked; firewall English + Roman Urdu injection rokta hai
- Per-IP rate limit, roz ki visitor had, global had, payload had har endpoint par
- Mehngi features (image/voice) par alag sakht caps; image prompt safety filter
- Admin/client keys sirf secrets mein, timing-safe compare, scopes ke saath
- Pages par CSP + security headers; key kisi page mein leak nahi hoti (test se verified)
- PII redaction option: email/phone/CNIC/card pehle chhup jata hai

## Sachai / limits

- Cloudflare Workers AI ki muft roz ki had (neurons/day) hai; had khatam ho to
  API dostana error degi aur agle din khud theek ho jayegi. Cache, visitor had
  aur sakht image/voice caps is had ko bachate hain.
- Origin check browser ke liye hai; technical banda header bana kar call kar
  sakta hai — asal hifazat rate limit + roz ki had hai, is liye sakht rakhi hai.
- Text-to-speech mein Urdu awaz muft model mein nahi hai (English/Spanish/French hai).
- Document Q&A extracted text par hai; scanned PDF ke liye pehle OCR tool se
  text nikaal kar bhejen.
- KV na ho to counters Worker restart par reset ho sakte hain.

## Test

`npm test` — 27 tests (mock AI, koi key nahi chahiye). `npm run check` syntax.
