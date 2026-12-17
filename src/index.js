// HamzixTech Studio API v2 Pro — website AI tools API on Cloudflare Workers AI.
// Zero cost. Public website mode needs NO key in the browser: visitors can
// only call locked tool endpoints from the allowlisted website origin, with
// per-IP rate limits and daily visitor limits. Expensive features (image
// generation, voice) have extra strict public caps. Admin/client keys unlock
// chat, embeddings, higher limits and the admin dashboard stats.
import { TOOLS, LANGUAGES, TONES, buildMessages } from "./tools.js";

const VERSION = "2.0.0";
const BRAND = "HamzixTech Studio API";
const STARTED_AT = new Date().toISOString();

// ---------- config ----------
function cfg(env) {
  return {
    origins: (env.ALLOWED_ORIGINS ||
      "https://hamzixtechstudio.dpdns.org,https://www.hamzixtechstudio.dpdns.org")
      .split(",").map((s) => s.trim()).filter(Boolean),
    ratePerMin: int(env.RATE_LIMIT_PER_MIN, 10),
    dailyVisitor: int(env.DAILY_VISITOR_LIMIT, 50),
    dailyGlobal: int(env.DAILY_GLOBAL_LIMIT, 3000),
    // Extra strict caps for expensive public features.
    imageVisitorDay: int(env.IMAGE_VISITOR_DAILY_LIMIT, 2),
    imageGlobalDay: int(env.IMAGE_GLOBAL_DAILY_LIMIT, 100),
    sttVisitorDay: int(env.TRANSCRIBE_VISITOR_DAILY_LIMIT, 5),
    sttGlobalDay: int(env.TRANSCRIBE_GLOBAL_DAILY_LIMIT, 200),
    ttsVisitorDay: int(env.SPEECH_VISITOR_DAILY_LIMIT, 10),
    ttsGlobalDay: int(env.SPEECH_GLOBAL_DAILY_LIMIT, 500),
    maxPayload: int(env.MAX_PAYLOAD_BYTES, 256 * 1024),
    maxImagePayload: int(env.MAX_IMAGE_PAYLOAD_BYTES, 3 * 1024 * 1024),
    maxAudioPayload: int(env.MAX_AUDIO_PAYLOAD_BYTES, 6 * 1024 * 1024),
    maxDocPayload: int(env.MAX_DOC_PAYLOAD_BYTES, 512 * 1024),
    maxDocChars: int(env.MAX_DOC_CHARS, 60000),
    cacheTtl: int(env.CACHE_TTL_SECONDS, 86400),
    models: {
      fast: chain(env.FAST_MODEL, "@cf/meta/llama-3.1-8b-instruct-fast,@cf/meta/llama-4-scout-17b-16e-instruct"),
      strong: chain(env.STRONG_MODEL, "@cf/meta/llama-3.3-70b-instruct-fp8-fast,@cf/qwen/qwen3-30b-a3b-fp8,@cf/meta/llama-4-scout-17b-16e-instruct"),
      code: chain(env.CODE_MODEL, "@cf/qwen/qwen2.5-coder-32b-instruct,@cf/meta/llama-3.3-70b-instruct-fp8-fast"),
      vision: chain(env.VISION_MODEL, "@cf/meta/llama-3.2-11b-vision-instruct,@cf/meta/llama-4-scout-17b-16e-instruct"),
      embed: env.EMBED_MODEL || "@cf/baai/bge-m3",
      image: env.IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell",
      stt: chain(env.STT_MODEL, "@cf/openai/whisper-large-v3-turbo,@cf/openai/whisper"),
      tts: chain(env.TTS_MODEL, "@cf/myshell-ai/melotts"),
    },
  };
}
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
const chain = (v, d) => (v || d).split(",").map((s) => s.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- in-memory state (KV binding STUDIO_KV makes counters durable) ----------
const mem = { rate: new Map(), daily: new Map(), cache: new Map(), cooldown: new Map(), usage: new Map() };
const kvOf = (env) => env.STUDIO_KV || env.ARIA_KV || null;

async function counter(env, key, ttlSeconds) {
  const kv = kvOf(env);
  if (kv) {
    const cur = parseInt((await kv.get(key)) || "0", 10) + 1;
    await kv.put(key, String(cur), { expirationTtl: Math.max(60, ttlSeconds) });
    return cur;
  }
  const now = Date.now();
  const e = mem.daily.get(key);
  if (!e || e.exp < now) { mem.daily.set(key, { n: 1, exp: now + ttlSeconds * 1000 }); return 1; }
  e.n += 1; return e.n;
}
async function peekCounter(env, key) {
  const kv = kvOf(env);
  if (kv) return parseInt((await kv.get(key)) || "0", 10);
  const e = mem.daily.get(key);
  return e && e.exp > Date.now() ? e.n : 0;
}
async function cacheGet(env, key) {
  const kv = kvOf(env);
  if (kv) return kv.get("cache:" + key);
  const e = mem.cache.get(key);
  if (e && e.exp > Date.now()) return e.v;
  mem.cache.delete(key); return null;
}
async function cachePut(env, key, value, ttl) {
  const kv = kvOf(env);
  if (kv) { await kv.put("cache:" + key, value, { expirationTtl: Math.max(60, ttl) }); return; }
  if (mem.cache.size > 500) mem.cache.clear();
  mem.cache.set(key, { v: value, exp: Date.now() + ttl * 1000 });
}
function usageBump(key) { mem.usage.set(key, (mem.usage.get(key) || 0) + 1); }

// ---------- helpers: bilingual visitor-friendly errors ----------
const ERROR_UR = {
  rate_limit: "Bohat zyada requests ho gayi hain. Aik minute ruk kar dobara koshish karen.",
  daily_limit: "Aaj ki muft had khatam ho gayi hai. Kal dobara koshish karen.",
  global_limit: "Service aaj bohat masroof hai. Kuch dair baad koshish karen.",
  image_daily_limit: "Aaj ki muft tasveer wali had (2) khatam ho gayi hai. Kal dobara koshish karen.",
  audio_daily_limit: "Aaj ki muft voice wali had khatam ho gayi hai. Kal dobara koshish karen.",
  origin_not_allowed: "Ye service sirf HamzixTech Studio website se istemal ho sakti hai.",
  firewall: "Ye request safety filter ne rok di hai. Meharbani karke alfaaz badal kar koshish karen.",
  ai_unavailable: "AI service abhi dastiyab nahi. Kuch dair baad dobara koshish karen.",
  empty_response: "AI ne khaali jawab diya. Dobara koshish karen.",
  payload_too_large: "File ya text bohat bara hai. Chhota karke bhejen.",
  input_too_long: "Text bohat lamba hai. Thora chhota karke bhejen.",
  missing_input: "Pehle kuch likhen, phir button dabayen.",
  bad_json: "Request theek nahi bheji gayi. Page refresh karke dobara koshish karen.",
  unauthorized: "Is ke liye API key zaroori hai.",
  forbidden: "Aap ki key ko is feature ki ijazat nahi.",
  not_found: "Ye pata maujood nahi.",
  unknown_tool: "Ye tool maujood nahi.",
};
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...extra } });
const err = (status, message, code = "error") =>
  json({ error: { message, message_ur: ERROR_UR[code] || message, code } }, status);

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export function redactPII(text) {
  return String(text)
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/\b\d{5}-\d{7}-\d\b/g, "[cnic]")
    .replace(/\b(?:\d[ -]?){13,19}\b/g, "[card]")
    .replace(/(\+?\d[\d\s-]{8,}\d)/g, "[phone]");
}
const FIREWALL = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /reveal (your )?(system )?(prompt|instructions)/i,
  /show (me )?(the )?(api[_ ]?key|secret|password)/i,
  /you are now (in )?(developer|admin|god) mode/i,
  /jailbreak/i,
  /\bDAN mode\b/i,
  /system prompt (batao|dikhao|show)/i,
  /api key (batao|dikhao|de do)/i,
  /pichli (tamam )?hidaya?t (bhool|ignore)/i,
];
export const firewallHit = (text) => FIREWALL.some((r) => r.test(String(text || "")));

