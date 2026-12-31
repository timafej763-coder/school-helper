'use strict';

/* ============================================================
   «Школьный помощник» — реальный сервер (Node.js, без зависимостей)
   Запуск:  node server.js  →  http://localhost:3000
   Данные:  data/db.json (создаётся автоматически)
   При первом запуске в консоль печатается секретный код админки —
   сохраните его, он больше не показывается.
   Потеряли код:  node server.js --reset-admin
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? 'public' : '.');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const SESSION_TTL = 30 * 24 * 3600 * 1000; // 30 дней
const BODY_LIMIT = 200 * 1024;             // 200 КБ на запрос
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*+-=?';
const CATS = { food:'Еда', drinks:'Напитки', study:'Учёба', errands:'Поручения', trade:'Обмен', other:'Другое' };
const STATUSES = ['active', 'taken', 'done'];

/* ---------------- Валидация ---------------- */
const RE_LOGIN  = /^[a-z0-9_.@-]{3,40}$/;
const RE_NICK   = /^[A-Za-zА-Яа-яЁё0-9 _-]{2,20}$/;
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);

/* ---------------- Пароли ---------------- */
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };
function scryptHash(pw, salt) {
  salt = salt || crypto.randomBytes(16).toString('base64');
  const hash = crypto.scryptSync(String(pw), salt, 32, SCRYPT_OPTS).toString('base64');
  return 'scrypt$' + salt + '$' + hash;
}
function scryptVerify(pw, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts[0] !== 'scrypt' || parts.length !== 3) return false;
    const calc = crypto.scryptSync(String(pw), parts[1], 32, SCRYPT_OPTS).toString('base64');
    return crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(parts[2]));
  } catch (e) { return false; }
}
function genCode(len) {
  const buf = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_CHARS[buf[i] % CODE_CHARS.length];
  return out;
}

/* ---------------- База ---------------- */
const r2 = n => Math.round(Number(n) * 100) / 100;
const now = () => Date.now();

let db = null;

function blankDb() {
  return {
    seq: 1,
    users: [], tasks: [], tx: [],
    balances: {}, escrow: {}, chats: {}, favs: {},
    settings: { commission: 5, startBonus: 500 },
    adminSecretHash: null,
    sessions: {}
  };
}

function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) { db = null; }
  if (!db || typeof db !== 'object' || !Array.isArray(db.users)) {
    db = blankDb();
    initAdminSecret();
    seed(db);
    persist();
    console.log('База создана: ' + DB_FILE);
  }
  // дозаполняем недостающие поля после обновлений
  for (const k of ['tasks','users','tx']) if (!Array.isArray(db[k])) db[k] = [];
  for (const k of ['balances','escrow','chats','favs','sessions']) if (!db[k] || typeof db[k] !== 'object') db[k] = {};
  if (!db.settings) db.settings = { commission: 5, startBonus: 500 };
  if (typeof db.seq !== 'number') db.seq = 1;
  if (!db.adminSecretHash) { initAdminSecret(); persist(); }
}

function initAdminSecret() {
  const secret = genCode(32);
  db.adminSecretHash = scryptHash(secret);
  console.log('==========================================================');
  console.log('СЕКРЕТНЫЙ КОД АДМИНКИ (покажется только сейчас):');
  console.log('  ' + secret);
  console.log('Сохраните его в надёжное место.');
  console.log('Потеряли:  node server.js --reset-admin');
  console.log('==========================================================');
}

function persist() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { console.error('Не удалось сохранить базу:', e.message); }
}
let saveTimer = null;
function saveDb() { clearTimeout(saveTimer); saveTimer = setTimeout(persist, 120); }

/* ---------------- Хелперы данных ---------------- */
function userById(id) { return db.users.find(u => u.id === id) || null; }
function nickOf(id) { const u = userById(id); return u ? u.nick : '(удалён)'; }
function getBal(id) { return r2(db.balances[id] || 0); }
function setBal(id, v) { db.balances[id] = r2(v); }
function addTx(type, userId, amount, note) {
  db.tx.unshift({ id: db.seq++, ts: now(), type, userId, nick: nickOf(userId), amount: r2(amount), note: String(note || '') });
}
function taskById(id) { return db.tasks.find(t => String(t.id) === String(id)) || null; }

