// Coffee Chat Desk local server
// Serves index.html and forwards AI requests to the Columbia CBS AI gateway
// (OpenAI-compatible), so your API key stays on your computer and never reaches the browser.
// The page speaks the Anthropic Messages format; this server translates both ways.
// Run: node server.js   (Node 18 or newer, no npm install needed)

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

// Load .env (simple KEY=value lines) without any dependencies
try {
  const env = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of env.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* no .env file: fall back to real environment variables */ }

const RAW_KEY = process.env.CBS_API_KEY || process.env.personal_api_key || '';
const API_KEY = /your-key-here/.test(RAW_KEY) ? '' : RAW_KEY;
const MODEL = process.env.AI_MODEL || 'gpt-4o-mini';
const API_BASE = (process.env.AI_BASE_URL || 'https://cbsai.business.columbia.edu/api/v1').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 3000);
const PAGE = path.join(__dirname, 'index.html');
const MAX_BODY = 25 * 1024 * 1024; // screenshots are sent as base64

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// The CBS gateway only accepts plain-text messages, so screenshots are turned into
// text on this Mac first (macOS Vision / Live Text, via ocr.js), then sent as text.
const OCR_SCRIPT = path.join(__dirname, 'ocr.js');

function ocrImage(block) {
  return new Promise((resolve, reject) => {
    const ext = ((block.source && block.source.media_type) || 'image/png').split('/')[1] || 'png';
    const file = path.join(os.tmpdir(), `coffeechat-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
    try { fs.writeFileSync(file, Buffer.from(block.source.data || '', 'base64')); } catch (e) { return reject(e); }
    execFile('osascript', ['-l', 'JavaScript', OCR_SCRIPT, file], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      fs.unlink(file, () => {});
      if (err) return reject(new Error('Could not read text from the screenshot (' + (err.message || 'OCR failed').split('\n')[0] + ')'));
      resolve(String(stdout).trim());
    });
  });
}

async function toText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  let n = 0;
  for (const b of content) {
    if (b && b.type === 'text') parts.push(String(b.text || ''));
    else if (b && b.type === 'image' && b.source && b.source.type === 'base64') {
      n++;
      const t = await ocrImage(b);
      parts.push(`[Screenshot ${n}: text read from the image]\n${t || '(no readable text found)'}\n[End of screenshot ${n}]`);
    }
  }
  return parts.join('\n\n');
}

function upstreamError(status, text) {
  let msg = text;
  try { const j = JSON.parse(text); msg = (j.error && (j.error.message || j.error)) || j.detail || j.message || text; } catch (e) { /* plain text */ }
  msg = String(msg || 'Unknown error').slice(0, 500);
  const type = status === 401 || status === 403 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'api_error';
  return { status: status >= 400 ? status : 502, body: { type: 'error', error: { type, message: 'CBS AI: ' + msg } } };
}

async function handleMessages(req, res) {
  if (!API_KEY) {
    return sendJson(res, 500, { error: { type: 'no_key', message: 'CBS_API_KEY is not set. Add it to .env and restart the server.' } });
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return sendJson(res, 413, { error: { type: 'too_large', message: 'Request too large. Use fewer or smaller screenshots.' } });
  }
  let p;
  try { p = JSON.parse(body); } catch (e) { return sendJson(res, 400, { error: { type: 'bad_request', message: 'Invalid JSON' } }); }
  if (!Array.isArray(p.messages)) return sendJson(res, 400, { error: { type: 'bad_request', message: 'messages is required' } });

  // The model and token cap are set here, not by the browser.
  // The gateway rejects stream:true, so we always ask for one full reply and
  // hand it to the page as a single stream event when the page asked to stream.
  const stream = !!p.stream;
  const messages = [];
  if (typeof p.system === 'string' && p.system) messages.push({ role: 'system', content: p.system });
  try {
    for (const m of p.messages) messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: await toText(m.content) });
  } catch (e) {
    return sendJson(res, 500, { error: { type: 'ocr_failed', message: e.message } });
  }
  const payload = {
    model: MODEL,
    max_tokens: Math.min(Math.max(Number(p.max_tokens) || 2048, 1), 8192),
    messages
  };

  let upstream;
  try {
    upstream = await fetch(API_BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + API_KEY },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    return sendJson(res, 502, { error: { type: 'network', message: 'Could not reach the CBS AI gateway: ' + e.message } });
  }

  {
    // The gateway sometimes answers 200 with a plain-text error (e.g. "Model not allowed")
    const text = await upstream.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (!upstream.ok || !j || !Array.isArray(j.choices)) {
      const e = upstreamError(upstream.ok ? 502 : upstream.status, text);
      return sendJson(res, e.status, e.body);
    }
    const choice = j.choices[0] || {};
    const out = (choice.message && choice.message.content) || '';
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: out } }) + '\n\n');
      res.write('data: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
      return res.end();
    }
    return sendJson(res, 200, {
      type: 'message', role: 'assistant', model: j.model || MODEL,
      content: [{ type: 'text', text: out }],
      stop_reason: choice.finish_reason === 'length' ? 'max_tokens' : choice.finish_reason === 'content_filter' ? 'refusal' : 'end_turn'
    });
  }

}

// Only index.html is served, so .env, .git and other files in this folder stay private
function serveStatic(req, res) {
  const urlPath = new URL(req.url, 'http://x').pathname;
  if (urlPath === '/api/health') return sendJson(res, 200, { ok: !!API_KEY });
  if (urlPath.startsWith('/api/') || path.extname(urlPath)) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(PAGE, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html is missing'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(data);
  });
}

http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/messages') {
    handleMessages(req, res).catch(e => { if (!res.headersSent) sendJson(res, 500, { error: { type: 'server', message: e.message } }); else res.end(); });
  } else if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res);
  } else {
    res.writeHead(405); res.end();
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Coffee Chat Desk running at http://localhost:${PORT}`);
  console.log(`Model: ${MODEL} via ${API_BASE}`);
  if (!API_KEY) console.log('Warning: CBS_API_KEY is not set. AI features will show an error until you add it to .env');
});