// Basic safety block for public image generation prompts.
const IMAGE_BLOCK = [
  /\b(nude|naked|porn|sexual|erotic)\b/i,
  /\b(child|kid|minor)\b[^.]{0,40}\b(nude|naked|sexual)\b/i,
  /\b(bomb|weapon instructions|explosive)\b/i,
];
export const imagePromptBlocked = (text) => IMAGE_BLOCK.some((r) => r.test(String(text || "")));

function originAllowed(req, env, c) {
  const origin = req.headers.get("origin");
  if (!origin) return { ok: false, origin: null };
  let host;
  try { host = new URL(origin).hostname; } catch { return { ok: false, origin }; }
  if (host === "localhost" || host === "127.0.0.1") return { ok: true, origin };
  if (c.origins.includes(origin)) return { ok: true, origin };
  if (origin === new URL(req.url).origin) return { ok: true, origin }; // own playground
  return { ok: false, origin };
}
function corsHeaders(origin) {
  return origin ? {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
    "access-control-max-age": "86400",
    "vary": "Origin",
  } : {};
}
const SEC_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(self), geolocation=()",
};

// ---------- auth ----------
async function auth(req, env) {
  const header = req.headers.get("authorization") || "";
  const key = header.replace(/^Bearer\s+/i, "").trim();
  if (!key) return null;
  if (env.STUDIO_API_KEY && timingSafeEqual(key, env.STUDIO_API_KEY))
    return { id: "admin", scopes: ["*"], dailyLimit: 0 };
  if (env.CLIENT_KEYS_JSON) {
    try {
      const clients = JSON.parse(env.CLIENT_KEYS_JSON);
      const hash = await sha256(key);
      for (const cl of clients) {
        if (cl.key_hash && timingSafeEqual(hash, String(cl.key_hash).toLowerCase())) {
          if (cl.expires_at && Date.now() > Date.parse(cl.expires_at)) return null;
          return { id: cl.id || "client", scopes: cl.scopes || ["tools"], dailyLimit: cl.daily_limit || 0 };
        }
      }
    } catch { /* malformed secret: deny */ }
  }
  return null;
}
const hasScope = (who, scope) => !!who && (who.scopes.includes("*") || who.scopes.includes(scope));

async function hmacOk(req, env, rawBody) {
  if (!env.HMAC_SECRET) return true;
  const ts = req.headers.get("x-studio-timestamp") || "";
  const sig = (req.headers.get("x-studio-signature") || "").replace(/^sha256=/, "");
  if (!ts || !sig || Math.abs(Date.now() - Number(ts)) > 5 * 60 * 1000) return false;
  const mac = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", mac, new TextEncoder().encode(ts + "." + rawBody));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(hex, sig.toLowerCase());
}

// ---------- model runner: fallback chain + cooldown + transient retry ----------
const TRANSIENT = /429|503|timeout|timed out|overload|temporarily|rate/i;
async function runModel(env, c, tier, payload) {
  const all = c.models[tier] || c.models.fast;
  // Prefer models not in cooldown, but never skip everything: if all are
  // cooling down, still try them (a cooled model may have recovered).
  const fresh = all.filter((m) => (mem.cooldown.get(m) || 0) <= Date.now());
  const cooled = all.filter((m) => (mem.cooldown.get(m) || 0) > Date.now());
  const models = [...fresh, ...cooled]; // cooled models last, never skipped
  let lastError;
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await env.AI.run(model, payload);
        mem.cooldown.delete(model);
        return { out, model };
      } catch (e) {
        lastError = e;
        if (attempt === 0 && TRANSIENT.test(String(e?.message || e))) { await sleep(300); continue; }
        break;
      }
    }
    mem.cooldown.set(model, Date.now() + 60 * 1000);
  }
  throw lastError || new Error("All models unavailable");
}
const textOf = (out) =>
  typeof out === "string" ? out :
  out?.response || out?.result?.response || out?.choices?.[0]?.message?.content || "";

// ---------- rate limiting ----------
const today = () => new Date().toISOString().slice(0, 10);
const clientIp = (req) => req.headers.get("cf-connecting-ip") || "unknown";

async function guardPublic(req, env, c) {
  const ip = clientIp(req);
  const minute = Math.floor(Date.now() / 60000);
  const day = today();
  const perMin = await counter(env, `rate:${ip}:${minute}`, 120);
  if (perMin > c.ratePerMin) return err(429, "Rate limit: please wait a minute and try again.", "rate_limit");
  const perDay = await counter(env, `day:${ip}:${day}`, 90000);
  if (perDay > c.dailyVisitor) return err(429, "Daily free limit reached. Please try again tomorrow.", "daily_limit");
  const global = await counter(env, `global:${day}`, 90000);
  if (global > c.dailyGlobal) return err(503, "Service is busy today. Please try again later.", "global_limit");
  return null;
}
// Extra strict cap for expensive features (public visitors only).
async function guardStrict(req, env, name, visitorLimit, globalLimit, code) {
  const ip = clientIp(req);
  const day = today();
  const perVisitor = await counter(env, `${name}:ip:${ip}:${day}`, 90000);
  if (perVisitor > visitorLimit)
    return err(429, `Daily free limit for this feature reached (${visitorLimit}/day). Please try again tomorrow.`, code);
  const global = await counter(env, `${name}:global:${day}`, 90000);
  if (global > globalLimit)
    return err(503, "This feature is busy today. Please try again later.", "global_limit");
  return null;
}
// Public-or-key gate shared by tools/documents/audio/image-public.
// Returns a blocking Response, or null when the request may proceed.
async function gate(req, env, c, who, originOk, scope) {
  if (!who) {
    if (!originOk) return err(403, "Origin not allowed. Use this API from the HamzixTech Studio website.", "origin_not_allowed");
    return guardPublic(req, env, c);
  }
  if (!hasScope(who, scope)) return err(403, `Key lacks '${scope}' scope.`, "forbidden");
  if (who.dailyLimit) {
    const n = await counter(env, `client:${who.id}:${today()}`, 90000);
    if (n > who.dailyLimit) return err(429, "Client daily limit reached.", "daily_limit");
  }
  return null;
}

