/*
  Photo reader: turns photos of receipts, payment screenshots and handwritten notes into data.

  PhotoReader.prepare(file)              shrink a photo to a JPEG the readers accept -> { data, mime, blob, url }
  PhotoReader.ask(provider, opts)        ask an AI model (claude | openai | gemini) and get back JSON matching opts.schema
       opts: { key, model, system, prompt, schema, img, vendor }
  PhotoReader.ocr(img, opts)             read the text on the phone itself (Tesseract, no account, works offline)
       opts: { vendor, langs, onProgress }
  PhotoReader.guessMoney(text)           best guess at amount, date, title, payment method and direction from plain text
  PhotoReader.ReaderError                err.kind is 'key' | 'limit' | 'offline' | 'refused' | 'empty' | 'other'

  Keys belong to the person using the app: keep them on their device, never in code or backups.
*/
const PhotoReader = (() => {
  const PROVIDERS = {
    device: { name: 'On this phone', model: '' },
    claude: { name: 'Claude', model: 'claude-opus-5-5', keyHint: 'sk-ant-…', keyUrl: 'https://console.anthropic.com/settings/keys' },
    openai: { name: 'ChatGPT', model: 'gpt-6-luna', keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys' },
    gemini: { name: 'Gemini', model: 'gemini-3.5-flash-lite', keyHint: 'AIza…', keyUrl: 'https://aistudio.google.com/apikey' },
  };

  class ReaderError extends Error {
    constructor(kind, message) { super(message); this.kind = kind; }
  }
  const abs = p => new URL(p, location.href).href;

  // ---------- image ----------
  async function decode(file) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { /* fall back */ }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally { URL.revokeObjectURL(url); }
  }
  async function prepare(file, max = 1568, quality = 0.85) {
    let src;
    try { src = await decode(file); } catch (e) { throw new ReaderError('other', "This photo couldn't be opened. Try a JPEG or PNG."); }
    const w = src.width, h = src.height, s = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(src, 0, 0, c.width, c.height);
    if (src.close) src.close();
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', quality));
    const dataUrl = await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(blob); });
    return { data: String(dataUrl).split(',')[1], mime: 'image/jpeg', blob, url: URL.createObjectURL(blob) };
  }

  // ---------- AI readers ----------
  const offline = () => new ReaderError('offline', 'No internet. The AI reader needs a connection (the on-phone reader works offline).');

  async function claude({ key, model, system, prompt, schema, img, vendor }) {
    // Official Anthropic SDK, bundled locally (vendor/anthropic-sdk-*.js).
    const { default: Anthropic } = await import(abs(vendor + 'anthropic-sdk-1.8.0.js'));
    const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 2 });
    let r;
    try {
      r = await client.beta.messages.create({
        model,
        max_tokens: 4000,
        // If the main model declines, the API retries on Anthropic's default fallback model in the same call.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        output_config: { effort: 'low', format: { type: 'json_schema', schema } },
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } },
          { type: 'text', text: prompt },
        ] }],
      });
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new ReaderError('key', "Claude didn't accept that API key. Check it in Settings.");
      if (e instanceof Anthropic.RateLimitError) throw new ReaderError('limit', 'Claude is busy or your limit is reached. Try again in a minute.');
      if (e instanceof Anthropic.APIConnectionError) throw offline();
      if (e instanceof Anthropic.APIError) throw new ReaderError('other', `Claude: ${e.message}`);
      throw e;
    }
    if (r.stop_reason === 'refusal') throw new ReaderError('refused', "Claude couldn't read this photo.");
    const t = r.content.find(b => b.type === 'text');
    if (!t) throw new ReaderError('empty', 'Claude sent back nothing to read.');
    return JSON.parse(t.text);
  }

  async function post(url, headers, body, who) {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    } catch (e) { throw offline(); }
    let json = null;
    try { json = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) {
      const err = (Array.isArray(json) ? json[0] : json || {}).error || {};
      const msg = err.message || err.status || res.statusText || 'request failed';
      if (res.status === 401 || res.status === 403 || /api.?key/i.test(msg)) throw new ReaderError('key', `${who} didn't accept that API key. Check it in Settings.`);
      if (res.status === 429) throw new ReaderError('limit', `${who}: ${msg}`);
      throw new ReaderError('other', `${who}: ${msg}`);
    }
    return json;
  }
  // Find the first text the model wrote, whatever the exact response shape.
  function firstText(node, keys) {
    if (!node || typeof node !== 'object') return null;
    for (const k of keys) if (typeof node[k] === 'string' && node[k].trim()) return node[k];
    for (const v of Array.isArray(node) ? node : Object.values(node)) {
      const t = firstText(v, keys);
      if (t) return t;
    }
    return null;
  }

  async function openai({ key, model, system, prompt, schema, img }) {
    const r = await post('https://api.openai.com/v1/responses', { Authorization: `Bearer ${key}` }, {
      model,
      instructions: system,
      input: [{ role: 'user', content: [
        { type: 'input_text', text: prompt },
        { type: 'input_image', image_url: `data:${img.mime};base64,${img.data}` },
      ] }],
      text: { format: { type: 'json_schema', name: 'transactions', schema, strict: true } },
    }, 'ChatGPT');
    const parts = (r.output || []).flatMap(o => o.content || []);
    if (parts.some(p => p.type === 'refusal')) throw new ReaderError('refused', "ChatGPT couldn't read this photo.");
    const t = r.output_text || (parts.find(p => p.type === 'output_text') || {}).text;
    if (!t) throw new ReaderError('empty', 'ChatGPT sent back nothing to read.');
    return JSON.parse(t);
  }

  async function gemini({ key, model, system, prompt, schema, img }) {
    // generateContent accepts calls from web pages (CORS); the newer Interactions API does not yet.
    const r = await post(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { 'x-goog-api-key': key }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [
          { inlineData: { mimeType: img.mime, data: img.data } },
          { text: prompt },
        ] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
      }, 'Gemini');
    const c = (r.candidates || [])[0];
    if (!c && r.promptFeedback && r.promptFeedback.blockReason) throw new ReaderError('refused', "Gemini couldn't read this photo.");
    const t = firstText(c, ['text']);
    if (!t) throw new ReaderError('empty', 'Gemini sent back nothing to read.');
    return JSON.parse(t.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  }

  async function ask(provider, opts) {
    if (!opts.key) throw new ReaderError('key', `Add your ${PROVIDERS[provider].name} API key in Settings first.`);
    if (navigator.onLine === false) throw offline();
    const run = { claude, openai, gemini }[provider];
    if (!run) throw new ReaderError('other', 'Unknown reader');
    try { return await run(opts); } catch (e) {
      if (e instanceof ReaderError) throw e;
      if (e instanceof SyntaxError) throw new ReaderError('empty', "The answer couldn't be understood. Try again.");
      throw new ReaderError('other', e.message || String(e));
    }
  }

  // ---------- on-phone reader (Tesseract.js, Apache-2.0) ----------
  let worker = null, workerLangs = '';
  function loadScript(src) {
    return new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => fail(new ReaderError('offline', "The on-phone reader couldn't load. Open the app once with internet."));
      document.head.appendChild(s);
    });
  }
  async function ocr(img, { vendor, langs = 'eng+ben', onProgress } = {}) {
    if (!window.Tesseract) await loadScript(abs(vendor + 'tesseract/tesseract.min.js'));
    if (!worker || workerLangs !== langs) {
      if (worker) await worker.terminate();
      worker = await Tesseract.createWorker(langs.split('+'), 1, {
        workerPath: abs(vendor + 'tesseract/worker.min.js'),
        corePath: abs(vendor + 'tesseract/core'),
        langPath: abs(vendor + 'tesseract/lang'),
        workerBlobURL: false,
        logger: m => { if (onProgress && m.status === 'recognizing text') onProgress(m.progress); },
      });
      workerLangs = langs;
    }
    const { data } = await worker.recognize(img.blob);
    return data.text || '';
  }

  // ---------- plain-text money guesser (for the on-phone reader) ----------
  const BN = '০১২৩৪৫৬৭৮৯';
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const num = s => parseFloat(s.replace(/,(?=\d{2,3}\b)/g, '').replace(/,/g, '.'));
  function amountsIn(line) {
    const out = [];
    // Skip long digit runs (phone numbers, transaction IDs) and times.
    for (const m of line.matchAll(/(?<![\d:+])(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d{1,7}(?:\.\d{1,2})?)(?![\d:%])/g)) {
      const v = num(m[1]);
      if (v > 0 && v < 1e7) out.push(v);
    }
    return out;
  }
  function guessDate(text) {
    const pad = n => String(n).padStart(2, '0');
    const ok = (y, m, d) => {
      if (y < 100) y += 2000;
      if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
      return `${y}-${pad(m)}-${pad(d)}`;
    };
    let m = text.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
    if (m) return ok(+m[1], +m[2], +m[3]);
    m = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
    if (m) return ok(+m[3], +m[2], +m[1]); // day first, as in Bangladesh
    m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s-]*([A-Za-z]{3})[A-Za-z]*[\s,-]*(\d{2,4})\b/);
    if (m && MONTHS.includes(m[2].toLowerCase())) return ok(+m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
    m = text.match(/\b([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
    if (m && MONTHS.includes(m[1].toLowerCase())) return ok(+m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, +m[2]);
    return null;
  }
  function guessMoney(raw) {
    const text = raw.replace(/[০-৯]/g, d => BN.indexOf(d)).replace(/[|]/g, ' ');
    const lines = text.split(/\n+/).map(l => l.trim()).filter(Boolean);
    const low = text.toLowerCase();
    let amount = 0;
    const tiers = [
      /grand\s*total|net\s*(payable|amount|total)|total\s*(payable|amount|due|paid)|amount\s*paid|you\s*paid|মোট|সর্বমোট/i,
      /\btotal\b/i,
      /\bamount\b|\bpaid\b|\bpayable\b|টাকা|৳|\btk\b|\bbdt\b/i,
    ];
    for (const re of tiers) {
      const hits = lines.filter(l => re.test(l) && !/sub\s*-?\s*total|balance|charge|vat\b|discount|change\b|cash\s*tendered/i.test(l));
      const vals = hits.flatMap(amountsIn);
      if (vals.length) { amount = re === tiers[2] ? Math.max(...vals) : amountsIn(hits[hits.length - 1]).pop() || Math.max(...vals); break; }
    }
    if (!amount) {
      const withDecimals = lines.flatMap(l => amountsIn(l).filter(v => !Number.isInteger(v) || /[৳$]|tk/i.test(l)));
      if (withDecimals.length) amount = Math.max(...withDecimals);
    }
    // bKash / Nagad show "Total" including the charge; keep it.
    const method = /bkash|বিকাশ/i.test(low) ? 'bKash' : /nagad|নগদ/i.test(low) ? 'Nagad' : /rocket/i.test(low) ? 'Rocket'
      : /upay/i.test(low) ? 'Upay' : /visa|master\s*card|amex|card\b/i.test(low) ? 'Card' : /\bcash\b/i.test(low) ? 'Cash' : '';
    const received = /received|cash\s*in\b|add\s*money|refund|you\s*got|money\s*in|টাকা\s*পেয়েছেন/i.test(low)
      && !/send\s*money|payment|paid|cash\s*out|merchant|purchase/i.test(low);
    let title = '';
    const kind = low.match(/send money|cash out|mobile recharge|payment|bill pay|make payment|pay bill/);
    if (kind) {
      const to = lines.find(l => /^(to|receiver|merchant|biller)\b/i.test(l));
      title = kind[0].replace(/\b\w/g, c => c.toUpperCase()) + (to ? ' · ' + to.replace(/^(to|receiver|merchant|biller)\s*:?\s*/i, '') : '');
    } else {
      title = lines.find(l => /[A-Za-zঀ-৿]{3,}/.test(l) && (l.match(/\d/g) || []).length < 4
        && !/receipt|invoice|bill\s*no|tax|vat|welcome|thank|tel|phone|address|date|time|cashier|table|order/i.test(l)) || '';
    }
    title = title.replace(/[^\wঀ-৿&'.,·\- ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return { amount, date: guessDate(text), title, method, received };
  }

  return { PROVIDERS, prepare, ask, ocr, guessMoney, ReaderError };
})();