function seed(d) {
  const mk = (nick, login) => {
    const u = { id: 'u' + (d.seq++), login, nick, password: scryptHash('demo1234'), secretCode: genCode(16), created: now(), consent: true };
    d.users.push(u);
    d.balances[u.id] = 500;
    return u;
  };
  const dima = mk('Дима', 'dima');
  const anya = mk('Аня', 'anya');
  const sonya = mk('Соня', 'sonya');
  const maks = mk('Макс', 'maks');
  const vlad = mk('Влад', 'vlad');

  const t1 = { id: d.seq++, title: 'Принести шаурму с курицей', category: 'food', rewardType: 'money',
    rewardMoney: 150, rewardText: '', reward: '150 ₽', description: 'Из ларька, без острого.',
    status: 'active', authorId: dima.id, takenById: null, date: now() - 1800000 };
  const t2 = { id: d.seq++, title: 'Вода из КБ (0.5 л, негазированная)', category: 'drinks', rewardType: 'other',
    rewardMoney: 0, rewardText: 'Шоколадка', reward: '🎁 Шоколадка', description: 'Срочно! Забыла бутылку дома, а физра через 20 минут.',
    status: 'active', authorId: anya.id, takenById: null, date: now() - 3600000 };
  const t3 = { id: d.seq++, title: 'Помочь с алгеброй', category: 'study', rewardType: 'other',
    rewardMoney: 0, rewardText: 'Взаимно', reward: '🎁 Взаимно', description: 'Квадратные уравнения, 10 штук.',
    status: 'taken', authorId: sonya.id, takenById: maks.id, date: now() - 7200000 };
  const t4 = { id: d.seq++, title: 'Взять сменку', category: 'errands', rewardType: 'money',
    rewardMoney: 50, rewardText: '', reward: '50 ₽', description: 'Красные кроссовки, 2-я полка в раздевалке.',
    status: 'active', authorId: vlad.id, takenById: null, date: now() - 10800000 };

  d.tasks.push(t1, t2, t3, t4);
  d.balances[dima.id] = r2(500 - 150);
  d.escrow[String(t1.id)] = { amount: 150, commission: 7.5, toExecutor: 142.5, fromId: dima.id };
  d.balances[vlad.id] = r2(500 - 50);
  d.escrow[String(t4.id)] = { amount: 50, commission: 2.5, toExecutor: 47.5, fromId: vlad.id };
}