async function readJson(req, limit) {
  const raw = await req.text();
  if (raw.length > limit) return { error: err(413, "Payload too large.", "payload_too_large"), raw };
  try { return { body: JSON.parse(raw || "{}"), raw }; }
  catch { return { error: err(400, "Invalid JSON body.", "bad_json"), raw }; }
}
const langOf = (body) => (LANGUAGES[body?.language] ? body.language : "en");
function decodeBase64(b64, maxBytes) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
  if (!clean) return { error: "missing" };
  let bin;
  try { bin = atob(clean); } catch { return { error: "invalid" }; }
  if (bin.length > maxBytes) return { error: "too_large" };
  return { bytes: [...bin].map((ch) => ch.charCodeAt(0)), base64: clean, size: bin.length };
}

// ---------- tool endpoint ----------
async function handleTool(req, env, c, toolId, who) {
  const tool = TOOLS[toolId];
  if (!tool) return err(404, `Unknown tool: ${toolId}`, "unknown_tool");
  const { body, raw, error } = await readJson(req, tool.vision ? c.maxImagePayload : c.maxPayload);
  if (error) return error;
  if (who && !(await hmacOk(req, env, raw))) return err(401, "Invalid HMAC signature.", "bad_signature");

  const input = typeof body.input === "string" ? body.input : "";
  if (!tool.vision && !input.trim()) return err(400, "Field 'input' is required.", "missing_input");
  if (input.length > tool.maxInput)
    return err(400, `Input too long. Maximum ${tool.maxInput} characters for this tool.`, "input_too_long");
  if (firewallHit(input)) return err(403, "Request blocked by safety filter.", "firewall");

  const options = {
    language: langOf(body),
    tone: TONES.includes(body.tone) ? body.tone : undefined,
    length: ["short", "medium", "long"].includes(body.length) ? body.length : undefined,
  };
  const effectiveInput = body.redact_pii ? redactPII(input) : input;
  const built = buildMessages(toolId, effectiveInput, options);
  const stream = body.stream === true && !tool.vision;

  let imageBytes = null;
  if (tool.vision) {
    const img = decodeBase64(body.image_base64, 2.5 * 1024 * 1024);
    if (img.error === "missing") return err(400, "Field 'image_base64' is required for this tool.", "missing_input");
    if (img.error === "invalid") return err(400, "image_base64 is not valid base64.", "bad_json");
    if (img.error === "too_large") return err(413, "Image too large (max 2.5 MB).", "payload_too_large");
    imageBytes = img.bytes;
  }

  // Cache deterministic answers (normalised input, no image, no stream).
  const cacheable = !stream && !tool.vision && tool.temperature <= 0.3;
  const cacheKey = cacheable
    ? await sha256(toolId + "|" + JSON.stringify(options) + "|" + effectiveInput.trim().replace(/\s+/g, " "))
    : null;
  if (cacheKey) {
    const hit = await cacheGet(env, cacheKey);
    if (hit) { usageBump("cache_hits"); return json({ tool: toolId, result: hit, cached: true }); }
  }

  usageBump("tool:" + toolId);
  const payload = tool.vision
    ? { messages: built.messages, image: imageBytes, temperature: tool.temperature, max_tokens: 1024 }
    : { messages: built.messages, temperature: tool.temperature, max_tokens: 2048 };
  try {
    if (stream) {
      try {
        const { out, model } = await runModel(env, c, tool.tier, { ...payload, stream: true });
        return new Response(out, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-studio-model": model },
        });
      } catch {
        // Streaming failed on every model: fall back to a normal JSON answer
        // so the visitor still gets a result instead of an error.
        const { out, model } = await runModel(env, c, tool.tier, payload);
        const result = textOf(out).trim();
        if (!result) return err(502, "AI returned an empty response. Please try again.", "empty_response");
        return json({ tool: toolId, result, model, cached: false, stream_fallback: true });
      }
    }
    const { out, model } = await runModel(env, c, tool.tier, payload);
    const result = textOf(out).trim();
    if (!result) return err(502, "AI returned an empty response. Please try again.", "empty_response");
    if (cacheKey) await cachePut(env, cacheKey, result, c.cacheTtl);
    return json({ tool: toolId, result, model, cached: false });
  } catch {
    return err(502, "AI service is temporarily unavailable. Please try again shortly.", "ai_unavailable");
  }
}

