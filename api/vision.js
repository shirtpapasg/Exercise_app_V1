// Vercel serverless function. Your API key lives here as an environment variable,
// never in the HTML — anything in index.html is readable by every visitor.
//
// Setup:
//   1. Keep this file at api/vision.js in your repository.
//   2. Deploy the repo on vercel.com (GitHub Pages cannot run this — it serves
//      static files only).
//   3. Vercel → your project → Settings → Environment Variables:
//        ANTHROPIC_API_KEY = sk-ant-...
//   4. Redeploy. The app calls /api/vision automatically.
//
// The lock. Every request on this URL is paid from your key, so it only does the
// app's own three jobs, only for the app's own page, and only so often:
//   1. Same site only. The browser's Origin (or Referer) must be this site.
//      Another website cannot call it from its visitors' browsers.
//   2. App jobs only. The system prompt must be one of the app's three, exactly;
//      one user message of text and at most one photo; answers capped. It cannot
//      be used as a general chatbot.
//   3. Speed limit. Each visitor (by IP) gets PER_IP requests per window, and each
//      server copy at most PER_INSTANCE an hour.
// Honest limits: a script can fake the Origin header, and the speed limit lives in
// each server copy's memory, so it resets when Vercel starts a fresh copy. The hard
// backstop is a monthly spend limit on the key itself, set in the Anthropic Console.

// The model is fixed HERE, not taken from the request, so nobody calling this URL
// can switch it to a pricier one. Keep in step with MODEL / modelPayload() in
// index.html.
const MODEL = 'claude-opus-5-5';

// The app's system prompts, word for word. If you change one in index.html,
// change it here too, or that feature gets "not allowed" back.
const ALLOWED_SYSTEMS = new Set([
  // plate photo -> foods and portions
  'You are a meticulous dietitian doing photographic portion estimation. You never refuse, you always give your best numeric estimate, and you state per-100g values from standard food composition tables. Output JSON only.',
  // finished plate -> how much is left
  'You estimate how much food is left on a finished plate. Output JSON only.',
  // what to eat next
  'You are a blunt, numerate dietitian. You never moralise about food and never mention weight or bodies. You give portions, not lectures. Output JSON only.'
]);

const MAX_ANSWER_TOKENS = 1500;     // the most any app job asks for
const THINKING_HEADROOM = 4000;     // Opus 5.5 thinks first; thinking counts against max_tokens
const MAX_TEXT_CHARS = 6000;        // the app's longest prompt is well under this
const MAX_IMAGE_B64 = 400000;       // the app shrinks photos to ~170,000 characters
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const WINDOW_MS = 10 * 60 * 1000;   // 10 minutes
const PER_IP = 15;                  // requests per visitor per 10 minutes
const PER_INSTANCE = 150;           // requests per server copy per hour
const hits = new Map();             // ip -> [timestamps]
let instanceHits = [];

// "https://a.b:3000/x" -> "a.b:3000"; anything else -> ""
function hostOf(u) { const m = /^https?:\/\/([^\/?#\s]+)/i.exec(String(u || '')); return m ? m[1].toLowerCase() : ''; }

export function sameSite(req) {
  const h = req.headers || {};
  const host = String(h['x-forwarded-host'] || h.host || '').toLowerCase();
  const extra = String(process.env.ALLOWED_ORIGINS || '')
    .split(',').map(s => hostOf(s.trim()) || s.trim().toLowerCase()).filter(Boolean);
  const from = hostOf(h.origin) || hostOf(h.referer);
  if (!from) return false;
  return from === host || extra.includes(from);
}

export function checkBody(body) {
  if (!body || typeof body !== 'object') return 'not allowed: no request body';
  if (!ALLOWED_SYSTEMS.has(body.system)) return 'not allowed: unknown task';
  const m = body.messages;
  if (!Array.isArray(m) || m.length !== 1 || !m[0] || m[0].role !== 'user') return 'not allowed: one message only';
  const content = typeof m[0].content === 'string' ? [{ type: 'text', text: m[0].content }] : m[0].content;
  if (!Array.isArray(content) || !content.length || content.length > 2) return 'not allowed: message shape';
  let images = 0, chars = 0;
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string') { chars += b.text.length; continue; }
    if (b && b.type === 'image' && b.source && b.source.type === 'base64'
        && IMAGE_TYPES.has(b.source.media_type) && typeof b.source.data === 'string'
        && b.source.data.length <= MAX_IMAGE_B64) { images++; continue; }
    return 'not allowed: only text and one photo';
  }
  if (images > 1) return 'not allowed: one photo at a time';
  if (chars === 0 || chars > MAX_TEXT_CHARS) return 'not allowed: text too long';
  return null;
}

export function overLimit(ip, now) {
  instanceHits = instanceHits.filter(t => now - t < 60 * 60 * 1000);
  if (instanceHits.length >= PER_INSTANCE) return true;
  const mine = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (mine.length >= PER_IP) { hits.set(ip, mine); return true; }
  mine.push(now); hits.set(ip, mine); instanceHits.push(now);
  if (hits.size > 5000) hits.clear();   // keep memory bounded
  return false;
}

function clientIp(req) {
  const h = req.headers || {};
  return String(h['x-forwarded-for'] || h['x-real-ip'] || 'unknown').split(',')[0].trim();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POST only' });
  }
  if (!sameSite(req)) {
    return res.status(403).json({ error: 'not allowed: this service is only for the Plate League app' });
  }
  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
  catch (e) { return res.status(400).json({ error: 'not allowed: unreadable request' }); }
  const bad = checkBody(body);
  if (bad) return res.status(400).json({ error: bad });
  if (overLimit(clientIp(req), Date.now())) {
    return res.status(429).json({ error: 'Too many photos in a short time. Wait ten minutes, or log this one by hand.' });
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set in Vercel' });
  }
  try {
    const answer = Math.min(MAX_ANSWER_TOKENS, Math.max(1, Number(body.max_tokens) || MAX_ANSWER_TOKENS));
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        // fallbacks:'default' below re-runs a declined request on a fallback model
        // inside the same call; it needs this beta header.
        'anthropic-beta': 'server-side-fallback-2026-07-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: answer + THINKING_HEADROOM,
        output_config: { effort: 'medium' },
        fallbacks: 'default',
        system: body.system,
        messages: body.messages
      })
    });
    const data = await upstream.json();
    if (!upstream.ok) {
      return res.status(upstream.status).json({ error: (data.error && data.error.message) || 'upstream error' });
    }
    if (data.stop_reason === 'refusal') {
      return res.status(422).json({ error: 'The AI declined this one. Try another photo, or log it by hand.' });
    }
    // The app expects plain text back. Only text blocks are the answer: a reply can
    // open with a thinking block.
    const text = (data.content || []).filter(c => c && c.type === 'text').map(c => c.text || '').join('').trim();
    if (!text && data.stop_reason === 'max_tokens') {
      return res.status(502).json({ error: 'The AI ran out of room before answering. Try again.' });
    }
    return res.status(200).json({ text });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
}