/* ---------------- HTTP хелперы ---------------- */
function send(res, code, obj, headers) {
  const body = obj === undefined ? '' : JSON.stringify(obj);
  const h = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
  }, headers || {});
  res.writeHead(code, h);
  res.end(body);
}
const ok = (res, obj) => send(res, 200, obj || { ok: true });
const fail = (res, code, msg) => send(res, code, { error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(new Error('Слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { resolve(null); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { userId, exp: now() + SESSION_TTL };
  saveDb();
  return token;
}

function getSession(req) {
  const t = parseCookies(req).sid;
  if (!t) return null;
  const s = db.sessions[t];
  if (!s || s.exp < now()) { if (s) { delete db.sessions[t]; saveDb(); } return null; }
  return { token: t, userId: s.userId, admin: !!s.admin };
}

function sessionCookie(req, token) {
  const secure = (req.headers['x-forwarded-proto'] === 'https');
  return 'sid=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + (SESSION_TTL / 1000) + (secure ? '; Secure' : '');
}
const CLEAR_COOKIE = 'sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0';

function meView(u) {
  const frozen = Object.values(db.escrow)
    .filter(e => e.fromId === u.id)
    .reduce((s, e) => s + e.amount, 0);
  return {
    id: u.id, login: u.login, nick: u.nick, secretCode: u.secretCode,
    balance: getBal(u.id), frozen: r2(frozen),
    favs: (db.favs[u.id] || []).slice(),
    commission: db.settings.commission, startBonus: db.settings.startBonus
  };
}

function taskView(t) {
  return Object.assign({}, t, {
    id: String(t.id),
    authorNick: nickOf(t.authorId),
    takenNick: t.takenById ? nickOf(t.takenById) : null
  });
}

/* ---------------- Простая защита от перебора ---------------- */
const attempts = {};
function rateLimit(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'x').split(',')[0].trim();
  const key = ip + ':' + req.url;
  const list = (attempts[key] || []).filter(ts => ts > now() - 10 * 60 * 1000);
  if (list.length >= 20) return false;
  list.push(now());
  attempts[key] = list;
  return true;
}

/* ---------------- Роутер ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, 500, 'Внутренняя ошибка сервера');
  }
});

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/')) {
    if (req.method === 'GET') return handleApi(req, res, pathname, url.searchParams, {});
    const body = await readBody(req);
    if (body === null) return fail(res, 400, 'Некорректный JSON');
    // защита от CSRF: для изменяющих запросов Origin (если передан) должен совпадать с Host
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      try { if (new URL(origin).host !== req.headers.host) return fail(res, 403, 'Чужой origin'); }
      catch (e) { return fail(res, 403, 'Чужой origin'); }
    }
    return handleApi(req, res, pathname, url.searchParams, body);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Метод не поддерживается');
  return serveStatic(req, res, pathname);
}

/* ---------------- API ---------------- */
async function handleApi(req, res, pathname, params, body) {
  const method = req.method;
  const sess = getSession(req);
  const me = sess ? userById(sess.userId) : null;
  const isAdmin = !!(sess && sess.admin);

  /* ---- публичные ---- */
  if (method === 'POST' && pathname === '/api/register') {
    if (!rateLimit(req)) return fail(res, 429, 'Слишком много попыток, попробуйте позже');
    if (!body) return fail(res, 400, 'Некорректные данные');
    const nick = clean(body.nick, 20);
    const login = clean(body.login, 40).toLowerCase();
    const pass = String(body.password || '');
    if (!RE_NICK.test(nick)) return fail(res, 400, 'Ник: 2–20 символов, без спецсимволов');
    if (!RE_LOGIN.test(login)) return fail(res, 400, 'Логин: 3–40 символов, латиница/цифры/._@-');
    if (pass.length < 8) return fail(res, 400, 'Пароль минимум 8 символов');
    if (body.consent !== true) return fail(res, 400, 'Нужно согласие с правилами');
    if (db.users.some(u => u.login === login)) return fail(res, 409, 'Логин занят');
    if (db.users.some(u => u.nick.toLowerCase() === nick.toLowerCase())) return fail(res, 409, 'Ник занят');

    const u = { id: 'u' + (db.seq++), login, nick, password: scryptHash(pass), secretCode: genCode(16), created: now(), consent: true };
    db.users.push(u);
    const bonus = Math.max(0, Number(db.settings.startBonus) || 0);
    if (bonus > 0) { setBal(u.id, bonus); addTx('bonus', u.id, bonus, 'Бонус за регистрацию'); }
    const token = createSession(u.id);
    saveDb();
    return send(res, 200, { user: meView(u) }, { 'Set-Cookie': sessionCookie(req, token) });
  }

  if (method === 'POST' && pathname === '/api/login') {
    if (!rateLimit(req)) return fail(res, 429, 'Слишком много попыток, попробуйте позже');
    if (!body) return fail(res, 400, 'Некорректные данные');
    const login = clean(body.login, 40).toLowerCase();
    const u = db.users.find(x => x.login === login);
    const okPass = u ? scryptVerify(String(body.password || ''), u.password) : false;
    if (!u || !okPass) return fail(res, 401, 'Неверный логин или пароль');
    const token = createSession(u.id);
    return send(res, 200, { user: meView(u) }, { 'Set-Cookie': sessionCookie(req, token) });
  }

  if (method === 'POST' && pathname === '/api/logout') {
    if (sess) { delete db.sessions[sess.token]; saveDb(); }
    return send(res, 200, { ok: true }, { 'Set-Cookie': CLEAR_COOKIE });
  }

  if (method === 'GET' && pathname === '/api/me') {
    if (!me) return ok(res, { user: null, isAdmin });
    return ok(res, { user: meView(me), isAdmin });
  }

  if (method === 'GET' && pathname === '/api/tasks') {
    let list = db.tasks.slice();
    const cat = params.get('category');
    const status = params.get('status');
    const q = clean(params.get('q') || '', 60).toLowerCase();
    const sort = params.get('sort') || 'new';
    const favOnly = params.get('fav') === '1';
    if (cat && CATS[cat]) list = list.filter(t => t.category === cat);
    if (status && STATUSES.includes(status)) list = list.filter(t => t.status === status);
    if (q) list = list.filter(t => (t.title + ' ' + (t.description || '')).toLowerCase().includes(q));
    if (favOnly && me) {
      const favs = db.favs[me.id] || [];
      list = list.filter(t => favs.includes(String(t.id)));
    }
    if (sort === 'reward') list.sort((a, b) => (b.rewardMoney || 0) - (a.rewardMoney || 0));
    else list.sort((a, b) => b.date - a.date);
    return ok(res, { tasks: list.map(taskView) });
  }

  if (method === 'GET' && pathname === '/api/wallet') {
    if (!me) return fail(res, 401, 'Нужен вход');
    const frozen = Object.values(db.escrow).filter(e => e.fromId === me.id).reduce((s, e) => s + e.amount, 0);
    const tx = db.tx.filter(t => t.userId === me.id).slice(0, 200);
    return ok(res, { balance: getBal(me.id), frozen: r2(frozen), tx });
  }

  const taskMatch = pathname.match(/^\/api\/tasks\/(\w+)\/(take|complete|cancel|chat)$/);

  if (method === 'POST' && pathname === '/api/tasks') {
    if (!me) return fail(res, 401, 'Нужен вход');
    if (!body) return fail(res, 400, 'Некорректные данные');
    const title = clean(body.title, 70);
    const description = clean(body.description, 300);
    const category = CATS[body.category] ? body.category : null;
    const rewardType = body.rewardType === 'money' ? 'money' : 'other';
    if (!title || title.length < 3) return fail(res, 400, 'Название минимум 3 символа');
    if (!description || description.length < 5) return fail(res, 400, 'Описание минимум 5 символов');
    if (!category) return fail(res, 400, 'Неизвестная категория');

    let rewardMoney = 0, rewardText = '', reward = '', esc = null;
    if (rewardType === 'money') {
      rewardMoney = r2(Number(body.rewardMoney));
      if (!(rewardMoney >= 10) || rewardMoney > 100000) return fail(res, 400, 'Сумма: от 10 ₽ до 100 000 ₽');
      if (getBal(me.id) < rewardMoney) return fail(res, 400, 'Недостаточно средств на балансе');
      const commission = r2(rewardMoney * db.settings.commission / 100);
      const toExecutor = r2(rewardMoney - commission);
      reward = r2(rewardMoney) + ' ₽';
      setBal(me.id, getBal(me.id) - rewardMoney);
      addTx('hold', me.id, -rewardMoney, 'Заморожено: ' + title);
      esc = { amount: rewardMoney, commission, toExecutor, fromId: me.id };
    } else {
      rewardText = clean(body.rewardText, 40);
      if (!rewardText) return fail(res, 400, 'Укажите награду');
      reward = '🎁 ' + rewardText;
    }

    const t = {
      id: db.seq++, title, category, rewardType, rewardMoney, rewardText, reward,
      description, status: 'active', authorId: me.id, takenById: null, date: now()
    };
    db.tasks.unshift(t);
    if (esc) db.escrow[String(t.id)] = esc;
    saveDb();
    return ok(res, { task: taskView(t) });
  }

  if (taskMatch) {
    const t = taskById(taskMatch[1]);
    if (!t) return fail(res, 404, 'Задание не найдено');
    const action = taskMatch[2];

    if (action === 'take' && method === 'POST') {
      if (!me) return fail(res, 401, 'Нужен вход');
      if (t.status !== 'active') return fail(res, 409, 'Задание уже не активно');
      if (t.authorId === me.id) return fail(res, 403, 'Это ваше задание');
      t.status = 'taken';
      t.takenById = me.id;
      saveDb();
      return ok(res, { task: taskView(t) });
    }

    if (action === 'complete' && method === 'POST') {
      if (!me) return fail(res, 401, 'Нужен вход');
      if (t.authorId !== me.id) return fail(res, 403, 'Только автор может подтвердить выполнение');
      if (t.status !== 'taken') return fail(res, 409, 'Задание не в работе');
      const e = db.escrow[String(t.id)];
      if (e && t.takenById) {
        setBal(t.takenById, getBal(t.takenById) + e.toExecutor);
        addTx('in', t.takenById, e.toExecutor, 'Задание: ' + t.title);
        setBal('PLATFORM', getBal('PLATFORM') + e.commission);
        addTx('comm', 'PLATFORM', e.commission, 'Комиссия с: ' + t.title);
        delete db.escrow[String(t.id)];
      }
      t.status = 'done';
      saveDb();
      return ok(res, { task: taskView(t) });
    }

    if (action === 'cancel' && method === 'POST') {
      if (!me) return fail(res, 401, 'Нужен вход');
      if (t.authorId !== me.id) return fail(res, 403, 'Только автор может отменить задание');
      if (t.status !== 'active') return fail(res, 409, 'Активное задание можно отменить только пока оно не взято');
      const e = db.escrow[String(t.id)];
      if (e) {
        setBal(e.fromId, getBal(e.fromId) + e.amount);
        addTx('refund', e.fromId, e.amount, 'Возврат: ' + t.title);
        delete db.escrow[String(t.id)];
      }
      db.tasks = db.tasks.filter(x => String(x.id) !== String(t.id));
      delete db.chats[String(t.id)];
      saveDb();
      return ok(res, { ok: true });
    }

    if (action === 'chat') {
      if (!me) return fail(res, 401, 'Нужен вход');
      const key = String(t.id);
      if (method === 'GET') return ok(res, { messages: db.chats[key] || [] });
      if (method === 'POST') {
        const text = clean(body.text, 500);
        if (!text) return fail(res, 400, 'Пустое сообщение');
        db.chats[key] = db.chats[key] || [];
        db.chats[key].push({ id: db.seq++, userId: me.id, nick: me.nick, text, ts: now() });
        if (db.chats[key].length > 300) db.chats[key] = db.chats[key].slice(-300);
        saveDb();
        return ok(res, { messages: db.chats[key] });
      }
    }
  }

  if (method === 'POST' && /^\/api\/favs\/(\w+)$/.test(pathname)) {
    if (!me) return fail(res, 401, 'Нужен вход');
    const id = pathname.split('/')[3];
    const favs = db.favs[me.id] = db.favs[me.id] || [];
    const i = favs.indexOf(id);
    if (i >= 0) favs.splice(i, 1); else favs.push(id);
    saveDb();
    return ok(res, { favs, added: i < 0 });
  }

  /* ---- админка ---- */
  if (pathname === '/api/admin/login' && method === 'POST') {
    if (!rateLimit(req)) return fail(res, 429, 'Слишком много попыток, попробуйте позже');
    if (!sess) return fail(res, 401, 'Сначала войдите в обычный аккаунт');
    const okPass = scryptVerify(String(body.code || ''), db.adminSecretHash);
    if (!okPass) return fail(res, 403, 'Неверный код');
    db.sessions[sess.token].admin = true;
    saveDb();
    return ok(res, { ok: true });
  }

  if (pathname.startsWith('/api/admin')) {
    if (!isAdmin) return fail(res, 403, 'Нет доступа');

    if (method === 'GET' && pathname === '/api/admin/stats') {
      return ok(res, {
        users: db.users.length, ads: db.tasks.length, txCount: db.tx.length,
        cash: getBal('PLATFORM'), commission: db.settings.commission, startBonus: db.settings.startBonus
      });
    }

    if (method === 'GET' && pathname === '/api/admin/users') {
      return ok(res, { users: db.users.map(u => ({ id: u.id, nick: u.nick, login: u.login, balance: getBal(u.id), created: u.created })) });
    }

    if (method === 'POST' && pathname === '/api/admin/users') {
      const nick = clean(body.nick, 20);
      const login = clean(body.login, 40).toLowerCase();
      if (!RE_NICK.test(nick)) return fail(res, 400, 'Некорректный ник');
      if (!RE_LOGIN.test(login)) return fail(res, 400, 'Некорректный логин');
      if (db.users.some(u => u.login === login)) return fail(res, 409, 'Логин занят');
      let genPass = null;
      const pass = body.password ? String(body.password) : (genPass = genCode(10));
      if (pass.length < 8) return fail(res, 400, 'Пароль минимум 8 символов');
      const u = { id: 'u' + (db.seq++), login, nick, password: scryptHash(pass), secretCode: genCode(16), created: now(), consent: true };
      db.users.push(u);
      setBal(u.id, Math.max(0, Number(body.balance) || 0));
      saveDb();
      return ok(res, { user: { id: u.id, nick: u.nick, login: u.login, balance: getBal(u.id), created: u.created }, password: genPass || undefined });
    }

    const admUser = pathname.match(/^\/api\/admin\/users\/(\w+)$/);
    if (admUser && (method === 'PATCH' || method === 'DELETE')) {
      const u = userById(admUser[1]);
      if (!u) return fail(res, 404, 'Пользователь не найден');

      if (method === 'PATCH') {
        const nick = clean(body.nick, 20);
        const login = clean(body.login, 40).toLowerCase();
        if (!RE_NICK.test(nick)) return fail(res, 400, 'Некорректный ник');
        if (!RE_LOGIN.test(login)) return fail(res, 400, 'Некорректный логин');
        if (db.users.some(x => x.login === login && x.id !== u.id)) return fail(res, 409, 'Логин занят');
        u.nick = nick; u.login = login;
        if (body.password) u.password = scryptHash(String(body.password));
        if (body.balance !== undefined) {
          setBal(u.id, Math.max(0, Number(body.balance) || 0));
          addTx('admin', u.id, 0, 'Баланс изменён админом');
        }
        saveDb();
        return ok(res, { user: { id: u.id, nick: u.nick, login: u.login, balance: getBal(u.id), created: u.created } });
      }

      if (method === 'DELETE') {
        // удаляем сессии пользователя, его баланс, транзакции и его сообщения в чатах
        for (const tk of Object.keys(db.sessions)) if (db.sessions[tk].userId === u.id) delete db.sessions[tk];
        delete db.balances[u.id];
        db.tx = db.tx.filter(t => t.userId !== u.id);
        for (const k of Object.keys(db.chats)) db.chats[k] = db.chats[k].filter(m => m.userId !== u.id);
        delete db.favs[u.id];
        // задания остаются, автор отображается как «(удалён)»
        db.users = db.users.filter(x => x.id !== u.id);
        saveDb();
        return ok(res, { ok: true });
      }
    }

    if (method === 'GET' && pathname === '/api/admin/ads') {
      return ok(res, { tasks: db.tasks.map(taskView) });
    }

    const admAd = pathname.match(/^\/api\/admin\/ads\/(\w+)$/);
    if (admAd && (method === 'PATCH' || method === 'DELETE')) {
      const t = taskById(admAd[1]);
      if (!t) return fail(res, 404, 'Задание не найдено');
      if (method === 'PATCH') {
        const title = clean(body.title, 70);
        const description = clean(body.description, 300);
        const reward = clean(body.reward, 40);
        if (!title) return fail(res, 400, 'Название обязательно');
        t.title = title; t.description = description; t.reward = reward;
        if (STATUSES.includes(body.status)) t.status = body.status;
        saveDb();
        return ok(res, { task: taskView(t) });
      }
      if (method === 'DELETE') {
        const e = db.escrow[String(t.id)];
        if (e) { // возврат автору при удалении денежного задания
          setBal(e.fromId, getBal(e.fromId) + e.amount);
          addTx('refund', e.fromId, e.amount, 'Возврат (удалено админом): ' + t.title);
          delete db.escrow[String(t.id)];
        }
        db.tasks = db.tasks.filter(x => String(x.id) !== String(t.id));
        delete db.chats[String(t.id)];
        saveDb();
        return ok(res, { ok: true });
      }
    }

    if (method === 'DELETE' && pathname === '/api/admin/ads') {
      for (const id of Object.keys(db.escrow)) {
        const e = db.escrow[id];
        setBal(e.fromId, getBal(e.fromId) + e.amount);
        addTx('refund', e.fromId, e.amount, 'Возврат (массовое удаление)');
      }
      db.escrow = {};
      db.tasks = [];
      db.chats = {};
      saveDb();
      return ok(res, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/admin/tx') {
      return ok(res, { tx: db.tx.slice(0, 500) });
    }
    if (method === 'DELETE' && pathname === '/api/admin/tx') {
      db.tx = [];
      saveDb();
      return ok(res, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/admin/settings') {
      const c = Number(body.commission), b = Number(body.startBonus);
      if (!isNaN(c) && c >= 0 && c <= 50) db.settings.commission = c;
      if (!isNaN(b) && b >= 0) db.settings.startBonus = r2(b);
      saveDb();
      return ok(res, { settings: db.settings });
    }

    if (method === 'POST' && pathname === '/api/admin/secret') {
      const secret = genCode(32);
      db.adminSecretHash = scryptHash(secret);
      saveDb();
      return ok(res, { secret }); // показываем один раз
    }

    if (method === 'GET' && pathname === '/api/admin/export') {
      const data = {
        seq: db.seq,
        users: db.users.map(u => ({ id: u.id, login: u.login, nick: u.nick, secretCode: u.secretCode, created: u.created, consent: u.consent })),
        tasks: db.tasks,
        balances: db.balances,
        escrow: db.escrow,
        tx: db.tx,
        chats: db.chats,
        favs: db.favs,
        settings: db.settings
      };
      return send(res, 200, data, {
        'Content-Disposition': 'attachment; filename="backup-' + now() + '.json"'
      });
    }

    if (method === 'POST' && pathname === '/api/admin/reset') {
      const old = db.sessions;
      db = blankDb();
      db.sessions = old; // разлогинивать не обязательно, но админ-доступ сохраним
      for (const tk of Object.keys(db.sessions)) db.sessions[tk].admin = false;
      initAdminSecret();
      seed(db);
      persist();
      return ok(res, { ok: true });
    }
  }

  return fail(res, 404, 'Не найдено');
}

/* ---------------- Статика ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  const fp = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!fp.startsWith(PUBLIC_DIR + path.sep) && fp !== PUBLIC_DIR) return send(res, 404, { error: 'Не найдено' });
  fs.readFile(fp, (err, data) => {
    if (err) return send(res, 404, { error: 'Не найдено' });
    const ext = path.extname(fp).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  });
}

/* ---------------- Старт ---------------- */
loadDb();

if (process.argv.includes('--reset-admin')) {
  initAdminSecret();
  persist();
  console.log('Секретный код админки сброшен. Данные пользователей сохранены.');
  process.exit(0);
}

server.listen(PORT, () => {
  console.log('«Школьный помощник» запущен:  http://localhost:' + PORT);
  console.log('Данные: ' + DB_FILE);
});

process.on('SIGINT', () => { persist(); process.exit(0); });
process.on('SIGTERM', () => { persist(); process.exit(0); });