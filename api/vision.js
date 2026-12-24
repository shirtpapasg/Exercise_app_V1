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

// The model is fixed HERE, not taken from the request, so nobody calling this URL
// can switch it to a pricier one. Keep in step with MODEL / modelPayload() in
// index.html.
const MODEL = 'claude-opus-5-5';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POST only' });
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set in Vercel' });
  }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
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
        // Opus 5.5 always thinks first, and thinking counts against max_tokens. The
        // app's figure is room for the answer; add headroom, capped so one request
        // cannot ask for an unbounded amount.
        max_tokens: Math.min(16000, (Number(body.max_tokens) || 1500) + 4000),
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
