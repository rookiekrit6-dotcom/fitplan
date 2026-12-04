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

function buildPrompt(names) {
  const list = names.map((n, i) => `${i}: ${n}`).join('\n');
  return `ดูรูปอาหารแล้วตอบเป็น JSON เท่านั้น รูปแบบ {"food":true|false,"packaged":true|false,"items":[{"seen":"ชื่อเมนูที่เห็นจริงในรูป ภาษาไทย","i":เลขในรายการที่เป็นเมนูเดียวกัน หรือ -1 ถ้าไม่มี,"q":จำนวนเทียบกับหน่วยในรายการ (0.5, 1, 1.5, 2, 3),"c":ความมั่นใจ 0-1}]}
กติกา:
- 1 item ต่อ 1 เมนูที่เห็น ถ้าข้าวอยู่ในจานข้าวราด ข้าวผัด ข้าวมันไก่ อยู่แล้ว ห้ามแยกข้าวสวยออกมาอีก แต่ถ้ามีถ้วยหรือจานข้าวแยกต่างหากให้ใส่ข้าวสวย
- ผลไม้หรือของหวานในจานเดียวกันให้แยกเป็นอีก item เช่น ข้าวเหนียวมะม่วง = ข้าวเหนียวนึ่ง + มะม่วงสุก
- i ต้องเป็นเมนูเดียวกันจริง ถ้ารายการไม่มีเมนูนั้น เช่น เห็นข้าวขาหมูหรือต้มยำกุ้งแต่รายการไม่มี ให้ i=-1 ห้ามเลือกเมนูอื่นแทน
- ถ้าเป็นเมนูเดียวกันแต่เนื้อสัตว์ไม่ตรง เช่น เห็นกะเพราหมูกรอบ รายการมีแค่กะเพราไก่ ให้เลือกเมนูนั้นได้แต่ c ไม่เกิน 0.5
- food=false ถ้ารูปไม่ใช่อาหาร packaged=true ถ้าเป็นของในห่อหรือขวดที่มีฉลาก
- ไม่ต้องบอกแคลอรี่ ห้ามมีข้อความอื่นนอก JSON
รายการ:
${list}`;
}

function parseOut(r) {
  let t = r && (r.response ?? r.result?.response ?? r.choices?.[0]?.message?.content ?? '');
  if (typeof t === 'object') return t;
  t = String(t);
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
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
    const names = Array.isArray(body.names) ? body.names.slice(0, 700).map((x) => String(x).slice(0, 60)) : [];
    if (!/^data:image\/(jpeg|webp|png);base64,/.test(img) || img.length > MAX_BODY) return json({ error: 'bad_image' }, 400, origin);
    if (!names.length) return json({ error: 'no_names' }, 400, origin);

    const c = await countIp(request);
    if (c.n >= PER_IP_PER_DAY) return json({ error: 'limit', limit: PER_IP_PER_DAY }, 429, origin);

    const model = MODELS[body.model] || MODELS[DEFAULT_MODEL];
    const messages = [{ role: 'user', content: [
      { type: 'text', text: buildPrompt(names) },
      { type: 'image_url', image_url: { url: img } },
    ] }];
    let out;
    try {
      const r = await env.AI.run(model, { messages, max_tokens: model.includes('gemma') ? 2000 : 500, temperature: 0.1 });
      out = parseOut(r);
      if (!out) return json({ error: 'parse' }, 502, origin);
    } catch (e) {
      const m = String(e && e.message || e);
      const quota = /neuron|quota|limit|4006|capacity/i.test(m);
      return json({ error: quota ? 'quota' : 'ai', detail: m.slice(0, 200) }, quota ? 429 : 502, origin);
    }
    await c.save(c.n + 1);
    const all = Array.isArray(out.items) ? out.items : [];
    const ok = (x) => Number.isInteger(Math.round(+x.i)) && +x.i >= 0 && +x.i < names.length;
    const items = all.filter(ok).map((x) => ({ i: Math.round(+x.i), q: Math.min(5, Math.max(0.5, Math.round((+x.q || 1) * 2) / 2)), c: Math.min(1, Math.max(0, +x.c || 0)), seen: String(x.seen || '').slice(0, 40) })).slice(0, 8);
    const other = all.filter((x) => !ok(x)).map((x) => String(x.seen || '').slice(0, 40)).filter(Boolean).concat((out.other || []).map(String)).slice(0, 5);
    return json({ food: out.food !== false, packaged: !!out.packaged, items, other, left: PER_IP_PER_DAY - c.n - 1, model }, 200, origin);
  },
};
