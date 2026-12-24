// UP pager — customer call system, Al-Naseem branch. Zero dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const STAFF_PIN = process.env.STAFF_PIN || '1234';
const PUBLIC_DIR = path.join(__dirname, 'public');
const orders = new Map(); // code -> {code, order_no, status, created_at, ready_at, rating, note}

function send(res, code, body, type = 'application/json; charset=utf-8', headers = {}) {
  res.writeHead(code, { 'Content-Type': type, ...headers });
  res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 1e6) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function staffToken() {
  const exp = Date.now() + 30 * 864e5;
  const sig = crypto.createHmac('sha256', STAFF_PIN).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}
function isStaff(req) {
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('staff='));
  if (!cookie) return false;
  const [exp, sig] = cookie.slice(6).split('.');
  if (!exp || Number(exp) < Date.now() || !sig) return false;
  const expect = crypto.createHmac('sha256', STAFF_PIN).update(exp).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig.padEnd(64, '0').slice(0, 64)), Buffer.from(expect));
}
function prune() {
  const cutoff = Date.now() - 12 * 3600e3;
  for (const [code, o] of orders) if (new Date(o.created_at).getTime() < cutoff) orders.delete(code);
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/login' && req.method === 'POST') {
      const { pin } = await readBody(req);
      if (String(pin || '') !== STAFF_PIN) return send(res, 401, { error: 'الرمز غير صحيح' });
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8',
        { 'Set-Cookie': `staff=${staffToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}` });
    }
    if (p === '/api/orders' && req.method === 'GET') {
      if (!isStaff(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      prune();
      const rows = [...orders.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return send(res, 200, {
        orders: rows.filter(o => o.status !== 'done'),
        ratings: rows.filter(o => o.rating).slice(0, 20).map(o => ({ order_no: o.order_no, rating: o.rating, note: o.note || '' })),
      });
    }
    if (p === '/api/orders' && req.method === 'POST') {
      if (!isStaff(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      const { order_no } = await readBody(req);
      const no = String(order_no || '').trim().slice(0, 12);
      if (!no) return send(res, 400, { error: 'أدخل رقم الطلب' });
      prune();
      const dup = [...orders.values()].find(o => o.order_no === no && o.status !== 'done');
      if (dup) return send(res, 409, { error: 'رقم الطلب مسجل أصلًا ولسه ما استُلم' });
      const code = crypto.randomBytes(4).toString('hex');
      orders.set(code, { code, order_no: no, status: 'waiting', created_at: new Date().toISOString(), ready_at: null, rating: null, note: '' });
      return send(res, 200, { ok: true, code, order_no: no });
    }
    const mAct = p.match(/^\/api\/orders\/([a-f0-9]+)\/(ready|done)$/);
    if (mAct && req.method === 'POST') {
      if (!isStaff(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      const o = orders.get(mAct[1]);
      if (!o) return send(res, 404, { error: 'الطلب غير موجود' });
      o.status = mAct[2];
      if (mAct[2] === 'ready') o.ready_at = new Date().toISOString();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/join' && req.method === 'POST') {
      const { order_no } = await readBody(req);
      prune();
      const o = [...orders.values()].find(x => x.order_no === String(order_no || '').trim() && x.status !== 'done');
      if (!o) return send(res, 404, { error: 'ما لقينا طلبًا بهذا الرقم، تأكد من الرقم عند الكاشير' });
      return send(res, 200, { code: o.code, order_no: o.order_no, status: o.status });
    }
    const mStatus = p.match(/^\/api\/status\/([a-f0-9]+)$/);
    if (mStatus && req.method === 'GET') {
      const o = orders.get(mStatus[1]);
      if (!o) return send(res, 404, { error: 'الطلب غير موجود' });
      return send(res, 200, { order_no: o.order_no, status: o.status, created_at: o.created_at, ready_at: o.ready_at });
    }
    const mRate = p.match(/^\/api\/rate\/([a-f0-9]+)$/);
    if (mRate && req.method === 'POST') {
      const { rating, note } = await readBody(req);
      const o = orders.get(mRate[1]);
      if (o) { o.rating = Math.max(1, Math.min(5, parseInt(rating) || 0)); o.note = String(note || '').slice(0, 300); }
      return send(res, 200, { ok: true });
    }
    const file = p === '/' ? 'index.html' : p.slice(1);
    const full = path.join(PUBLIC_DIR, file);
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) return send(res, 404, { error: 'not found' });
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png' };
    return send(res, 200, fs.readFileSync(full), types[path.extname(full)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'حدث خطأ، حاول مرة أخرى' });
  }
}
http.createServer(handler).listen(PORT, () => console.log(`up-pager on :${PORT}`));
