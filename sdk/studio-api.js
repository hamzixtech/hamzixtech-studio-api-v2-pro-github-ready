// HamzixTech Studio website se istemal ke liye helper (v2 Pro).
// Browser mein koi key nahi — sirf public endpoints call hote hain.
const API_BASE = "https://hamzixtech-studio-api.YOUR-SUBDOMAIN.workers.dev";

async function post(path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message_ur || data?.error?.message || "API error");
  return data;
}

// 20 AI tools: ai-writer, paraphraser, grammar-checker, summarizer, translator,
// email-writer, caption-generator, story-generator, business-name, slogan,
// ad-copy, code-helper, homework-solver, chat, roman-urdu, image-describe,
// ocr-ai, resume-helper, cover-letter, blog-idea
export async function runTool(tool, input, options = {}) {
  const data = await post(`/v1/tools/${tool}`, { input, ...options });
  return data.result;
}
// Misal: await runTool("paraphraser", "Your text", { language: "roman-urdu", tone: "friendly" })

// Vision tools (image_base64, max 2.5 MB)
export async function runVisionTool(tool, imageBase64, input = "", options = {}) {
  const data = await post(`/v1/tools/${tool}`, { image_base64: imageBase64, input, ...options });
  return data.result;
}

// Document Q&A / summary — document ka extracted text bhejen (file upload nahi hoti)
export async function askDocument(document, question, options = {}) {
  return post("/v1/documents/ask", { document, question, ...options }); // { result, method, chunks_used }
}
export async function summarizeDocument(document, options = {}) {
  const data = await post("/v1/documents/summarize", { document, ...options });
  return data.result;
}

// Voice: audio_base64 (max 4 MB) -> text ; text (max 500 chars) -> audio_base64
export async function transcribe(audioBase64, language) {
  const data = await post("/v1/audio/transcriptions", { audio_base64: audioBase64, language });
  return data.text;
}
export async function speak(input, language = "en") {
  const data = await post("/v1/audio/speech", { input, language, format: "json" });
  return data.audio_base64; // wav
}

// AI image generation (public had: 2/day per visitor)
export async function generateImage(prompt, style) {
  const data = await post("/v1/images/generate", { prompt, style });
  return data.data[0].b64_json; // png base64
}
