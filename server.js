// UP pager — customer call system, Al-Naseem branch. Zero dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');
const VAPID_PUBLIC = process.env.VAPID_PUBLIC || 'BJtQS30XcJQHSlgjy8xWV-FAuOpqNewoly7sZCv0m6BONmCuRHjtNubUAUSei_gmshIjo2EWA5NFZLezuvIcxfY';
if (process.env.VAPID_PRIVATE) webpush.setVapidDetails('mailto:up-pager@example.com', VAPID_PUBLIC, process.env.VAPID_PRIVATE);

const PORT = process.env.PORT || 3000;
const CASHIER_PIN = process.env.CASHIER_PIN || '2222';
const DELIVERY_PIN = process.env.DELIVERY_PIN || '1234';
const PUBLIC_DIR = path.join(__dirname, 'public');
const orders = new Map();
let displayCode = null; // code -> {code, order_no, status, created_at, ready_at, rating, note}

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
function staffToken(role) {
  const exp = Date.now() + 30 * 864e5;
  const sig = crypto.createHmac('sha256', CASHIER_PIN + DELIVERY_PIN).update(role + '.' + exp).digest('hex');
  return `${role}.${exp}.${sig}`;
}
function staffRole(req) {
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('staff='));
  if (!cookie) return null;
  const [role, exp, sig] = cookie.slice(6).split('.');
  if (!['cashier', 'delivery'].includes(role) || !exp || Number(exp) < Date.now() || !sig) return null;
  const expect = crypto.createHmac('sha256', CASHIER_PIN + DELIVERY_PIN).update(role + '.' + exp).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig.padEnd(64, '0').slice(0, 64)), Buffer.from(expect)) ? role : null;
}
function isStaff(req) { return !!staffRole(req); }
function isCashier(req) { return staffRole(req) === 'cashier'; }
function prune() {
  const cutoff = Date.now() - 12 * 3600e3;
  for (const [code, o] of orders) if (new Date(o.created_at).getTime() < cutoff) orders.delete(code);
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {

    if (p === '/api/foodics/webhook' && req.method === 'POST') {
      if (process.env.FOODICS_WEBHOOK_SECRET && url.searchParams.get('secret') !== process.env.FOODICS_WEBHOOK_SECRET)
        return send(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      const ev = body.event || body.type || '';
      const entity = body.entity || body.order || body.data || {};
      const number = entity.number != null ? String(entity.number) : (entity.reference ? String(entity.reference).slice(-6) : '');
      if ((ev === 'order.created' || ev === 'customer.order.created') && number) {
        prune();
        if (![...orders.values()].find(o => o.order_no === number && o.status !== 'done')) {
          const code = crypto.randomBytes(4).toString('hex');
          orders.set(code, { code, order_no: number, status: 'waiting', created_at: new Date().toISOString(), ready_at: null, rating: null, note: '', subs: [], ring_count: 0, source: 'foodics' });
        }
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const { pin } = await readBody(req);
      const role = String(pin || '') === CASHIER_PIN ? 'cashier' : String(pin || '') === DELIVERY_PIN ? 'delivery' : null;
      if (!role) return send(res, 401, { error: 'الرمز غير صحيح' });
      return send(res, 200, { ok: true, role }, 'application/json; charset=utf-8',
        { 'Set-Cookie': `staff=${staffToken(role)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}` });
    }
    if (p === '/api/orders' && req.method === 'GET') {
      if (!isStaff(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      prune();
      const rows = [...orders.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return send(res, 200, {
        orders: rows.filter(o => o.status !== 'done').map(o => ({ code: o.code, order_no: o.order_no, status: o.status, created_at: o.created_at, ready_at: o.ready_at, ring_count: o.ring_count || 0 })),
        ratings: rows.filter(o => o.rating).slice(0, 20).map(o => ({ order_no: o.order_no, rating: o.rating, note: o.note || '' })),
      });
    }
    if (p === '/api/latest' && req.method === 'GET') {
      if (!isStaff(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      prune();
      const rows = [...orders.values()].filter(o => o.status !== 'done').sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      const o = (displayCode && orders.get(displayCode) && orders.get(displayCode).status !== 'done') ? orders.get(displayCode) : rows[0];
      return send(res, 200, o ? { code: o.code, order_no: o.order_no, status: o.status, created_at: o.created_at } : { code: null });
    }
    if (p === '/api/orders' && req.method === 'POST') {
      if (!isCashier(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      const { order_no } = await readBody(req);
      const no = String(order_no || '').trim().slice(0, 12);
      if (!no) return send(res, 400, { error: 'أدخل رقم الطلب' });
      prune();
      const dup = [...orders.values()].find(o => o.order_no === no && o.status !== 'done');
      if (dup) return send(res, 409, { error: 'رقم الطلب مسجل أصلًا ولسه ما استُلم' });
      const code = crypto.randomBytes(4).toString('hex');
      orders.set(code, { code, order_no: no, status: 'waiting', created_at: new Date().toISOString(), ready_at: null, rating: null, note: '', subs: [], ring_count: 0 });
      return send(res, 200, { ok: true, code, order_no: no });
    }
    if (p === '/api/display' && req.method === 'POST') {
      if (!isCashier(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      const body = await readBody(req);
      const o = orders.get(String(body.code || ''));
      if (!o || o.status === 'done') return send(res, 404, { error: 'الطلب غير موجود' });
      displayCode = o.code;
      return send(res, 200, { ok: true, order_no: o.order_no });
    }
    const mDel = p.match(/^\/api\/orders\/([a-f0-9]+)$/);
    if (mDel && req.method === 'DELETE') {
      if (!isCashier(req)) return send(res, 401, { error: 'حذف الرقم من شاشة الكاشير فقط' });
      if (!orders.delete(mDel[1])) return send(res, 404, { error: 'الطلب غير موجود' });
      if (displayCode === mDel[1]) displayCode = null;
      return send(res, 200, { ok: true });
    }
    const mAct = p.match(/^\/api\/orders\/([a-f0-9]+)\/(ready|done|recall)$/);
    if (mAct && req.method === 'POST') {
      if (!isStaff(req)) return send(res, 401, { error: 'سجّل دخول الكاشير أولًا' });
      const o = orders.get(mAct[1]);
      if (!o) return send(res, 404, { error: 'الطلب غير موجود' });
      o.status = mAct[2] === 'recall' ? 'ready' : mAct[2];
      if (mAct[2] === 'ready' || mAct[2] === 'recall') {
        if (!o.ready_at || mAct[2] === 'ready') o.ready_at = new Date().toISOString();
        o.ring_count = (o.ring_count || 0) + 1;
        if (process.env.VAPID_PRIVATE) for (const sub of o.subs || []) {
          const payload = JSON.stringify({ title: 'طلبك جاهز — UP', body: 'طلب رقم ' + o.order_no + ' جاهز للاستلام، تفضّل للكاونتر', url: '/?c=' + o.code });
          [0, 4000, 9000].forEach(ms => setTimeout(() => webpush.sendNotification(sub, payload, { urgency: 'high' }).catch(() => {}), ms));
        }
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/join' && req.method === 'POST') {
      const { order_no } = await readBody(req);
      prune();
      const o = [...orders.values()].find(x => x.order_no === String(order_no || '').trim() && x.status !== 'done');
      if (!o) return send(res, 404, { error: 'ما لقينا طلبًا بهذا الرقم، تأكد من الرقم عند الكاشير' });
      return send(res, 200, { code: o.code, order_no: o.order_no, status: o.status });
    }
    if (p === '/api/vapid' && req.method === 'GET') return send(res, 200, { publicKey: VAPID_PUBLIC, pushReady: !!process.env.VAPID_PRIVATE });
    const mSub = p.match(/^\/api\/subscribe\/([a-f0-9]+)$/);
    if (mSub && req.method === 'POST') {
      const o = orders.get(mSub[1]);
      if (!o) return send(res, 404, { error: 'الطلب غير موجود' });
      const { subscription } = await readBody(req);
      if (!subscription || !subscription.endpoint) return send(res, 400, { error: 'اشتراك غير صالح' });
      o.subs = o.subs || [];
      if (!o.subs.find(x => x.endpoint === subscription.endpoint)) o.subs.push(subscription);
      return send(res, 200, { ok: true });
    }
    const mStatus = p.match(/^\/api\/status\/([a-f0-9]+)$/);
    if (mStatus && req.method === 'GET') {
      const o = orders.get(mStatus[1]);
      if (!o) return send(res, 404, { error: 'الطلب غير موجود' });
      return send(res, 200, { order_no: o.order_no, status: o.status, created_at: o.created_at, ready_at: o.ready_at, ring_count: o.ring_count || 0 });
    }
    const mRate = p.match(/^\/api\/rate\/([a-f0-9]+)$/);
    if (mRate && req.method === 'POST') {
      const { rating, note } = await readBody(req);
      const o = orders.get(mRate[1]);
      if (o) { o.rating = Math.max(1, Math.min(5, parseInt(rating) || 0)); o.note = String(note || '').slice(0, 300); }
      return send(res, 200, { ok: true });
    }

    if (p === '/icon-192.png' || p === '/icon-512.png') {
      const b64 = p.includes('512') ? 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAXr0lEQVR4nO3de5CdZZ3g8b6c7nR3Op37HXIjF5RwDQQQFbmM4JSKis7o7ipTLjWOro6Wqy5abjlTWrOlDs5WrbqzuMygIuwg4KDMghBucgkQSCAhAULS3bl1rt3p9L1P9zm9f2C54oV0wuk85+3f5/MXlUr186NP6nzP+55znqdy8bkrKgCIpyr1AACkIQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAElUs9wDixeums7197UZKlP3j9mtaD3UmWHqUvXXXmn1245MSvu+Ngz9XX33/i1034j6HkhgvFfKE4NFwcHC4MDRfzw8X8cKF3YLi9Z7Cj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' : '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';
      return send(res, 200, Buffer.from(b64, 'base64'), 'image/png');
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