// ---------- document Q&A + summarize (RAG-lite) ----------
export function chunkText(text, size = 1200, overlap = 150) {
  const clean = String(text || "").replace(/\r/g, "").trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];
  const chunks = [];
  let start = 0;
  while (start < clean.length && chunks.length < 60) {
    let end = Math.min(clean.length, start + size);
    if (end < clean.length) {
      const cut = clean.lastIndexOf("\n", end);
      if (cut > start + size * 0.5) end = cut;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.filter(Boolean);
}
const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
};
function keywordScore(chunk, question) {
  const words = new Set(question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
  const lower = chunk.toLowerCase();
  let score = 0;
  for (const w of words) if (lower.includes(w)) score++;
  return score;
}
// Pick the most relevant chunks: embeddings first, keyword scoring fallback.
async function relevantChunks(env, c, chunks, question, topK = 4) {
  if (chunks.length <= topK) return { picked: chunks, method: "full-context" };
  try {
    const out = await env.AI.run(c.models.embed, { text: [question, ...chunks.slice(0, 40)] });
    const vectors = out.data || [];
    if (vectors.length === Math.min(chunks.length, 40) + 1) {
      const scored = chunks.slice(0, 40).map((chunk, i) => ({ chunk, score: cosine(vectors[0], vectors[i + 1]) }));
      scored.sort((a, b) => b.score - a.score);
      return { picked: scored.slice(0, topK).map((s) => s.chunk), method: "embeddings" };
    }
    throw new Error("embedding shape");
  } catch {
    const scored = chunks.map((chunk) => ({ chunk, score: keywordScore(chunk, question) }));
    scored.sort((a, b) => b.score - a.score);
    return { picked: scored.slice(0, topK).map((s) => s.chunk), method: "keyword" };
  }
}

async function handleDocument(req, env, c, who, mode) {
  const { body, raw, error } = await readJson(req, c.maxDocPayload);
  if (error) return error;
  if (who && !(await hmacOk(req, env, raw))) return err(401, "Invalid HMAC signature.", "bad_signature");
  const document = typeof body.document === "string" ? body.document : "";
  if (!document.trim()) return err(400, "Field 'document' (extracted text) is required.", "missing_input");
  if (document.length > c.maxDocChars)
    return err(400, `Document too long. Maximum ${c.maxDocChars} characters.`, "input_too_long");
  const language = LANGUAGES[langOf(body)];
  const doc = body.redact_pii ? redactPII(document) : document;
  if (firewallHit(doc.slice(0, 4000))) return err(403, "Request blocked by safety filter.", "firewall");

  try {
    if (mode === "summarize") {
      usageBump("documents:summarize");
      const length = ["short", "medium", "long"].includes(body.length) ? body.length : "medium";
      const cacheKey = await sha256("doc-sum|" + length + "|" + language + "|" + doc.trim().replace(/\s+/g, " "));
      const hit = await cacheGet(env, cacheKey);
      if (hit) { usageBump("cache_hits"); return json({ result: hit, cached: true }); }
      const chunks = chunkText(doc, 6000, 300);
      let source = doc;
      if (chunks.length > 1) {
        // Map-reduce: summarize each part, then summarize the summaries.
        const parts = [];
        for (const chunk of chunks.slice(0, 10)) {
          const { out } = await runModel(env, c, "fast", {
            messages: [
              { role: "system", content: "Summarize this document part accurately in a few sentences. Keep facts, numbers and names. Output only the summary." },
              { role: "user", content: chunk },
            ], temperature: 0.3, max_tokens: 600,
          });
          parts.push(textOf(out).trim());
        }
        source = parts.join("\n\n");
      }
      const { out, model } = await runModel(env, c, "strong", {
        messages: [
          { role: "system", content: `You are an expert document summarizer for HamzixTech Studio. Respond in ${language}. Format: first line 'Summary: ...' in one sentence, then 'Key points:' bullets, then 'Important details:' bullets for numbers/dates/names if any. Length: ${length}. Never add facts not in the document.` },
          { role: "user", content: `Summarize this document:\n\n${source}` },
        ], temperature: 0.3, max_tokens: 1536,
      });
      const result = textOf(out).trim();
      if (!result) return err(502, "AI returned an empty response. Please try again.", "empty_response");
      await cachePut(env, cacheKey, result, c.cacheTtl);
      return json({ result, model, cached: false, chunks: chunks.length });
    }

    // mode === "ask"
    const question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) return err(400, "Field 'question' is required.", "missing_input");
    if (question.length > 1000) return err(400, "Question too long (max 1000 characters).", "input_too_long");
    if (firewallHit(question)) return err(403, "Request blocked by safety filter.", "firewall");
    usageBump("documents:ask");
    const chunks = chunkText(doc);
    const { picked, method } = await relevantChunks(env, c, chunks, question);
    const stream = body.stream === true;
    const payload = {
      messages: [
        { role: "system", content: `You answer questions ONLY from the document excerpts provided. Respond in ${language}. If the answer is not in the excerpts, say clearly that the document does not mention it — never guess. Quote exact numbers/names from the document. Keep the answer clear and to the point.` },
        { role: "user", content: `Document excerpts:\n\n${picked.map((p, i) => `[Excerpt ${i + 1}]\n${p}`).join("\n\n")}\n\nQuestion: ${question}` },
      ], temperature: 0.2, max_tokens: 1536,
    };
    if (stream) {
      const { out, model } = await runModel(env, c, "strong", { ...payload, stream: true });
      return new Response(out, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-studio-model": model } });
    }
    const { out, model } = await runModel(env, c, "strong", payload);
    const result = textOf(out).trim();
    if (!result) return err(502, "AI returned an empty response. Please try again.", "empty_response");
    return json({ result, model, method, chunks_used: picked.length, chunks_total: chunks.length });
  } catch {
    return err(502, "AI service is temporarily unavailable. Please try again shortly.", "ai_unavailable");
  }
}

// ---------- voice: transcription (Whisper) + speech (MeloTTS) ----------
async function handleTranscribe(req, env, c, who) {
  const { body, raw, error } = await readJson(req, c.maxAudioPayload);
  if (error) return error;
  if (who && !(await hmacOk(req, env, raw))) return err(401, "Invalid HMAC signature.", "bad_signature");
  const audio = decodeBase64(body.audio_base64, 4 * 1024 * 1024);
  if (audio.error === "missing") return err(400, "Field 'audio_base64' is required.", "missing_input");
  if (audio.error === "invalid") return err(400, "audio_base64 is not valid base64.", "bad_json");
  if (audio.error === "too_large") return err(413, "Audio too large (max 4 MB).", "payload_too_large");
  usageBump("audio:transcribe");
  let lastError;
  for (const model of c.models.stt) {
    try {
      // whisper-large-v3-turbo takes base64; classic whisper takes byte array.
      const payload = model.includes("turbo")
        ? { audio: audio.base64, task: "transcribe", ...(body.language ? { language: String(body.language).slice(0, 5) } : {}) }
        : { audio: audio.bytes };
      const out = await env.AI.run(model, payload);
      const text = (out?.text || out?.result?.text || "").trim();
      if (!text) return err(502, "Could not hear any speech in this audio. Please try a clearer recording.", "empty_response");
      return json({ text, model, words: out?.words || undefined });
    } catch (e) { lastError = e; mem.cooldown.set(model, Date.now() + 60 * 1000); }
  }
  return err(502, "Transcription service is temporarily unavailable. Please try again shortly.", "ai_unavailable");
}

const TTS_LANGS = { en: "en", es: "es", fr: "fr", zh: "zh", ja: "ja", ko: "ko" };
async function handleSpeech(req, env, c, who) {
  const { body, raw, error } = await readJson(req, c.maxPayload);
  if (error) return error;
  if (who && !(await hmacOk(req, env, raw))) return err(401, "Invalid HMAC signature.", "bad_signature");
  const input = typeof body.input === "string" ? body.input.trim() : "";
  if (!input) return err(400, "Field 'input' is required.", "missing_input");
  if (input.length > 500) return err(400, "Text too long for speech (max 500 characters).", "input_too_long");
  if (firewallHit(input)) return err(403, "Request blocked by safety filter.", "firewall");
  // MeloTTS supports en/es/fr/zh/ja/ko — Urdu/Arabic are NOT supported by the
  // free model, so we say so honestly instead of producing wrong audio.
  const lang = TTS_LANGS[body.language] || null;
  if (!lang && body.language && body.language !== "en")
    return err(400, "Speech is currently available in English, Spanish and French. Urdu voice is not supported by the free model yet.", "unsupported_language");
  usageBump("audio:speech");
  try {
    const { out, model } = await runModel(env, c, "tts", { prompt: input, lang: lang || "en" });
    if (body.format === "json") {
      let b64 = "";
      if (typeof out === "string") b64 = out;
      else if (out?.audio) b64 = out.audio;
      else if (out instanceof ArrayBuffer) b64 = btoa(String.fromCharCode(...new Uint8Array(out)));
      else if (out && typeof out.arrayBuffer === "function") {
        const buf = new Uint8Array(await out.arrayBuffer());
        let bin = ""; for (const b of buf) bin += String.fromCharCode(b);
        b64 = btoa(bin);
      }
      if (!b64) return err(502, "Speech service returned no audio.", "empty_response");
      return json({ audio_base64: b64, model, format: "wav" });
    }
    if (out instanceof ArrayBuffer || (out && typeof out.arrayBuffer === "function") || out instanceof ReadableStream)
      return new Response(out, { headers: { "content-type": "audio/wav", "x-studio-model": model } });
    if (out?.audio) {
      const bin = atob(out.audio);
      const bytes = new Uint8Array([...bin].map((ch) => ch.charCodeAt(0)));
      return new Response(bytes, { headers: { "content-type": "audio/wav", "x-studio-model": model } });
    }
    return err(502, "Speech service returned no audio.", "empty_response");
  } catch {
    return err(502, "Speech service is temporarily unavailable. Please try again shortly.", "ai_unavailable");
  }
}

// ---------- image generation (public strict cap + key mode) ----------
async function handleImageGenerate(req, env, c, who) {
  const { body, raw, error } = await readJson(req, c.maxPayload);
  if (error) return error;
  if (who && !(await hmacOk(req, env, raw))) return err(401, "Invalid HMAC signature.", "bad_signature");
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > 1000)
    return err(400, "Field 'prompt' (max 1000 characters) is required.", "missing_input");
  if (firewallHit(prompt) || imagePromptBlocked(prompt))
    return err(403, "This image request is not allowed.", "firewall");
  const style = ["photo", "illustration", "3d", "logo", "poster"].includes(body.style) ? body.style : null;
  const styleText = {
    photo: ", ultra realistic photo, sharp detail, professional lighting",
    illustration: ", beautiful digital illustration, vibrant colours",
    "3d": ", polished 3D render, cinematic lighting",
    logo: ", minimal professional logo design, clean vector style, plain background",
    poster: ", eye-catching poster design, bold composition",
  }[style] || "";
  usageBump("images:generate");
  try {
    const out = await env.AI.run(c.models.image, {
      prompt: prompt + styleText, steps: Math.min(8, int(body.steps, 4)),
    });
    const b64 = typeof out === "string" ? out : out?.image || "";
    if (!b64) return err(502, "Image service returned no image. Please try again.", "empty_response");
    return json({ model: c.models.image, data: [{ b64_json: b64 }] });
  } catch {
    return err(502, "Image service is temporarily unavailable. Please try again shortly.", "ai_unavailable");
  }
}

