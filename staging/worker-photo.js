// ฟิตเอง ลดเอง — ตัวกลางวิเคราะห์รูปอาหาร (Cloudflare Worker + Workers AI แบบฟรี)
// ไม่มีคีย์ลับในโค้ดนี้ ใช้ binding ชื่อ AI ของ Cloudflare เอง
// ไม่เก็บรูป ไม่บันทึกอะไรไว้ รับรูป -> ถาม AI -> ส่งคำตอบกลับ แล้วทิ้ง

const ORIGINS = ['https://fit.thaimapgame.com'];
const MODELS = {
  gemma: '@cf/google/gemma-4-26b-a4b-it',
  scout: '@cf/meta/llama-4-scout-17b-16e-instruct',
  qwen: '@cf/qwen/qwen3.8-27b',
};
const DEFAULT_MODEL = 'scout';
const PER_IP_PER_DAY = 60;
const MAX_BODY = 450 * 1024;

const cors = (origin) => ({
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
});
const json = (obj, status, origin) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(origin) } });

async function countIp(request) {
  // นับต่อ IP ต่อวัน ด้วย Cache API (ไม่ต้องตั้งค่าเพิ่ม) นับแยกตามศูนย์ข้อมูล จึงเป็นค่าประมาณ
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  const day = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const key = new Request(`https://count.local/v2/${day}/${encodeURIComponent(ip)}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const n = hit ? +(await hit.text()) : 0;
  return { n, save: (v) => cache.put(key, new Response(String(v), { headers: { 'Cache-Control': 'max-age=90000' } })) };
}

function buildPrompt() {
  return `ดูรูปแล้วบอกว่ามีอาหารหรือเครื่องดื่มอะไรบ้าง ตอบเป็น JSON เท่านั้น รูปแบบ {"food":true|false,"packaged":true|false,"items":[{"seen":"ชื่อเมนูภาษาไทยแบบที่คนไทยเรียก","q":จำนวน,"c":ความมั่นใจ 0-1}]}
กติกา:
- เครื่องดื่ม ขนม ผลไม้ นับเป็นอาหาร food=true ถ้าในรูปมีของกินหรือของดื่ม
- ชื่อเมนูให้บอกเนื้อสัตว์และวิธีทำ เช่น ข้าวผัดกะเพราหมูกรอบ ก๋วยเตี๋ยวเรือเนื้อ ข้าวหมูแดง ข้าวมันไก่ ส้มตำไทย ต้มยำกุ้ง ชานมไข่มุก
- 1 item ต่อ 1 เมนู ข้าวที่อยู่ในจานเดียวกับกับข้าว (ข้าวราด ข้าวผัด ข้าวมันไก่) ไม่ต้องแยก ถ้ามีถ้วยหรือจานข้าวแยกให้ใส่ ข้าวสวย และ q เป็นจำนวนทัพพี
- ผลไม้หรือของหวานในจานเดียวกันให้แยก item เช่น ข้าวเหนียวมะม่วง = ข้าวเหนียวนึ่ง + มะม่วงสุก
- q คือจำนวนจาน ชาม แก้ว หรือผล ที่เห็น (0.5, 1, 1.5, 2, 3)
- packaged=true ถ้าเป็นของในห่อ ซอง ขวด กล่อง ที่มีฉลาก
- ไม่ต้องบอกแคลอรี่ ห้ามมีข้อความอื่นนอก JSON`;
}

function parseOut(r) {
  let t = r && (r.response ?? r.result?.response ?? r.choices?.[0]?.message?.content ?? '');
  if (typeof t === 'object') return t;
  t = String(t);
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
async function askGemini(env, img) {
  const key = env.GEMINI_KEY;
  if (!key) return null;
  const [head, data] = img.split(',');
  const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
  const list = env.GEMINI_MODEL ? [env.GEMINI_MODEL] : GEMINI_MODELS;
  for (const m of list) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: buildPrompt() }, { inline_data: { mime_type: mime, data } }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 2048, responseMimeType: 'application/json' },
      }),
    });
    if (!r.ok) { if (r.status === 429 || r.status === 404 || r.status >= 500) continue; return null; }
    const j = await r.json();
    const t = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    const out = parseOut({ response: t });
    if (out) return { out, model: m };
  }
  return null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const okOrigin = ORIGINS.includes(origin) ? origin : ORIGINS[0];
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(okOrigin) });
    if (request.method !== 'POST') return json({ error: 'method' }, 405, okOrigin);
    if (!ORIGINS.includes(origin)) return json({ error: 'origin' }, 403, okOrigin);
    const len = +(request.headers.get('Content-Length') || 0);
    if (len > MAX_BODY) return json({ error: 'too_big' }, 413, origin);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400, origin); }
    const img = String(body.image || '');
    if (!/^data:image\/(jpeg|webp|png);base64,/.test(img) || img.length > MAX_BODY) return json({ error: 'bad_image' }, 400, origin);

    const c = await countIp(request);
    if (c.n >= PER_IP_PER_DAY) return json({ error: 'limit', limit: PER_IP_PER_DAY }, 429, origin);

    let out, used = '';
    try {
      const g = body.model ? null : await askGemini(env, img);
      if (g) { out = g.out; used = g.model; }
    } catch (e) { out = null; }
    if (!out) {
      const model = MODELS[body.model] || MODELS[DEFAULT_MODEL];
      try {
        const r = await env.AI.run(model, { messages: [{ role: 'user', content: [{ type: 'text', text: buildPrompt() }, { type: 'image_url', image_url: { url: img } }] }], max_tokens: model.includes('gemma') ? 2000 : 400, temperature: 0.1 });
        out = parseOut(r); used = model;
        if (!out) return json({ error: 'parse' }, 502, origin);
      } catch (e) {
        const m = String(e && e.message || e);
        const quota = /neuron|quota|limit|4006|capacity/i.test(m);
        return json({ error: quota ? 'quota' : 'ai', detail: m.slice(0, 200) }, quota ? 429 : 502, origin);
      }
    }
    await c.save(c.n + 1);
    const all = Array.isArray(out.items) ? out.items : [];
    const items = all.map((x) => ({ seen: String(x.seen || '').slice(0, 40), q: Math.min(5, Math.max(0.5, Math.round((+x.q || 1) * 2) / 2)), c: Math.min(1, Math.max(0, +x.c || 0)) })).filter((x) => x.seen).slice(0, 8);
    return json({ food: out.food !== false || items.length > 0, packaged: !!out.packaged, items, other: [], left: PER_IP_PER_DAY - c.n - 1, model: used, by: used.startsWith('gemini') ? 'google' : 'cloudflare' }, 200, origin);
  },
};