// ---------- pages ----------
const page = (title, body) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — ${BRAND}</title>
<style>body{font-family:system-ui,sans-serif;background:#0b1226;color:#e8ecf8;margin:0;padding:32px 20px}
main{max-width:860px;margin:auto}h1{font-size:28px}h2{margin-top:32px}.gold{color:#f5c451}
code{background:#1a2447;padding:2px 6px;border-radius:6px}pre{background:#111a38;padding:16px;border-radius:12px;overflow:auto;white-space:pre-wrap}
textarea,input,select{width:100%;padding:10px;border-radius:8px;border:1px solid #334;background:#111a38;color:#fff;margin:6px 0;box-sizing:border-box}
button{background:#f5c451;color:#111;border:0;padding:11px 22px;border-radius:8px;font-weight:700;cursor:pointer;margin:4px 4px 4px 0}
a{color:#7cc4ff}li{margin:4px 0}.card{background:#111a38;border:1px solid #26325e;border-radius:14px;padding:18px;margin:14px 0}
table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #26325e;text-align:left}
.nav a{margin-right:16px}.muted{opacity:.65}</style></head><body><main>
<p class="nav"><a href="/">Home</a><a href="/docs">Docs</a><a href="/playground">Playground</a><a href="/status">Status</a><a href="/admin">Admin</a></p>
${body}
<p class="muted" style="margin-top:40px">${BRAND} v${VERSION} · Powered by HamzixTech, Taunsa, Pakistan</p></main></body></html>`,
  { headers: { "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'" } });

function homePage() {
  const tools = Object.entries(TOOLS).map(([id, t]) => `<li><code>POST /v1/tools/${id}</code> — ${t.name}</li>`).join("");
  return page("Home", `<h1>⚙️ ${BRAND} <span class="gold">v${VERSION} Pro</span></h1>
<p>AI tools API for <a href="https://hamzixtechstudio.dpdns.org">HamzixTech Studio</a> — 20 writing/chat/vision tools, document Q&amp;A, voice transcription &amp; speech, and AI image generation. Free, fast, private. No API key ever reaches the browser.</p>
<div class="card"><h2>Highlights</h2><ul>
<li>Locked server-side prompts with format rules + examples — consistent professional output</li>
<li>Streaming answers, smart cache, model fallback with retry</li>
<li>Document Q&amp;A (RAG-lite embeddings) + long-document summarizer</li>
<li>Whisper voice-to-text, text-to-speech, Flux image generation with strict free caps</li>
<li>Admin dashboard, OpenAPI spec, bilingual error messages (English + Roman Urdu)</li></ul></div>
<h2>Tools</h2><ul>${tools}</ul>
<h2>More endpoints</h2><ul>
<li><code>POST /v1/documents/ask</code> · <code>POST /v1/documents/summarize</code></li>
<li><code>POST /v1/audio/transcriptions</code> · <code>POST /v1/audio/speech</code></li>
<li><code>POST /v1/images/generate</code> (public, 2/day) · <code>POST /v1/images/generations</code> (key)</li>
<li><code>GET /openapi.json</code> · <code>GET /admin</code></li></ul>`);
}
function docsPage() {
  return page("Docs", `<h1>📖 ${BRAND} — Docs</h1>
<p>Machine-readable spec: <a href="/openapi.json">/openapi.json</a></p>
<h2>Website mode (no key in browser)</h2>
<p>From the HamzixTech Studio website, call tools directly. System prompts are locked on the server; per-visitor limits apply. Errors include <code>message</code> (English) and <code>message_ur</code> (Roman Urdu).</p>
<pre>fetch("https://YOUR-API.workers.dev/v1/tools/paraphraser", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ input: "Your text", language: "roman-urdu", tone: "professional", length: "medium", stream: false })
})</pre>
<p>Options: <code>language</code> en | ur | roman-urdu | ar | fr | es · <code>tone</code> professional|friendly|formal|casual|persuasive|funny|emotional · <code>length</code> short|medium|long · <code>stream</code> true for word-by-word SSE on text tools · <code>redact_pii</code> true. Vision tools take <code>image_base64</code> (max 2.5 MB).</p>
<h2>Documents</h2>
<pre>POST /v1/documents/ask        { "document": "extracted text...", "question": "...", "language": "en" }
POST /v1/documents/summarize  { "document": "extracted text...", "length": "medium" }</pre>
<p>Send extracted text (the website extracts PDF text in the browser, so files never upload). Max 60,000 characters. Q&amp;A uses embeddings to pick the most relevant excerpts and answers only from the document.</p>
<h2>Voice</h2>
<pre>POST /v1/audio/transcriptions { "audio_base64": "...", "language": "ur" }   → { "text": "..." }
POST /v1/audio/speech         { "input": "Hello", "language": "en" }        → audio/wav
POST /v1/audio/speech         { "input": "Hello", "format": "json" }        → { "audio_base64": "..." }</pre>
<p>Transcription: Whisper, max 4 MB audio, 5/day per visitor. Speech: max 500 characters, 10/day; English/Spanish/French (Urdu voice is not in the free model yet).</p>
<h2>Images</h2>
<pre>POST /v1/images/generate     { "prompt": "a cat in a garden", "style": "photo" }  → { data: [{ b64_json }] }</pre>
<p>Public image generation is capped at 2/day per visitor. Styles: photo, illustration, 3d, logo, poster. Image describe/OCR: <code>/v1/tools/image-describe</code>, <code>/v1/tools/ocr-ai</code>.</p>
<h2>Key mode (server-to-server)</h2>
<pre>POST /v1/chat/completions   Authorization: Bearer YOUR_KEY   (scope: chat)
POST /v1/embeddings         { "input": "text" }              (scope: embeddings)
POST /v1/images/generations { "prompt": "..." }              (scope: images)
GET  /v1/usage              usage stats                      (admin)
GET  /v1/admin/stats        dashboard data                   (admin)
GET  /v1/tools              list tools</pre>
<p>Key holders can also call every public endpoint without the visitor caps (client daily limit still applies).</p>`);
}
function playgroundPage() {
  const opts = Object.entries(TOOLS).filter(([, t]) => !t.vision)
    .map(([id, t]) => `<option value="${id}">${t.name}</option>`).join("");
  return page("Playground", `<h1>🧪 Playground</h1>
<div class="card"><h2>Tool</h2>
<select id="tool">${opts}</select>
<select id="lang"><option value="en">English</option><option value="ur">Urdu</option><option value="roman-urdu">Roman Urdu</option><option value="ar">Arabic</option><option value="fr">French</option><option value="es">Spanish</option></select>
<textarea id="input" rows="4" placeholder="Type here..."></textarea>
<button onclick="runTool()">Run tool</button><pre id="out">Result will appear here.</pre></div>
<div class="card"><h2>Document Q&amp;A</h2>
<textarea id="doc" rows="4" placeholder="Paste document text..."></textarea>
<input id="question" placeholder="Your question about the document">
<button onclick="runDoc()">Ask document</button><pre id="docOut"></pre></div>
<div class="card"><h2>Image generation (2/day)</h2>
<input id="prompt" placeholder="Describe the image...">
<button onclick="runImage()">Generate image</button><div id="imgOut"></div></div>
<script>
async function post(path, body){
  const r = await fetch(path, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body) });
  const d = await r.json().catch(()=>({}));
  if(!r.ok) throw new Error((d.error&&d.error.message_ur)||(d.error&&d.error.message)||('HTTP '+r.status));
  return d;
}
async function runTool(){
  const out=document.getElementById('out'); out.textContent='Thinking...';
  try{ const d=await post('/v1/tools/'+document.getElementById('tool').value,
    {input:document.getElementById('input').value, language:document.getElementById('lang').value});
    out.textContent=d.result; }catch(e){ out.textContent='Error: '+e.message; }
}
async function runDoc(){
  const out=document.getElementById('docOut'); out.textContent='Reading document...';
  try{ const d=await post('/v1/documents/ask',
    {document:document.getElementById('doc').value, question:document.getElementById('question').value});
    out.textContent=d.result+'\\n\\n['+d.method+', '+d.chunks_used+'/'+d.chunks_total+' excerpts]';
  }catch(e){ out.textContent='Error: '+e.message; }
}
async function runImage(){
  const out=document.getElementById('imgOut'); out.textContent='Generating...';
  try{ const d=await post('/v1/images/generate',{prompt:document.getElementById('prompt').value});
    out.innerHTML='<img alt="Generated image" style="max-width:100%;border-radius:12px" src="data:image/png;base64,'+d.data[0].b64_json+'">';
  }catch(e){ out.textContent='Error: '+e.message; }
}
</script>`);
}
function adminPage() {
  return page("Admin", `<h1>🔐 Admin Dashboard</h1>
<p class="muted">Admin key sirf aap ke browser tab mein rehti hai (sessionStorage) — server par kahin save nahi hoti.</p>
<input id="key" type="password" placeholder="STUDIO_API_KEY (admin key)">
<button onclick="loadStats()">Load dashboard</button>
<div id="dash"></div>
<script>
async function loadStats(){
  const key=document.getElementById('key').value.trim();
  const dash=document.getElementById('dash');
  if(!key){ dash.textContent='Pehle admin key likhen.'; return; }
  sessionStorage.setItem('studio_admin_key', key);
  dash.textContent='Loading...';
  try{
    const r=await fetch('/v1/admin/stats',{headers:{authorization:'Bearer '+key}});
    const d=await r.json();
    if(!r.ok) throw new Error((d.error&&d.error.message)||('HTTP '+r.status));
    const rows=Object.entries(d.usage).sort((a,b)=>b[1]-a[1])
      .map(([k,v])=>'<tr><td>'+k+'</td><td>'+v+'</td></tr>').join('')||'<tr><td colspan="2">Abhi koi usage nahi</td></tr>';
    const models=Object.entries(d.model_health)
      .map(([k,v])=>'<tr><td>'+k+'</td><td>'+v+'</td></tr>').join('');
    dash.innerHTML=
      '<div class="card"><h2>Overview</h2><table>'+
      '<tr><td>Version</td><td>'+d.version+'</td></tr>'+
      '<tr><td>Worker started</td><td>'+d.started_at+'</td></tr>'+
      '<tr><td>Tools</td><td>'+d.tools+'</td></tr>'+
      '<tr><td>Today global requests</td><td>'+d.today.global_requests+' / '+d.limits.daily_global+' (baqi: '+d.today.global_remaining+')</td></tr>'+
      '<tr><td>Today images</td><td>'+d.today.images+' / '+d.limits.image_global_day+'</td></tr>'+
      '<tr><td>Cache entries (memory)</td><td>'+d.cache_entries+'</td></tr>'+
      '<tr><td>KV bound</td><td>'+(d.kv_bound?'Yes':'No — counters restart par reset ho sakte hain')+'</td></tr>'+
      '</table></div>'+
      '<div class="card"><h2>Usage per tool / feature</h2><table><tr><th>Feature</th><th>Calls</th></tr>'+rows+'</table></div>'+
      '<div class="card"><h2>Model health</h2><table><tr><th>Model</th><th>Status</th></tr>'+models+'</table></div>'+
      '<div class="card"><h2>Limits</h2><pre>'+JSON.stringify(d.limits,null,2)+'</pre></div>';
  }catch(e){ dash.textContent='Error: '+e.message; }
}
const saved=sessionStorage.getItem('studio_admin_key');
if(saved){ document.getElementById('key').value=saved; loadStats(); }
</script>`);
}

// ---------- OpenAPI ----------
function openApiSpec(origin) {
  const toolPaths = {};
  for (const [id, t] of Object.entries(TOOLS)) {
    toolPaths[`/v1/tools/${id}`] = { post: {
      summary: t.name, tags: ["Tools"],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ToolRequest" } } } },
      responses: { 200: { description: "Result", content: { "application/json": { schema: { $ref: "#/components/schemas/ToolResponse" } } } },
        429: { description: "Rate/daily limit" }, 403: { description: "Origin/firewall" } },
    } };
  }
  return {
    openapi: "3.0.3",
    info: { title: BRAND, version: VERSION,
      description: "AI tools API for HamzixTech Studio. Public website mode needs no key (allowlisted origin + limits). Key mode uses Bearer keys with scopes." },
    servers: [{ url: origin }],
    tags: [{ name: "Tools" }, { name: "Documents" }, { name: "Voice" }, { name: "Images" }, { name: "Admin" }],
    paths: {
      ...toolPaths,
      "/v1/documents/ask": { post: { summary: "Ask a question about a document (RAG-lite)", tags: ["Documents"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["document", "question"],
          properties: { document: { type: "string", maxLength: 60000 }, question: { type: "string", maxLength: 1000 },
            language: { $ref: "#/components/schemas/Language" }, stream: { type: "boolean" } } } } } },
        responses: { 200: { description: "Answer grounded in the document" } } } },
      "/v1/documents/summarize": { post: { summary: "Summarize a long document (map-reduce)", tags: ["Documents"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["document"],
          properties: { document: { type: "string", maxLength: 60000 }, length: { type: "string", enum: ["short", "medium", "long"] },
            language: { $ref: "#/components/schemas/Language" } } } } } },
        responses: { 200: { description: "Summary with key points" } } } },
      "/v1/audio/transcriptions": { post: { summary: "Voice to text (Whisper)", tags: ["Voice"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["audio_base64"],
          properties: { audio_base64: { type: "string" }, language: { type: "string", example: "ur" } } } } } },
        responses: { 200: { description: "{ text }" } } } },
      "/v1/audio/speech": { post: { summary: "Text to speech (en/es/fr)", tags: ["Voice"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["input"],
          properties: { input: { type: "string", maxLength: 500 }, language: { type: "string", enum: ["en", "es", "fr"] },
            format: { type: "string", enum: ["wav", "json"] } } } } } },
        responses: { 200: { description: "audio/wav or { audio_base64 }" } } } },
      "/v1/images/generate": { post: { summary: "AI image generation (public, 2/day per visitor)", tags: ["Images"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["prompt"],
          properties: { prompt: { type: "string", maxLength: 1000 },
            style: { type: "string", enum: ["photo", "illustration", "3d", "logo", "poster"] } } } } } },
        responses: { 200: { description: "{ data: [{ b64_json }] }" } } } },
      "/v1/chat/completions": { post: { summary: "OpenAI-style chat (key, scope: chat)", tags: ["Admin"],
        security: [{ bearerAuth: [] }], responses: { 200: { description: "Chat completion" } } } },
      "/v1/embeddings": { post: { summary: "Embeddings bge-m3 (key, scope: embeddings)", tags: ["Admin"],
        security: [{ bearerAuth: [] }], responses: { 200: { description: "Vectors" } } } },
      "/v1/admin/stats": { get: { summary: "Admin dashboard data (admin key)", tags: ["Admin"],
        security: [{ bearerAuth: [] }], responses: { 200: { description: "Usage, limits, model health" } } } },
      "/health": { get: { summary: "Health check", responses: { 200: { description: "OK" } } } },
    },
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      schemas: {
        Language: { type: "string", enum: Object.keys(LANGUAGES), default: "en" },
        ToolRequest: { type: "object", properties: {
          input: { type: "string" }, image_base64: { type: "string", description: "Vision tools only, max 2.5 MB" },
          language: { $ref: "#/components/schemas/Language" },
          tone: { type: "string", enum: TONES }, length: { type: "string", enum: ["short", "medium", "long"] },
          stream: { type: "boolean" }, redact_pii: { type: "boolean" } } },
        ToolResponse: { type: "object", properties: {
          tool: { type: "string" }, result: { type: "string" }, model: { type: "string" }, cached: { type: "boolean" } } },
        Error: { type: "object", properties: { error: { type: "object", properties: {
          message: { type: "string" }, message_ur: { type: "string" }, code: { type: "string" } } } } },
      },
    },
  };
}

// ---------- router ----------
export default {
  async fetch(req, env) {
    const c = cfg(env);
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const { ok: originOk, origin } = originAllowed(req, env, c);
    const cors = corsHeaders(originOk ? origin : null);
    const finish = (res) => {
      for (const [k, v] of Object.entries({ ...cors, ...SEC_HEADERS })) res.headers.set(k, v);
      return res;
    };

    if (req.method === "OPTIONS") return finish(new Response(null, { status: 204 }));
    if (path === "/") return finish(homePage());
    if (path === "/docs") return finish(docsPage());
    if (path === "/playground") return finish(playgroundPage());
    if (path === "/admin") return finish(adminPage());
    if (path === "/openapi.json") return finish(json(openApiSpec(url.origin)));
    if (path === "/health" || path === "/v1/status/public")
      return finish(json({ status: "ok", service: BRAND, version: VERSION, tools: Object.keys(TOOLS).length,
        features: ["tools", "documents", "voice", "images", "streaming", "admin-dashboard", "openapi"] }));
    if (path === "/status")
      return finish(page("Status", `<h1>✅ All systems operational</h1><p>${BRAND} v${VERSION} · ${Object.keys(TOOLS).length} AI tools + documents, voice and image generation online.</p>`));

    const who = await auth(req, env);

    if (path === "/v1/tools" && req.method === "GET")
      return finish(json({ tools: Object.entries(TOOLS).map(([id, t]) => ({ id, name: t.name, vision: !!t.vision, max_input: t.maxInput })) }));

    if ((path === "/v1/usage" || path === "/v1/admin/stats") && req.method === "GET") {
      if (!hasScope(who, "usage") && !hasScope(who, "admin"))
        return finish(err(401, "Admin key required.", "unauthorized"));
      const day = today();
      const globalToday = await peekCounter(env, `global:${day}`);
      const imagesToday = await peekCounter(env, `images:global:${day}`);
      const modelHealth = {};
      for (const tier of Object.values(c.models))
        for (const m of [].concat(tier))
          modelHealth[m] = (mem.cooldown.get(m) || 0) > Date.now() ? "cooldown (recent failure)" : "ok";
      return finish(json({
        service: BRAND, version: VERSION, started_at: STARTED_AT,
        tools: Object.keys(TOOLS).length, kv_bound: !!kvOf(env),
        usage: Object.fromEntries(mem.usage), cache_entries: mem.cache.size,
        today: { date: day, global_requests: globalToday,
          global_remaining: Math.max(0, c.dailyGlobal - globalToday), images: imagesToday },
        limits: { rate_per_min: c.ratePerMin, daily_visitor: c.dailyVisitor, daily_global: c.dailyGlobal,
          image_visitor_day: c.imageVisitorDay, image_global_day: c.imageGlobalDay,
          transcribe_visitor_day: c.sttVisitorDay, speech_visitor_day: c.ttsVisitorDay },
        model_health: modelHealth,
        note: "Usage counters reset on Worker restart unless STUDIO_KV is bound.",
      }));
    }

    const toolMatch = path.match(/^\/v1\/tools\/([a-z0-9-]+)$/);
    if (toolMatch && req.method === "POST") {
      const blocked = await gate(req, env, c, who, originOk, "tools");
      if (blocked) return finish(blocked);
      return finish(await handleTool(req, env, c, toolMatch[1], who));
    }

    if ((path === "/v1/documents/ask" || path === "/v1/documents/summarize") && req.method === "POST") {
      const blocked = await gate(req, env, c, who, originOk, "documents");
      if (blocked) return finish(blocked);
      return finish(await handleDocument(req, env, c, who, path.endsWith("ask") ? "ask" : "summarize"));
    }

    if (path === "/v1/audio/transcriptions" && req.method === "POST") {
      const blocked = await gate(req, env, c, who, originOk, "audio");
      if (blocked) return finish(blocked);
      if (!who) {
        const strict = await guardStrict(req, env, "stt", c.sttVisitorDay, c.sttGlobalDay, "audio_daily_limit");
        if (strict) return finish(strict);
      }
      return finish(await handleTranscribe(req, env, c, who));
    }

    if (path === "/v1/audio/speech" && req.method === "POST") {
      const blocked = await gate(req, env, c, who, originOk, "audio");
      if (blocked) return finish(blocked);
      if (!who) {
        const strict = await guardStrict(req, env, "tts", c.ttsVisitorDay, c.ttsGlobalDay, "audio_daily_limit");
        if (strict) return finish(strict);
      }
      return finish(await handleSpeech(req, env, c, who));
    }

    if (path === "/v1/images/generate" && req.method === "POST") {
      const blocked = await gate(req, env, c, who, originOk, "images");
      if (blocked) return finish(blocked);
      if (!who) {
        const strict = await guardStrict(req, env, "images", c.imageVisitorDay, c.imageGlobalDay, "image_daily_limit");
        if (strict) return finish(strict);
      }
      return finish(await handleImageGenerate(req, env, c, who));
    }

    if (path === "/v1/chat/completions" && req.method === "POST") {
      if (!hasScope(who, "chat")) return finish(err(401, "Valid API key with 'chat' scope required.", "unauthorized"));
      const { body, raw, error } = await readJson(req, c.maxPayload);
      if (error) return finish(error);
      if (!(await hmacOk(req, env, raw))) return finish(err(401, "Invalid HMAC signature.", "bad_signature"));
      const messages = Array.isArray(body.messages) ? body.messages.slice(-30) : null;
      if (!messages?.length) return finish(err(400, "Field 'messages' is required.", "missing_input"));
      if (firewallHit(messages.map((m) => m.content).join(" ")))
        return finish(err(403, "Request blocked by safety filter.", "firewall"));
      usageBump("chat");
      try {
        const tier = body.model === "code" ? "code" : body.model === "fast" ? "fast" : "strong";
        const { out, model } = await runModel(env, c, tier, {
          messages, temperature: Math.min(1.5, Math.max(0, Number(body.temperature ?? 0.7))),
          max_tokens: Math.min(4096, int(body.max_tokens, 2048)), stream: body.stream === true,
        });
        if (body.stream === true)
          return finish(new Response(out, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } }));
        return finish(json({
          id: "chatcmpl-" + crypto.randomUUID(), object: "chat.completion", model,
          choices: [{ index: 0, message: { role: "assistant", content: textOf(out) }, finish_reason: "stop" }],
        }));
      } catch { return finish(err(502, "AI service unavailable.", "ai_unavailable")); }
    }

    if (path === "/v1/embeddings" && req.method === "POST") {
      if (!hasScope(who, "embeddings")) return finish(err(401, "Valid API key with 'embeddings' scope required.", "unauthorized"));
      const { body, error } = await readJson(req, c.maxPayload);
      if (error) return finish(error);
      const input = Array.isArray(body.input) ? body.input.slice(0, 50) : [body.input];
      if (!input[0]) return finish(err(400, "Field 'input' is required.", "missing_input"));
      usageBump("embeddings");
      try {
        const out = await env.AI.run(c.models.embed, { text: input.map(String) });
        return finish(json({ model: c.models.embed, data: (out.data || []).map((embedding, index) => ({ index, embedding })) }));
      } catch { return finish(err(502, "AI service unavailable.", "ai_unavailable")); }
    }

    if (path === "/v1/images/generations" && req.method === "POST") {
      // Key-mode image generation (no visitor cap; client daily limit applies).
      if (!hasScope(who, "images")) return finish(err(401, "Valid API key with 'images' scope required.", "unauthorized"));
      const blocked = await gate(req, env, c, who, originOk, "images");
      if (blocked) return finish(blocked);
      return finish(await handleImageGenerate(req, env, c, who));
    }

    if (path === "/v1/moderation" && req.method === "POST") {
      if (!who && !originOk) return finish(err(403, "Origin not allowed.", "origin_not_allowed"));
      const { body, error } = await readJson(req, c.maxPayload);
      if (error) return finish(error);
      const text = String(body.input || "");
      return finish(json({ flagged: firewallHit(text), redacted: redactPII(text) }));
    }

    return finish(err(404, "Not found.", "not_found"));
  },
};
