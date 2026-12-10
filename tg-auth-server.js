/*
 * Сервер магазина NLS: вход через Telegram, заказы в базе данных, бот с меню.
 * Node.js 18+. Зависимость: pg (ставится командой npm install).
 *
 * Как это работает:
 *   1. Сайт просит у сервера одноразовый токен (POST /tg/start) и получает ссылку t.me/<бот>?start=login_<токен>.
 *   2. Пользователь открывает ссылку и нажимает Start. Telegram сам присылает боту
 *      его настоящий id и ник, подделать их нельзя.
 *   3. Сайт опрашивает сервер (GET /tg/poll?token=...). Когда бот подтвердил токен, сервер
 *      создаёт пользователя в базе и выдаёт сайту сессию (длинный секретный токен на 30 дней).
 *   3б. Без Telegram: аккаунт по логину и паролю (POST /auth/register, /auth/login). Пароль хранится
 *      только как хеш scrypt с солью. Профиль (имя, UID, ник) лежит в базе: POST /profile, GET /me.
 *   4. С этой сессией сайт создаёт заказы (POST /orders) и читает их (GET /orders).
 *      Цены сервер считает сам по catalog.js, подделать сумму с сайта нельзя.
 *   5. Владельцу бот присылает заказ с кнопками «В работу / Выполнен / Отменить».
 *      Покупатель получает уведомление о смене статуса и видит заказы в боте («Мои заказы»).
 *
 * Переменные окружения:
 *   BOT_TOKEN     токен бота от @BotFather (обязательно)
 *   DATABASE_URL  адрес базы PostgreSQL (в Railway: Variable Reference на Postgres → DATABASE_URL).
 *                 Без неё сервер работает по-старому: вход есть, заказы на сервере отключены.
 *   ALLOW_ORIGIN  адрес сайта для CORS, например https://shop.example.com (по умолчанию *)
 *   ADMIN_IDS     Telegram id владельца (или нескольких через запятую). Свой id покажет команда /id в боте.
 *   PORT          порт сервера (по умолчанию 8787)
 *   TIMEZONE      часовой пояс для времени заказа (по умолчанию Europe/Moscow)
 *   SHOP_URL      адрес магазина для кнопки меню (по умолчанию https://nlsshop.vercel.app)
 *   CHANNEL_URL   адрес канала (по умолчанию https://t.me/PUBGM_NAMELESS)
 *   SUPPORT_URL   ссылка на поддержку, например https://t.me/ваш_ник (если не задана, кнопки нет)
 *   LEGACY_ORDERS поставь 0, чтобы отключить старый приём заказов без входа (POST /order)
 *
 * Бот работает через getUpdates, поэтому у него не должен быть установлен webhook.
 */
const http = require('http');
const crypto = require('crypto');
let Pool = null;
try { Pool = require('pg').Pool; } catch (e) { /* pg не установлен: работаем без базы */ }
const CATALOG = require('./catalog.js');

const TOKEN = process.env.BOT_TOKEN;
const PORT = +process.env.PORT || 8787;
const ORIGINS = (process.env.ALLOW_ORIGIN || '*')
  .split(',')
  .map(x => x.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, ''))
  .filter(Boolean);
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x));
const TZ = process.env.TIMEZONE || 'Europe/Moscow';
const DATABASE_URL = process.env.DATABASE_URL || '';
const LEGACY_ORDERS = process.env.LEGACY_ORDERS !== '0';
const TTL = 5 * 60 * 1000;
const MAX_PENDING = 5000;
const SESSION_TTL = 30 * 24 * 3600e3;

if (!TOKEN) { console.error('Задай BOT_TOKEN'); process.exit(1); }

// Неожиданная ошибка не должна ронять сервер и вызывать бесконечные перезапуски: пишем в лог и работаем дальше
process.on('uncaughtException', e => console.error('uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e && e.stack || e));

const API = 'https://api.telegram.org/bot' + TOKEN;
const pending = new Map(); // токен входа -> { exp, user }
let botName = '';
let pool = null;           // подключение к базе (null, если базы нет)

async function tg(method, body) {
  const r = await fetch(API + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  return r.json();
}

function sweep() {
  const now = Date.now();
  for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
}

const esc = v => String(v).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
function str(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); }
const money = n => Number(n).toLocaleString('ru-RU') + ' ₽';
const fmtDate = (ts, short, lang) => new Date(Number(ts)).toLocaleString(lang === 'en' ? 'en-GB' : 'ru-RU', short
  ? { timeZone: TZ, day: '2-digit', month: '2-digit' }
  : { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/* Время в базе хранится текстом «ГГГГ-ММ-ДД ЧЧ:ММ:СС» по часовому поясу TIMEZONE: так его видно в таблице и оно сортируется правильно */
function tsFmt(ms) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(Number(ms)))) p[x.type] = x.value;
  return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
}
function tsParse(str) {   // обратно в миллисекунды (для сайта и бота)
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(String(str || ''));
  if (!m) return 0;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  let ms = asUtc;
  for (let i = 0; i < 3; i++) ms = asUtc - (Date.parse(tsFmt(ms).replace(' ', 'T') + 'Z') - Math.floor(ms / 1000) * 1000);
  return ms;
}

/* ===== База данных (PostgreSQL). SQL написан просто, чтобы работал и в тестах ===== */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY,
     tg_id TEXT NOT NULL UNIQUE,
     username TEXT NOT NULL DEFAULT '',
     first_name TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     last_login TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     expires_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`,
  `CREATE TABLE IF NOT EXISTS orders (
     no TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     tg_id TEXT NOT NULL,
     player_uid TEXT NOT NULL,
     player_name TEXT NOT NULL DEFAULT '',
     pay TEXT NOT NULL,
     uc BIGINT NOT NULL,
     total BIGINT NOT NULL,
     items TEXT NOT NULL,
     status TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS orders_user ON orders (user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS orders_tg ON orders (tg_id, created_at)`,
  // язык бота, выбранный пользователем (ru / en)
  `CREATE TABLE IF NOT EXISTS bot_langs (
     tg_id TEXT PRIMARY KEY,
     lang TEXT NOT NULL)`
];

const TZ_SQL = TZ.replace(/[^A-Za-z0-9_\/+-]/g, '') || 'Europe/Moscow';
const TIME_COLS = [['users', 'created_at'], ['users', 'last_login'], ['sessions', 'created_at'], ['sessions', 'expires_at'], ['orders', 'created_at'], ['orders', 'updated_at']];
const colExists = (t, c, type) => `EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${t}' AND column_name = '${c}'${type ? " AND data_type = '" + type + "'" : ''})`;

// Дополнения к схеме для аккаунтов по паролю и профиля. Безопасно выполняются при каждом запуске.
const MIGRATE = [
  `ALTER TABLE users ALTER COLUMN tg_id DROP NOT NULL`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS login TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS login_key TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pw_hash TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS profile TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_login_key ON users (login_key)`,
  // убираем лишнее из прошлой версии: триггеры и колонки *_txt
  ...['users', 'orders', 'sessions'].flatMap(t => [`DROP TRIGGER IF EXISTS nls_${t}_times ON ${t}`, `DROP FUNCTION IF EXISTS nls_${t}_times()`]),
  ...TIME_COLS.map(([t, c]) => `ALTER TABLE ${t} DROP COLUMN IF EXISTS ${c}_txt`),
  // время: число (мс) -> текст «ГГГГ-ММ-ДД ЧЧ:ММ:СС»
  ...TIME_COLS.map(([t, c]) => `DO $$ BEGIN IF ${colExists(t, c, 'bigint')} THEN
     ALTER TABLE ${t} ALTER COLUMN ${c} TYPE TEXT USING to_char(to_timestamp(${c}::double precision / 1000.0) AT TIME ZONE '${TZ_SQL}', 'YYYY-MM-DD HH24:MI:SS');
   END IF; END $$`),
  // уровень аккаунта (колонка в таблице users, обновляется сервером)
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS level TEXT NOT NULL DEFAULT '1 · Бронза'`,
  // промокод и размер скидки в заказе
  `ALTER TABLE orders ADD COLUMN IF NOT EXISTS promo TEXT`,
  `ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount BIGINT NOT NULL DEFAULT 0`,
  // orders.player_id -> orders.player_uid
  `DO $$ BEGIN IF ${colExists('orders', 'player_id')} THEN ALTER TABLE orders RENAME COLUMN player_id TO player_uid; END IF; END $$`
];

async function dbq(sql, params) { return (await pool.query(sql, params || [])).rows; }

async function initDb() {
  if (!DATABASE_URL) { console.warn('DATABASE_URL не задан: заказы на сервере и «Мои заказы» отключены'); return; }
  if (!Pool) { console.error('Модуль pg не найден: выполни npm install. Заказы на сервере отключены'); return; }
  // Приватная сеть Railway поднимается не сразу после старта, поэтому пробуем несколько раз (всего около 45 секунд)
  const TRIES = 6;
  for (let n = 1; n <= TRIES; n++) {
    const p = new Pool({ connectionString: DATABASE_URL, ssl: process.env.PGSSL === '1' ? { rejectUnauthorized: false } : undefined });
    p.on('error', e => console.error('pg:', e.message));
    try {
      for (const sql of SCHEMA) await p.query(sql);
      for (const sql of MIGRATE) await p.query(sql);
      await migrateIds(p);
      pool = p;
      console.log('База данных подключена');
      return;
    } catch (e) {
      console.error('База: попытка ' + n + '/' + TRIES + ' не удалась:', e.code || '', e.message);
      try { await p.end(); } catch (e2) { /* закрыто */ }
      if (n < TRIES) await new Promise(r => setTimeout(r, n * 3000));
    }
  }
  console.error('Не удалось подключиться к базе: заказы на сервере отключены. Проверь DATABASE_URL (Variable Reference на Postgres)');
}

const hashTok = t => crypto.createHash('sha256').update(t).digest('hex');
const isUnique = e => !!e && (e.code === '23505' || /UNIQUE constraint failed|duplicate key/i.test(String(e.message)));

// ID профиля: 8 цифр, первая цифра не 0 (например 48271905)
function newPid() { return String(crypto.randomInt(10000000, 100000000)); }

// Один раз: users.id становится цифровым ID профиля (тем же, что виден на сайте), колонка pid удаляется.
// Те же цифры подставляются в orders.user_id и sessions.user_id, так что в базе нигде не остаётся букв-идентификаторов.
async function migrateIds(p) {
  if (!(await p.query('SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = \'users\' AND column_name = \'pid\'')).rows.length) return;
  const c = await p.connect();
  try {
    await c.query('BEGIN');
    const rows = (await c.query('SELECT id, pid FROM users')).rows;
    const used = new Set();
    for (const r of rows) { if (/^\d+$/.test(r.id)) used.add(r.id); if (/^\d+$/.test(r.pid || '')) used.add(r.pid); }
    let changed = 0;
    for (const r of rows) {
      if (/^\d+$/.test(r.id)) continue;   // уже цифровой
      let uid = /^\d+$/.test(r.pid || '') ? r.pid : '';
      while (!uid || (used.has(uid) && uid !== r.pid)) uid = newPid();
      used.add(uid);
      await c.query('UPDATE orders SET user_id = $1 WHERE user_id = $2', [uid, r.id]);
      await c.query('UPDATE sessions SET user_id = $1 WHERE user_id = $2', [uid, r.id]);
      await c.query('UPDATE users SET id = $1 WHERE id = $2', [uid, r.id]);
      changed++;
    }
    await c.query('ALTER TABLE users DROP COLUMN pid');
    await c.query('COMMIT');
    console.log('ID профиля в базе теперь цифровые: ' + changed);
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (e2) { /* нет транзакции */ }
    throw e;
  } finally { c.release(); }
}

async function upsertUser(u) {
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    try {
      const rows = await dbq(
        `INSERT INTO users (id, tg_id, username, first_name, created_at, last_login) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (tg_id) DO UPDATE SET username = $3, first_name = $4, last_login = $5
         RETURNING id, tg_id, username, first_name`,
        [newPid(), String(u.id), str(u.username, 32), str(u.first_name, 64), tsFmt(now)]);
      return rows[0];
    } catch (e) { if (!isUnique(e)) throw e; }   // совпал случайный ID: пробуем другой
  }
  throw new Error('не удалось создать пользователя');
}

/* --- Пароли: scrypt с солью, сравнение за постоянное время --- */
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(String(pw), salt, 64, (e, k) => e ? rej(e) : res(k)));
const DUMMY_SALT = crypto.randomBytes(16);
async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  return 's1$' + salt.toString('base64') + '$' + (await scrypt(pw, salt)).toString('base64');
}
async function checkPw(pw, stored) {
  const p = String(stored || '').split('$');
  if (p[0] !== 's1' || p.length !== 3) { await scrypt(pw, DUMMY_SALT); return false; }   // нет такого пользователя: тратим то же время
  const want = Buffer.from(p[2], 'base64'), got = await scrypt(pw, Buffer.from(p[1], 'base64'));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const LOGIN_RE = /^[A-Za-z0-9_.-]{3,20}$/;
const USER_COLS = `u.id, u.tg_id, u.username, u.first_name, u.login, u.profile, u.created_at, (u.pw_hash IS NOT NULL) AS has_pw`;

async function loadUser(id) {
  const rows = await dbq(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [id]);
  return rows[0] || null;
}

function cleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  let tg = str(p.tg, 33).replace(/^@/, '');
  tg = /^[A-Za-z0-9_]{5,32}$/.test(tg) ? '@' + tg : '';
  const accs = [];
  for (const a of (Array.isArray(p.accs) ? p.accs : []).slice(0, 10)) {
    const id = str(a && a.id, 12);
    if (/^\d{6,12}$/.test(id) && !accs.some(x => x.id === id)) accs.push({ id, name: str(a.name, 20) });
  }
  return { name: str(p.name, 24), tg, accs };
}

async function userInfo(u) {
  let profile = null;
  try { profile = cleanProfile(JSON.parse(u.profile)); } catch (e) { /* профиль ещё не сохранялся */ }
  return {
    id: u.tg_id || '', username: u.username || '', first_name: u.first_name || '',
    login: u.login || '', pid: u.id, createdAt: tsParse(u.created_at),
    hasPassword: !!u.has_pw, tg: u.tg_id ? { id: u.tg_id, username: u.username || '' } : null,
    profile
  };
}

// null, если логин занят
async function registerUser(login, pw) {
  const hash = await hashPw(pw), now = Date.now(), key = login.toLowerCase();
  for (let i = 0; i < 3; i++) {
    try {
      const rows = await dbq(
        `INSERT INTO users (id, tg_id, username, first_name, created_at, last_login, login, login_key, pw_hash)
         VALUES ($1, NULL, '', '', $2, $2, $3, $4, $5) RETURNING id`,
        [newPid(), tsFmt(now), login, key, hash]);
      return rows[0];
    } catch (e) {
      if (!isUnique(e)) throw e;
      if ((await dbq('SELECT 1 AS x FROM users WHERE login_key = $1', [key])).length) return null;
    }
  }
  throw new Error('не удалось создать аккаунт');
}

async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await dbq('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
    [hashTok(token), userId, tsFmt(now), tsFmt(now + SESSION_TTL)]);
  // держим не больше 10 последних сессий на человека
  await dbq(`DELETE FROM sessions WHERE user_id = $1 AND token_hash NOT IN
             (SELECT token_hash FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10)`, [userId]);
  return token;
}

function bearer(req) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(String(req.headers.authorization || ''));
  return m ? m[1] : '';
}

async function authUser(req) {
  const t = bearer(req);
  if (!pool || !t) return null;
  const rows = await dbq(
    `SELECT ${USER_COLS} FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > $2`, [hashTok(t), tsFmt(Date.now())]);
  return rows[0] || null;
}

/* ===== Заказы ===== */
const STATUS = { new: 'Создан', work: 'В работе', done: 'Выполнен', cancel: 'Отменён' };
const ICON = { new: '🆕', work: '🔧', done: '✅', cancel: '❌' };
const PRICES = new Map(CATALOG.items.map(x => [x.l, x]));
const ORDER_SELECT = `SELECT o.*, u.username, u.first_name, u.login FROM orders o JOIN users u ON u.id = o.user_id`;

function mapOrder(r) {
  let it = []; try { it = JSON.parse(r.items); } catch (e) { /* пусто */ }
  return {
    no: r.no, id: r.player_uid, an: r.player_name || '', pay: r.pay,
    uc: Number(r.uc), total: Number(r.total), promo: r.promo || '', disc: Number(r.discount) || 0, status: r.status, st: STATUS[r.status] || r.status,
    ts: tsParse(r.created_at), upd: tsParse(r.updated_at), it,
    tgId: r.tg_id || '', username: r.username || '', firstName: r.first_name || '', login: r.login || ''
  };
}
const publicOrder = o => ({ no: o.no, id: o.id, an: o.an, pay: o.pay, uc: o.uc, total: o.total, promo: o.promo, disc: o.disc, status: o.status, st: o.st, ts: o.ts, upd: o.upd, it: o.it });

async function getOrder(no) {
  const rows = await dbq(ORDER_SELECT + ' WHERE o.no = $1', [no]);
  return rows[0] ? mapOrder(rows[0]) : null;
}

/* Уровень аккаунта по сумме заказов (отменённые не считаются): пишется в users.level, видно в таблице базы */
function levelOf(sum) {
  let i = 0;
  CATALOG.levels.forEach((l, k) => { if (sum >= l.min) i = k; });
  return (i + 1) + ' · ' + CATALOG.levels[i].n;
}
async function refreshLevel(userId) {
  try {
    const r = await dbq("SELECT COALESCE(SUM(total), 0) AS s FROM orders WHERE user_id = $1 AND status <> 'cancel'", [userId]);
    await dbq('UPDATE users SET level = $1 WHERE id = $2', [levelOf(Number(r[0].s)), userId]);
  } catch (e) { console.error('level:', e.message); }
}
async function refreshAllLevels() {
  for (const u of await dbq('SELECT id FROM users')) await refreshLevel(u.id);
}

// Проверяем присланное сайтом и считаем всё по каталогу сервера: цены с сайта не берём на веру.
function checkOrder(b) {
  if (!b || typeof b !== 'object') return { error: 'bad order' };
  const uid = str(b.uid, 20);
  if (!/^\d{6,12}$/.test(uid)) return { error: 'bad order' };
  const pay = str(b.pay, 30);
  if (!CATALOG.pay.includes(pay)) return { error: 'bad order' };
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 40) return { error: 'bad order' };
  const merged = new Map();
  for (const x of b.items) {
    if (!x || typeof x !== 'object') return { error: 'bad order' };
    const cat = PRICES.get(str(x.l, 80));
    const q = Number(x.q);
    if (!cat || !Number.isInteger(q) || q < 1 || q > 99) return { error: 'bad order' };
    if (x.p !== undefined && Number(x.p) !== cat.p) return { error: 'prices' };   // сайт показывает старую цену
    merged.set(cat.l, (merged.get(cat.l) || 0) + q);
  }
  const items = []; let uc = 0, total = 0;
  for (const [l, q] of merged) {
    if (q > 99) return { error: 'bad order' };
    const cat = PRICES.get(l);
    items.push({ l, q, p: cat.p }); uc += cat.u * q; total += cat.p * q;
  }
  // Промокод: считаем скидку здесь, сайту верить нельзя
  let promo = '', discount = 0;
  const code = str(b.promo, 24).toUpperCase();
  if (code) {
    const p = Object.prototype.hasOwnProperty.call(CATALOG.promos || {}, code) ? CATALOG.promos[code] : null;
    const today = new Date().toISOString().slice(0, 10);
    if (!p || !(p.pct || p.off) || (p.end && p.end < today)) return { error: 'promo invalid' };
    discount = p.pct ? Math.round(total * Math.min(p.pct, 100) / 100) : Math.min(Number(p.off) || 0, total);
    promo = code;
  }
  return { order: { uid, an: str(b.an, 24), pay, items, uc, total: total - discount, promo, discount } };
}

const ORDER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newOrderNo() {
  const d = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: '2-digit', month: '2-digit', day: '2-digit' })
    .format(new Date()).replace(/\D/g, '');
  const b = crypto.randomBytes(6);
  let r = ''; for (let i = 0; i < 6; i++) r += ORDER_ALPHABET[b[i] % 32];
  return 'NLS-' + d + '-' + r;
}

async function createOrder(user, c) {
  for (let i = 0; i < 5; i++) {
    const no = newOrderNo(), now = Date.now();
    try {
      await dbq(`INSERT INTO orders (no, user_id, tg_id, player_uid, player_name, pay, uc, total, items, status, created_at, updated_at, promo, discount)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13)`,
        [no, user.id, user.tg_id || '', c.uid, c.an, c.pay, c.uc, c.total, JSON.stringify(c.items), 'new', tsFmt(now), c.promo || null, c.discount || 0]);
      await refreshLevel(user.id);
      return getOrder(no);
    } catch (e) { if (!isUnique(e)) throw e; }   // такой номер уже есть: пробуем другой
  }
  throw new Error('не удалось подобрать номер заказа');
}

function buyerLine(o) {
  if (!o.tgId) return '👤 Покупатель: ' + esc(o.login || '—') + ' (вход по паролю, без Telegram)';
  const name = o.username ? '@' + o.username : (o.firstName || 'Telegram ' + o.tgId);
  return '👤 Покупатель: <a href="tg://user?id=' + o.tgId + '">' + esc(name) + '</a>';
}

function adminText(o) {
  const lines = [
    '🛒 <b>Заказ</b> <code>' + o.no + '</code>',
    '🕒 ' + esc(fmtDate(o.ts)),
    'Статус: ' + ICON[o.status] + ' <b>' + esc(o.st) + '</b>',
    '',
    '🎮 UID игрока: <code>' + o.id + '</code>' + (o.an ? ' (' + esc(o.an) + ')' : ''),
    ...o.it.map(x => '• ' + esc(x.l) + ' × ' + x.q + ' — ' + money(x.p * x.q))
  ];
  if (o.uc) lines.push('Всего ' + o.uc.toLocaleString('ru-RU') + ' UC');
  lines.push('', '💳 Оплата: ' + esc(o.pay));
  if (o.promo) lines.push('🏷️ Промокод: <code>' + esc(o.promo) + '</code> (−' + money(o.disc) + ')');
  lines.push('💰 Сумма: <b>' + money(o.total) + '</b>', '', buyerLine(o));
  return lines.join('\n');
}

function adminKeyboard(o) {
  const b = (text, code) => ({ text, callback_data: 'o:' + code + ':' + o.no });
  if (o.status === 'new') return { inline_keyboard: [[b('🔧 В работу', 'w'), b('✅ Выполнен', 'd')], [b('❌ Отменить', 'c')]] };
  if (o.status === 'work') return { inline_keyboard: [[b('✅ Выполнен', 'd'), b('❌ Отменить', 'c')]] };
  return { inline_keyboard: [[b('↩️ Вернуть в работу', 'w')]] };
}

function customerText(o, lang) {
  const cu = tr(lang, 'cu');
  return (cu[o.status] || cu.cancel)('<code>' + o.no + '</code>');
}

async function notifyAdmins(o) {
  for (const id of ADMINS) {
    try {
      const r = await tg('sendMessage', { chat_id: id, text: adminText(o), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: adminKeyboard(o) });
      if (!r.ok) console.error('sendMessage ->', id, r.description);
    } catch (e) { console.error('sendMessage ->', id, e.message); }
  }
}

async function notifyCustomer(o) {
  if (!o.tgId) return;   // аккаунт без Telegram: статус виден на сайте
  try {
    await ensureLang(o.tgId);
    await tg('sendMessage', { chat_id: o.tgId, text: customerText(o, L(o.tgId)), parse_mode: 'HTML' });
  }
  catch (e) { console.error('customer:', e.message); }
}

// Кнопки под заказом у владельца: меняем статус, обновляем сообщение, пишем покупателю
async function adminAction(cq, data) {
  if (!ADMINS.includes(String(cq.from.id))) return { text: 'Недостаточно прав', show_alert: true };
  const m = /^o:([wdc]):(NLS-\d{6}-[A-Z2-9]{6})$/.exec(data);
  if (!m || !pool) return { text: 'Не получилось', show_alert: true };
  const status = { w: 'work', d: 'done', c: 'cancel' }[m[1]];
  const rows = await dbq('UPDATE orders SET status = $1, updated_at = $2 WHERE no = $3 AND status <> $1 RETURNING no, user_id', [status, tsFmt(Date.now()), m[2]]);
  const o = await getOrder(m[2]);
  if (!o) return { text: 'Заказ не найден', show_alert: true };
  if (cq.message && cq.message.chat) {
    await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: adminText(o), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: adminKeyboard(o) }).catch(() => {});
  }
  if (!rows.length) return { text: 'Статус уже: ' + o.st };
  await refreshLevel(rows[0].user_id);   // отмена и возврат заказа меняют сумму, а значит и уровень
  await notifyCustomer(o);
  return { text: 'Статус: ' + o.st };
}

async function adminOrdersText() {
  if (!pool) return 'База данных не подключена.';
  const rows = await dbq(ORDER_SELECT + ' ORDER BY o.created_at DESC LIMIT 10');
  if (!rows.length) return 'Заказов пока нет.';
  return '📋 <b>Последние заказы</b>\n\n' + rows.map(mapOrder).map(o =>
    ICON[o.status] + ' <code>' + o.no + '</code> · ' + money(o.total) + '\n   ' + esc(o.st) + ' · ' + fmtDate(o.ts, true) + ' · ' + esc(o.username ? '@' + o.username : o.firstName || o.tgId)).join('\n');
}

/* ===== Язык бота: ru / en. Выбор хранится в таблице bot_langs (и в памяти). Тексты ниже: I18N.ru и I18N.en с одинаковыми ключами. ===== */
const LANGS = ['ru', 'en'];
const langs = new Map();   // Telegram id -> 'ru' | 'en' | null (null: язык ещё не выбирали)
const L = tgId => langs.get(String(tgId)) || 'ru';
const hasLang = tgId => !!langs.get(String(tgId));
async function ensureLang(tgId) {
  const key = String(tgId);
  if (langs.has(key)) return;
  let v = null;
  if (pool) {
    try {
      const r = await dbq('SELECT lang FROM bot_langs WHERE tg_id = $1', [key]);
      v = r[0] && LANGS.includes(r[0].lang) ? r[0].lang : null;
    } catch (e) { console.error('lang:', e.message); return; }   // не запоминаем сбой: попробуем в следующий раз
  }
  if (langs.size > 50000) langs.clear();
  langs.set(key, v);
}
async function setLang(tgId, lang) {
  if (!LANGS.includes(lang)) return;
  langs.set(String(tgId), lang);
  if (!pool) return;
  try {
    await dbq('INSERT INTO bot_langs (tg_id, lang) VALUES ($1, $2) ON CONFLICT (tg_id) DO UPDATE SET lang = EXCLUDED.lang', [String(tgId), lang]);
  } catch (e) { console.error('setLang:', e.message); }
}

// Названия, которые хранятся в заказе по-русски, на английском показываем переведёнными (в базе остаётся оригинал)
const PAY_EN = { 'Карта РФ': 'Russian card', 'СБП': 'SBP', 'Крипто': 'Crypto', 'Кошелёк': 'Wallet' };
const STATUS_EN = { new: 'Created', work: 'In progress', done: 'Completed', cancel: 'Cancelled' };
const payName = (p, lang) => (lang === 'en' ? PAY_EN[p] || p : p);
const stName = (s, lang) => (lang === 'en' ? STATUS_EN[s] : STATUS[s]) || s;
const nm = (l, lang) => (lang === 'en'
  ? String(l).replace(/^(\d+) жетон\S* Bentley$/, (m, n) => n + ' Bentley token' + (n === '1' ? '' : 's'))
  : String(l));
const mny = (n, lang) => Number(n).toLocaleString(lang === 'en' ? 'en-US' : 'ru-RU') + ' ₽';

const I18N = {
  ru: {
    menu: 'Привет! Это бот магазина NLS 👋\n\nUC и пропуски для PUBG Mobile. Выбери, что нужно:',
    how: '📖 <b>Как заказать</b>\n\n' +
      '1. Открой магазин по кнопке «Открыть сайт магазина».\n' +
      '2. Выбери UC или пропуски, количество можно менять.\n' +
      '3. Войди через Telegram или создай аккаунт.\n' +
      '4. Введи игровой UID (пароль от игры не нужен) и выбери способ оплаты.\n' +
      '5. Нажми «Оформить заказ» и сохрани номер заказа.',
    faq: '❓ <b>Частые вопросы</b>\n\n' +
      '<b>Нужен ли пароль от игры?</b>\nНет, нужен только игровой UID.\n\n' +
      '<b>Где взять UID?</b>\nВ PUBG Mobile он указан в профиле игрока, рядом с ником.\n\n' +
      '<b>Как войти на сайт?</b>\nНажми «Войти через Telegram» на сайте, затем Start у этого бота.',
    btnSite: '🛒 Открыть сайт магазина', btnSiteShort: '🌐 Открыть сайт',
    btnShop: '🛍 Товары', btnCart: '🧺 Корзина', btnMy: '📦 Мои заказы', btnHow: '📖 Как заказать', btnFaq: '❓ Вопросы',
    btnChannel: '📢 Канал', btnSupport: '💬 Поддержка', btnLang: '🌐 Язык / Language',
    btnBackMenu: '← Назад в меню', btnMenu: '🏠 Меню', btnSections: '← К разделам', btnToCart: '← К корзине',
    btnReset: '🗑 Сбросить корзину', btnPayHere: '💳 Оплатить тут', btnPayWebShort: '🌐 На сайте', btnPayWeb: '🌐 Оплатить на сайте',
    btnOpenWithCart: '🌐 Открыть магазин с корзиной', btnCancel: '❌ Отмена', btnSkip: 'Пропустить',
    btnOtherUid: '✏️ Другой UID', btnCreate: '✅ Создать заказ', btnEdit: '✏️ Изменить данные',
    cartWord: 'Корзина',
    shopTitle: '🛍 <b>Товары</b>\n\nВыбери раздел:',
    sectionText: k => '<b>' + k + '</b>\n\nНажми на товар, чтобы добавить его в корзину. Каждое нажатие добавляет ещё одну штуку.',
    cartEmpty: '🧺 <b>Корзина</b>\n\nПока пусто. Открой «🛍 Товары» и нажимай на нужные позиции.',
    cartHead: '🧺 <b>Корзина</b>\n\n',
    total: 'Итого',
    cartHow: db => '\n\nКак оформить? На сайте корзина откроется сама, вход выполнится через этот Telegram.' + (db ? ' Или оформи заказ прямо здесь, в боте.' : ''),
    alCartEmpty: 'Корзина пуста', alCartCleared: 'Корзина очищена',
    alItemGone: 'Товар не найден. Открой раздел заново.',
    alMaxItems: n => 'В корзине уже ' + n + ' разных позиций. Оформи заказ или сбрось корзину.',
    alMaxQty: n => 'Максимум ' + n + ' шт. одной позиции.',
    added: (l, q, sum) => '✅ ' + l + ' × ' + q + '. В корзине: ' + sum,
    alNoPayHere: 'Оформление в боте сейчас недоступно. Используй сайт.',
    alDlgExpired: 'Оформление закончилось. Открой «🧺 Корзина» и начни заново.',
    alStale: 'Это действие уже неактуально.',
    handoffOk: 'Нажми кнопку ниже: магазин откроется с этой корзиной, а вход выполнится автоматически. Ссылка одноразовая и действует 15 минут.',
    handoffNo: 'Открой магазин и выбери эти товары.',
    dlgBadCart: '⚠️ В корзине есть позиция, которой уже нет в каталоге. Сбрось корзину и собери её заново.',
    dlgUid: (sum, recent) => '💳 <b>Оплата в боте</b>\n\nК оплате: <b>' + sum + '</b>\n\nНапиши игровой UID: только цифры, от 6 до 12 знаков. Пароль от игры не нужен.' + (recent ? '\nИли выбери один из прошлых:' : ''),
    dlgPay: uid => 'UID игрока: <code>' + uid + '</code>\n\nВыбери способ оплаты:',
    dlgPromo: pay => 'Способ оплаты: <b>' + pay + '</b>\n\nЕсть промокод? Напиши его сообщением или нажми «Пропустить».',
    dlgConfirm: (lines, uid, pay, promo, total) => '🧾 <b>Проверь заказ</b>\n\n' + lines + '\n\nUID игрока: <code>' + uid + '</code>\nОплата: ' + pay + promo + '\n\nИтого: <b>' + total + '</b>',
    promoLine: (code, d) => '\nПромокод ' + code + ': −' + d,
    uidBad: 'UID — только цифры, от 6 до 12 знаков. Напиши ещё раз.',
    promoBad: 'Такого промокода нет или он не действует. Напиши другой или нажми «Пропустить».',
    useButtons: 'Выбери вариант кнопкой выше или нажми «Отмена».',
    createFail: 'Не получилось оформить заказ: проверь корзину.',
    tooMany: 'Слишком много заказов за последний час. Попробуй позже.',
    created: (no, items, uid, pay, promo, total) => '✅ <b>Заказ создан</b>\n\n№ <code>' + no + '</code>\n' + items + '\n\nUID игрока: <code>' + uid + '</code>\nОплата: ' + pay + promo + '\nИтого: <b>' + total + '</b>\n\nСтатус будет приходить сюда. Заказ виден в «📦 Мои заказы» и на сайте в профиле.',
    createdToast: 'Заказ создан',
    ordersNoDb: '📦 <b>Мои заказы</b>\n\nПросмотр заказов пока недоступен.',
    ordersNone: '📦 <b>Мои заказы</b>\n\nЗаказов пока нет. Оформи первый на сайте.',
    ordersHead: n => '📦 <b>Мои заказы</b> (последние ' + n + ')\n\n',
    cu: {
      new: n => '✅ Заказ ' + n + ' принят. Статус можно смотреть здесь: /menu → «Мои заказы».',
      work: n => '🔧 Заказ ' + n + ' взят в работу.',
      done: n => '✅ Заказ ' + n + ' выполнен. Спасибо за покупку!',
      cancel: n => '❌ Заказ ' + n + ' отменён. Если это ошибка, напиши в поддержку.'
    },
    loginStale: 'Ссылка устарела. Вернись на сайт и нажми «Войти через Telegram» ещё раз.',
    loginOk: 'Готово! Вернись на сайт: вход выполнен.',
    linkStale: 'Ссылка устарела. Вернись на сайт и нажми «Привязать Telegram» ещё раз.',
    linkNoDb: 'Сервер сейчас не может сохранить привязку. Попробуй позже.',
    linkAlready: 'К этому аккаунту уже привязан Telegram.',
    linkOk: 'Готово! Telegram привязан к аккаунту на сайте. Статусы заказов будут приходить сюда: /menu → «Мои заказы».',
    linkTaken: 'Этот Telegram уже привязан к другому аккаунту на сайте.',
    myId: 'Твой Telegram ID: ',
    unknown: 'Не понял команду. Вот меню:',
    langPrompt: '🌐 Выбери язык / Choose your language',
    langSet: 'Язык: русский 🇷🇺',
    cmdMenu: 'Главное меню'
  },
  en: {
    menu: 'Hi! This is the NLS shop bot 👋\n\nUC and passes for PUBG Mobile. Choose what you need:',
    how: '📖 <b>How to order</b>\n\n' +
      '1. Open the shop with the “Open shop website” button.\n' +
      '2. Pick UC or passes; you can change the quantity.\n' +
      '3. Sign in with Telegram or create an account.\n' +
      '4. Enter your in-game UID (no game password needed) and choose a payment method.\n' +
      '5. Tap “Place order” and save your order number.\n\n' +
      'Note: the website is in Russian. You can also order right here in the bot: add items in “🛍 Products” and tap “💳 Pay here”.',
    faq: '❓ <b>FAQ</b>\n\n' +
      '<b>Do you need my game password?</b>\nNo, only your in-game UID.\n\n' +
      '<b>Where can I find my UID?</b>\nIn PUBG Mobile it is shown in your player profile, next to your nickname.\n\n' +
      '<b>How do I sign in to the website?</b>\nTap “Sign in with Telegram” on the site, then press Start in this bot.',
    btnSite: '🛒 Open shop website', btnSiteShort: '🌐 Open website',
    btnShop: '🛍 Products', btnCart: '🧺 Cart', btnMy: '📦 My orders', btnHow: '📖 How to order', btnFaq: '❓ FAQ',
    btnChannel: '📢 Channel', btnSupport: '💬 Support', btnLang: '🌐 Язык / Language',
    btnBackMenu: '← Back to menu', btnMenu: '🏠 Menu', btnSections: '← Sections', btnToCart: '← Back to cart',
    btnReset: '🗑 Clear cart', btnPayHere: '💳 Pay here', btnPayWebShort: '🌐 On website', btnPayWeb: '🌐 Pay on website',
    btnOpenWithCart: '🌐 Open shop with cart', btnCancel: '❌ Cancel', btnSkip: 'Skip',
    btnOtherUid: '✏️ Different UID', btnCreate: '✅ Place order', btnEdit: '✏️ Edit details',
    cartWord: 'Cart',
    shopTitle: '🛍 <b>Products</b>\n\nChoose a section:',
    sectionText: k => '<b>' + k + '</b>\n\nTap a product to add it to your cart. Each tap adds one more.',
    cartEmpty: '🧺 <b>Cart</b>\n\nIt is empty for now. Open “🛍 Products” and tap the items you need.',
    cartHead: '🧺 <b>Cart</b>\n\n',
    total: 'Total',
    cartHow: db => '\n\nHow to check out? On the website your cart opens automatically and you are signed in with this Telegram.' + (db ? ' Or place the order right here in the bot.' : ''),
    alCartEmpty: 'Cart is empty', alCartCleared: 'Cart cleared',
    alItemGone: 'Item not found. Open the section again.',
    alMaxItems: n => 'Your cart already has ' + n + ' different items. Place the order or clear the cart.',
    alMaxQty: n => 'Maximum ' + n + ' per item.',
    added: (l, q, sum) => '✅ ' + l + ' × ' + q + '. In cart: ' + sum,
    alNoPayHere: 'Ordering in the bot is unavailable right now. Please use the website.',
    alDlgExpired: 'This checkout has expired. Open “🧺 Cart” and start again.',
    alStale: 'This action is no longer valid.',
    handoffOk: 'Tap the button below: the shop opens with this cart and you are signed in automatically. The link works once and is valid for 15 minutes.',
    handoffNo: 'Open the shop and pick these items.',
    dlgBadCart: '⚠️ Your cart contains an item that is no longer in the catalog. Clear the cart and build it again.',
    dlgUid: (sum, recent) => '💳 <b>Pay in the bot</b>\n\nAmount due: <b>' + sum + '</b>\n\nSend your in-game UID: digits only, 6 to 12 characters. No game password needed.' + (recent ? '\nOr pick a previous one:' : ''),
    dlgPay: uid => 'Player UID: <code>' + uid + '</code>\n\nChoose a payment method:',
    dlgPromo: pay => 'Payment method: <b>' + pay + '</b>\n\nHave a promo code? Send it as a message or tap “Skip”.',
    dlgConfirm: (lines, uid, pay, promo, total) => '🧾 <b>Check your order</b>\n\n' + lines + '\n\nPlayer UID: <code>' + uid + '</code>\nPayment: ' + pay + promo + '\n\nTotal: <b>' + total + '</b>',
    promoLine: (code, d) => '\nPromo code ' + code + ': −' + d,
    uidBad: 'UID must be digits only, 6 to 12 characters. Please send it again.',
    promoBad: 'This promo code does not exist or is not valid. Send another one or tap “Skip”.',
    useButtons: 'Please choose an option with the buttons above or tap “Cancel”.',
    createFail: 'Could not place the order: please check your cart.',
    tooMany: 'Too many orders in the last hour. Please try again later.',
    created: (no, items, uid, pay, promo, total) => '✅ <b>Order placed</b>\n\nNo. <code>' + no + '</code>\n' + items + '\n\nPlayer UID: <code>' + uid + '</code>\nPayment: ' + pay + promo + '\nTotal: <b>' + total + '</b>\n\nStatus updates will arrive here. The order is also visible in “📦 My orders” and in your profile on the website.',
    createdToast: 'Order placed',
    ordersNoDb: '📦 <b>My orders</b>\n\nViewing orders is not available yet.',
    ordersNone: '📦 <b>My orders</b>\n\nNo orders yet. Place your first one on the website.',
    ordersHead: n => '📦 <b>My orders</b> (last ' + n + ')\n\n',
    cu: {
      new: n => '✅ Order ' + n + ' received. You can track its status here: /menu → “My orders”.',
      work: n => '🔧 Order ' + n + ' is in progress.',
      done: n => '✅ Order ' + n + ' is completed. Thank you for your purchase!',
      cancel: n => '❌ Order ' + n + ' was cancelled. If this is a mistake, contact support.'
    },
    loginStale: 'This link has expired. Go back to the website and tap “Sign in with Telegram” again.',
    loginOk: 'Done! Go back to the website: you are signed in.',
    linkStale: 'This link has expired. Go back to the website and tap “Link Telegram” again.',
    linkNoDb: 'The server cannot save the link right now. Please try again later.',
    linkAlready: 'A Telegram account is already linked to this account.',
    linkOk: 'Done! Telegram is linked to your website account. Order statuses will arrive here: /menu → “My orders”.',
    linkTaken: 'This Telegram is already linked to another account on the website.',
    myId: 'Your Telegram ID: ',
    unknown: 'I did not get that. Here is the menu:',
    langPrompt: '🌐 Выбери язык / Choose your language',
    langSet: 'Language: English 🇬🇧',
    cmdMenu: 'Main menu'
  }
};
function tr(lang, key, ...a) {
  const d = I18N[lang] && I18N[lang][key] !== undefined ? I18N[lang] : I18N.ru;
  const v = d[key];
  return typeof v === 'function' ? v(...a) : v;
}
const T = (tgId, key, ...a) => tr(L(tgId), key, ...a);

/* ===== Меню бота: тексты — в I18N выше, ссылки и разделы — здесь ===== */
const httpsUrl = v => (/^https:\/\/\S+$/.test(String(v || '')) ? String(v) : '');
const SHOP_URL = httpsUrl(process.env.SHOP_URL) || 'https://nlsshop.vercel.app';
const CHANNEL_URL = httpsUrl(process.env.CHANNEL_URL) || 'https://t.me/PUBGM_NAMELESS';
const SUPPORT_URL = httpsUrl(process.env.SUPPORT_URL);

/* Разделы товаров в боте: k — значение c из catalog.js, i — значок кнопки */
const SECTIONS = [
  { k: 'UC', i: '💰' }, { k: 'Royal Pass', i: '👑' }, { k: 'Bonus Pass', i: '🎁' },
  { k: 'Prize Pass', i: '🏅' }, { k: 'Prime', i: '⭐' }, { k: 'Bentley', i: '🚗' }
];
/* Выбор способа оплаты: две кнопки рядом (подписи короткие, чтобы Telegram их не обрезал). Показываем везде, где в корзине уже что-то есть. */
function payRow(tgId) {
  if (!pool) return [{ text: T(tgId, 'btnPayWeb'), callback_data: 'pw' }];
  return [{ text: T(tgId, 'btnPayHere'), callback_data: 'pt' }, { text: T(tgId, 'btnPayWebShort'), callback_data: 'pw' }];
}
function shopKeyboard(tgId) {
  const rows = [];
  for (let i = 0; i < SECTIONS.length; i += 2)
    rows.push(SECTIONS.slice(i, i + 2).map((s, j) => ({ text: s.i + ' ' + s.k, callback_data: 'sec:' + (i + j) })));
  const info = cartInfo(tgId);
  rows.push([{ text: cartButtonText(info, L(tgId)), callback_data: 'cart' }]);
  if (info.n) rows.push(payRow(tgId));
  else rows.push([{ text: T(tgId, 'btnSite'), url: SHOP_URL }]);
  rows.push([{ text: T(tgId, 'btnBackMenu'), callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
const sectionText = (sec, tgId) => sec.i + ' ' + T(tgId, 'sectionText', esc(sec.k));

/* ===== Корзина в боте: хранится в памяти сервера сутки (после перезапуска сервера очищается).
   Заказ оформляется на сайте или прямо в боте. ===== */
const CART_TTL = 24 * 3600e3, CART_MAX_ITEMS = 40, CART_MAX_QTY = 99;
const carts = new Map();   // Telegram id -> { items: Map(название -> количество), exp }
function getCart(tgId, create) {
  const key = String(tgId), now = Date.now();
  let c = carts.get(key);
  if (c && c.exp < now) { carts.delete(key); c = null; }
  if (!c && create) { c = { items: new Map(), exp: 0 }; carts.set(key, c); }
  if (c) c.exp = now + CART_TTL;
  return c || null;
}
function cartInfo(tgId) {
  const c = getCart(tgId, false);
  let n = 0, sum = 0, uc = 0; const lines = [];
  if (c) for (const [l, q] of c.items) {
    const it = PRICES.get(l);
    if (!it) continue;
    n += q; sum += it.p * q; uc += it.u * q; lines.push({ it, q });
  }
  return { n, sum, uc, lines };
}
function cartText(tgId) {
  const lg = L(tgId), { n, sum, uc, lines } = cartInfo(tgId);
  if (!n) return T(tgId, 'cartEmpty');
  return T(tgId, 'cartHead') +
    lines.map(x => '• ' + esc(nm(x.it.l, lg)) + ' × ' + x.q + ' — <b>' + mny(x.it.p * x.q, lg) + '</b>').join('\n') +
    '\n\n' + T(tgId, 'total') + ': <b>' + mny(sum, lg) + '</b>' + (uc ? ' · ' + uc.toLocaleString(lg === 'en' ? 'en-US' : 'ru-RU') + ' UC' : '') +
    T(tgId, 'cartHow', !!pool);
}
function cartKeyboard(tgId) {
  if (!cartInfo(tgId).n) return { inline_keyboard: [[{ text: T(tgId, 'btnShop'), callback_data: 'shop' }, { text: T(tgId, 'btnMenu'), callback_data: 'menu' }]] };
  const rows = [payRow(tgId)];
  rows.push([{ text: T(tgId, 'btnReset'), callback_data: 'rst' }], [{ text: T(tgId, 'btnSections'), callback_data: 'shop' }, { text: T(tgId, 'btnMenu'), callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}
const cartButtonText = (info, lang) => '🧺 ' + tr(lang, 'cartWord') + (info.n ? ' (' + info.n + ' · ' + mny(info.sum, lang) + ')' : '');

function sectionKeyboard(secIdx, tgId) {
  const sec = SECTIONS[secIdx], c = getCart(tgId, false), lg = L(tgId);
  const items = CATALOG.items.map((x, i) => ({ x, i })).filter(o => o.x.c === sec.k).sort((a, b) => a.x.p - b.x.p);
  const rows = [];
  // Telegram обрезает длинный текст кнопки многоточием, а в ряду из двух кнопок помещается ~17 знаков (с префиксом «99× »).
  // Короткие подписи ставим по две в ряд, остальные по одной на всю ширину; «300 + 25 UC» пишем как «300+25 UC».
  const btns = items.map(o => {
    const q = c && c.items.get(o.x.l), base = nm(o.x.l, lg).replace(/ \+ /g, '+') + ' · ' + mny(o.x.p, lg);
    return { text: (q ? q + '× ' : '') + base, callback_data: 'a:' + o.i, n: base.length };
  });
  const SHORT = 13;   // длина без префикса «99× » (4 знака): пару решаем по ней, чтобы раскладка не прыгала при добавлении
  for (let i = 0; i < btns.length;) {
    if (btns[i].n <= SHORT && i + 1 < btns.length && btns[i + 1].n <= SHORT) { rows.push([btns[i], btns[i + 1]].map(b => ({ text: b.text, callback_data: b.callback_data }))); i += 2; }
    else { rows.push([{ text: btns[i].text, callback_data: btns[i].callback_data }]); i++; }
  }
  const info = cartInfo(tgId);
  rows.push([{ text: cartButtonText(info, lg), callback_data: 'cart' }]);
  if (info.n) rows.push(payRow(tgId), [{ text: T(tgId, 'btnReset'), callback_data: 'rs:' + secIdx }]);
  else rows.push([{ text: T(tgId, 'btnSiteShort'), url: SHOP_URL }]);
  rows.push([{ text: T(tgId, 'btnSections'), callback_data: 'shop' }, { text: T(tgId, 'btnMenu'), callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}

/* ===== Перенос корзины на сайт: одноразовая ссылка, по ней сайт входит под этим же Telegram и кладёт товары в корзину ===== */
const HANDOFF_TTL = 15 * 60e3;
const handoffs = new Map();      // токен -> { exp, from, items }
const handoffHits = new Map();   // ip -> { n, reset }
function makeHandoff(from, lines) {
  for (const [t, h] of handoffs) if (h.from.id === from.id || h.exp < Date.now()) handoffs.delete(t);
  if (handoffs.size >= 5000) return '';
  const token = crypto.randomBytes(24).toString('base64url');
  handoffs.set(token, {
    exp: Date.now() + HANDOFF_TTL,
    from: { id: from.id, username: from.username || '', first_name: from.first_name || '' },
    items: lines.map(x => ({ l: x.it.l, q: x.q }))
  });
  return token;
}

/* ===== Оформление заказа прямо в боте: UID -> способ оплаты -> промокод -> подтверждение. Заказ тот же, что с сайта. ===== */
const DIALOG_TTL = 30 * 60e3;
const dialogs = new Map();   // Telegram id -> { step, uid, pay, promo, recent, mid, exp }
function getDialog(tgId) {
  const key = String(tgId), d = dialogs.get(key);
  if (d && d.exp < Date.now()) { dialogs.delete(key); return null; }
  if (d) d.exp = Date.now() + DIALOG_TTL;
  return d || null;
}
function startDialog(tgId) {
  const d = { step: 'uid', uid: '', pay: '', promo: '', recent: [], mid: 0, busy: false, exp: Date.now() + DIALOG_TTL };
  dialogs.set(String(tgId), d);
  return d;
}
function cartItems(tgId) {
  const c = getCart(tgId, false);
  return c ? [...c.items].map(([l, q]) => ({ l, q })) : [];
}
// те же правила, что у заказа с сайта: цены и скидку считает сервер
function dlgCheck(tgId, d, promo) {
  return checkOrder({ uid: d.uid || '000000', pay: d.pay || CATALOG.pay[0], items: cartItems(tgId), promo: promo === undefined ? (d.promo || undefined) : promo });
}
async function recentUids(tgId) {
  const rows = await dbq('SELECT player_uid FROM orders WHERE tg_id = $1 ORDER BY created_at DESC LIMIT 30', [String(tgId)]);
  const out = [];
  for (const r of rows) if (!out.includes(r.player_uid)) out.push(r.player_uid);
  return out.slice(0, 3);
}
const dlgCancelRow = tgId => [{ text: T(tgId, 'btnCancel'), callback_data: 'dx' }];
function dlgView(tgId, d) {
  const lg = L(tgId);
  let chk = dlgCheck(tgId, d);
  if (chk.error === 'promo invalid') { d.promo = ''; chk = dlgCheck(tgId, d); }   // промокод успел закончиться
  if (chk.error)
    return { text: T(tgId, 'dlgBadCart'), kb: { inline_keyboard: [dlgCancelRow(tgId)] } };
  const sum = cartInfo(tgId).sum;
  if (d.step === 'uid') {
    const rows = d.recent.map((u, i) => [{ text: 'UID ' + u, callback_data: 'u:' + i }]);
    rows.push(dlgCancelRow(tgId));
    return { text: T(tgId, 'dlgUid', mny(sum, lg), d.recent.length > 0), kb: { inline_keyboard: rows } };
  }
  if (d.step === 'pay') {
    const rows = [];
    for (let i = 0; i < CATALOG.pay.length; i += 2)
      rows.push(CATALOG.pay.slice(i, i + 2).map((x, j) => ({ text: payName(x, lg), callback_data: 'pm:' + (i + j) })));
    rows.push([{ text: T(tgId, 'btnOtherUid'), callback_data: 'db' }], dlgCancelRow(tgId));
    return { text: T(tgId, 'dlgPay', esc(d.uid)), kb: { inline_keyboard: rows } };
  }
  if (d.step === 'promo')
    return { text: T(tgId, 'dlgPromo', esc(payName(d.pay, lg))), kb: { inline_keyboard: [[{ text: T(tgId, 'btnSkip'), callback_data: 'pr0' }], dlgCancelRow(tgId)] } };
  const o = chk.order;
  return {
    text: T(tgId, 'dlgConfirm', o.items.map(x => '• ' + esc(nm(x.l, lg)) + ' × ' + x.q + ' — ' + mny(x.p * x.q, lg)).join('\n'),
      esc(d.uid), esc(payName(o.pay, lg)), o.promo ? T(tgId, 'promoLine', esc(o.promo), mny(o.discount, lg)) : '', mny(o.total, lg)),
    kb: { inline_keyboard: [[{ text: T(tgId, 'btnCreate'), callback_data: 'ok' }], [{ text: T(tgId, 'btnEdit'), callback_data: 'db' }, dlgCancelRow(tgId)[0]]] }
  };
}
// editId: заменить то сообщение, по которому нажали кнопку; иначе новое сообщение (у прошлого шага кнопки убираем)
async function dlgShow(chatId, tgId, editId) {
  const d = getDialog(tgId);
  if (!d) return;
  const v = dlgView(tgId, d);
  const msg = { chat_id: chatId, text: v.text, parse_mode: 'HTML', reply_markup: v.kb };
  if (editId) { await tg('editMessageText', { ...msg, message_id: editId }).catch(() => {}); d.mid = editId; return; }
  if (d.mid) await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: d.mid, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  const r = await tg('sendMessage', msg).catch(() => null);
  d.mid = r && r.ok ? r.result.message_id : 0;
}
async function dlgText(m, d, text) {
  const chat = m.chat.id, uid = m.from.id;
  if (d.step === 'uid') {
    const v = text.replace(/\s/g, '');
    if (!/^\d{6,12}$/.test(v)) return tg('sendMessage', { chat_id: chat, text: T(uid, 'uidBad') });
    d.uid = v; d.step = 'pay';
    return dlgShow(chat, uid);
  }
  if (d.step === 'promo') {
    const code = text.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,24}$/.test(code) || dlgCheck(uid, d, code).error)
      return tg('sendMessage', { chat_id: chat, text: T(uid, 'promoBad') });
    d.promo = code; d.step = 'confirm';
    return dlgShow(chat, uid);
  }
  return tg('sendMessage', { chat_id: chat, text: T(uid, 'useButtons') });
}
async function dlgCreate(msg, from, d) {
  const lg = L(from.id);
  const chk = dlgCheck(from.id, d);
  if (chk.error) { await dlgShow(msg.chat.id, from.id, msg.message_id); return { text: T(from.id, 'createFail'), show_alert: true }; }
  if (d.busy) return {};
  d.busy = true;
  try {
    const user = await upsertUser({ id: from.id, username: from.username || '', first_name: from.first_name || '' });
    const recent = await dbq('SELECT COUNT(*) AS n FROM orders WHERE user_id = $1 AND created_at > $2', [user.id, tsFmt(Date.now() - 3600e3)]);
    if (Number(recent[0].n) >= 10) return { text: T(from.id, 'tooMany'), show_alert: true };
    const o = await createOrder(user, chk.order);
    carts.delete(String(from.id)); dialogs.delete(String(from.id));
    console.log('Заказ ' + o.no + ' создан в боте, покупатель ' + from.id);
    await tg('editMessageText', {
      chat_id: msg.chat.id, message_id: msg.message_id, parse_mode: 'HTML',
      text: T(from.id, 'created', o.no, o.it.map(x => '• ' + esc(nm(x.l, lg)) + ' × ' + x.q).join('\n'), esc(o.id), esc(payName(o.pay, lg)),
        o.promo ? T(from.id, 'promoLine', esc(o.promo), mny(o.disc, lg)) : '', mny(o.total, lg)),
      reply_markup: { inline_keyboard: [[{ text: T(from.id, 'btnMy'), callback_data: 'my' }], [{ text: T(from.id, 'btnMenu'), callback_data: 'menu' }]] }
    }).catch(() => {});
    if (!ADMINS.length) console.error('ADMIN_IDS не задан: владелец не получит уведомление о заказе ' + o.no);
    await notifyAdmins(o);
    return { text: T(from.id, 'createdToast') };
  } finally { d.busy = false; }
}

function menuKeyboard(tgId) {
  const rows = [[{ text: T(tgId, 'btnSite'), url: SHOP_URL }], [{ text: T(tgId, 'btnShop'), callback_data: 'shop' }, { text: T(tgId, 'btnCart'), callback_data: 'cart' }]];
  if (pool) rows.push([{ text: T(tgId, 'btnMy'), callback_data: 'my' }]);
  rows.push([{ text: T(tgId, 'btnHow'), callback_data: 'how' }, { text: T(tgId, 'btnFaq'), callback_data: 'faq' }]);
  const last = [{ text: T(tgId, 'btnChannel'), url: CHANNEL_URL }];
  if (SUPPORT_URL) last.push({ text: T(tgId, 'btnSupport'), url: SUPPORT_URL });
  rows.push(last, [{ text: T(tgId, 'btnLang'), callback_data: 'lang' }]);
  return { inline_keyboard: rows };
}
const backKeyboard = tgId => ({ inline_keyboard: [[{ text: T(tgId, 'btnBackMenu'), callback_data: 'menu' }]] });
// выбор языка: подписи кнопок одинаковы на обоих языках; withBack — кнопка «назад» (если выбор открыли из меню)
function langKeyboard(tgId, withBack) {
  const rows = [[{ text: '🇷🇺 Русский', callback_data: 'lg:ru' }, { text: '🇬🇧 English', callback_data: 'lg:en' }]];
  if (withBack) rows.push([{ text: T(tgId, 'btnBackMenu'), callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}

function showMenu(chatId, tgId) {
  return tg('sendMessage', { chat_id: chatId, text: T(tgId, 'menu'), reply_markup: menuKeyboard(tgId) });
}
function showLangPicker(chatId) {
  return tg('sendMessage', { chat_id: chatId, text: I18N.ru.langPrompt, reply_markup: langKeyboard(0, false) });
}

async function myOrdersText(tgId) {
  const lg = L(tgId);
  if (!pool) return T(tgId, 'ordersNoDb');
  const rows = await dbq(ORDER_SELECT + ' WHERE o.tg_id = $1 ORDER BY o.created_at DESC LIMIT 10', [String(tgId)]);
  if (!rows.length) return T(tgId, 'ordersNone');
  const lines = rows.map(mapOrder).map(o => '• <code>' + o.no + '</code>\n   ' + fmtDate(o.ts, true, lg) + ' · ' + mny(o.total, lg) + ' · ' + ICON[o.status] + ' ' + esc(stName(o.status, lg)));
  return T(tgId, 'ordersHead', rows.length) + lines.join('\n');
}

// Кнопки меню: меняем текст того же сообщения
async function menuAction(cq, key) {
  const msg = cq.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const base = { chat_id: msg.chat.id, message_id: msg.message_id };
  const uid = cq.from.id;
  const lg = L(uid);
  if (key === 'menu') {
    await tg('editMessageText', { ...base, text: T(uid, 'menu'), reply_markup: menuKeyboard(uid) });
  } else if (key === 'lang') {
    await tg('editMessageText', { ...base, text: I18N.ru.langPrompt, reply_markup: langKeyboard(uid, true) });
  } else if (/^lg:(?:ru|en)$/.test(key)) {
    await setLang(uid, key.slice(3));
    await tg('editMessageText', { ...base, text: T(uid, 'menu'), reply_markup: menuKeyboard(uid) });
    return { text: T(uid, 'langSet') };
  } else if (key === 'how' || key === 'faq') {
    await tg('editMessageText', { ...base, text: T(uid, key), parse_mode: 'HTML', reply_markup: backKeyboard(uid) });
  } else if (key === 'shop') {
    await tg('editMessageText', { ...base, text: T(uid, 'shopTitle'), parse_mode: 'HTML', reply_markup: shopKeyboard(uid) });
  } else if (/^sec:\d+$/.test(key) && SECTIONS[+key.slice(4)]) {
    const si = +key.slice(4);
    await tg('editMessageText', { ...base, text: sectionText(SECTIONS[si], uid), parse_mode: 'HTML', reply_markup: sectionKeyboard(si, uid) });
  } else if (/^a:\d+$/.test(key)) {   // товар -> в корзину
    const item = CATALOG.items[+key.slice(2)];
    if (!item) return { text: T(uid, 'alItemGone'), show_alert: true };
    const c = getCart(uid, true);
    const have = c.items.get(item.l) || 0;
    if (!have && c.items.size >= CART_MAX_ITEMS) return { text: T(uid, 'alMaxItems', CART_MAX_ITEMS), show_alert: true };
    if (have >= CART_MAX_QTY) return { text: T(uid, 'alMaxQty', CART_MAX_QTY), show_alert: true };
    c.items.set(item.l, have + 1);
    const si = SECTIONS.findIndex(x => x.k === item.c);
    if (si >= 0) await tg('editMessageReplyMarkup', { ...base, reply_markup: sectionKeyboard(si, uid) }).catch(() => {});
    return { text: T(uid, 'added', nm(item.l, lg), have + 1, mny(cartInfo(uid).sum, lg)) };
  } else if (key === 'cart') {
    await tg('editMessageText', { ...base, text: cartText(uid), parse_mode: 'HTML', reply_markup: cartKeyboard(uid) });
  } else if (key === 'pw') {   // оплатить на сайте: корзина едет на сайт под этим же Telegram
    const info = cartInfo(uid);
    if (!info.n) return { text: T(uid, 'alCartEmpty'), show_alert: true };
    const token = pool ? makeHandoff(cq.from, info.lines) : '';
    const link = token ? SHOP_URL + '#bot=' + token : SHOP_URL;
    await tg('editMessageText', { ...base, parse_mode: 'HTML',
      text: cartText(uid) + '\n\n' + T(uid, token ? 'handoffOk' : 'handoffNo'),
      reply_markup: { inline_keyboard: [[{ text: T(uid, 'btnOpenWithCart'), url: link }], [{ text: T(uid, 'btnToCart'), callback_data: 'cart' }, { text: T(uid, 'btnMenu'), callback_data: 'menu' }]] } });
  } else if (key === 'pt') {   // оплатить тут: бот спрашивает данные и создаёт заказ
    if (!pool) return { text: T(uid, 'alNoPayHere'), show_alert: true };
    if (!cartInfo(uid).n) return { text: T(uid, 'alCartEmpty'), show_alert: true };
    const d = startDialog(uid);
    d.recent = await recentUids(uid).catch(() => []);
    await dlgShow(msg.chat.id, uid, msg.message_id);
  } else if (/^(?:u:\d|pm:\d+|pr0|db|ok|dx)$/.test(key)) {
    const d = getDialog(uid);
    if (!d) return { text: T(uid, 'alDlgExpired'), show_alert: true };
    if (key === 'dx') {
      dialogs.delete(String(uid));
      await tg('editMessageText', { ...base, text: cartText(uid), parse_mode: 'HTML', reply_markup: cartKeyboard(uid) });
    } else if (key === 'db') {
      d.step = 'uid'; d.promo = '';
      await dlgShow(msg.chat.id, uid, msg.message_id);
    } else if (key.startsWith('u:') && d.step === 'uid' && d.recent[+key.slice(2)]) {
      d.uid = d.recent[+key.slice(2)]; d.step = 'pay';
      await dlgShow(msg.chat.id, uid, msg.message_id);
    } else if (key.startsWith('pm:') && d.step === 'pay' && CATALOG.pay[+key.slice(3)]) {
      d.pay = CATALOG.pay[+key.slice(3)]; d.step = 'promo';
      await dlgShow(msg.chat.id, uid, msg.message_id);
    } else if (key === 'pr0' && d.step === 'promo') {
      d.promo = ''; d.step = 'confirm';
      await dlgShow(msg.chat.id, uid, msg.message_id);
    } else if (key === 'ok' && d.step === 'confirm') {
      return dlgCreate(msg, cq.from, d);
    } else return { text: T(uid, 'alStale') };
  } else if (key === 'rst') {   // сброс из окна корзины
    carts.delete(String(uid));
    await tg('editMessageText', { ...base, text: cartText(uid), parse_mode: 'HTML', reply_markup: cartKeyboard(uid) });
    return { text: T(uid, 'alCartCleared') };
  } else if (/^rs:\d+$/.test(key) && SECTIONS[+key.slice(3)]) {   // сброс из окна раздела
    carts.delete(String(uid));
    await tg('editMessageReplyMarkup', { ...base, reply_markup: sectionKeyboard(+key.slice(3), uid) }).catch(() => {});
    return { text: T(uid, 'alCartCleared') };
  } else if (key === 'my') {
    await tg('editMessageText', { ...base, text: await myOrdersText(cq.from.id), parse_mode: 'HTML', reply_markup: backKeyboard(uid) });
  }
}

async function handleCallback(cq) {
  let answer = {};
  try {
    const data = String(cq.data || '');
    await ensureLang(cq.from.id);
    if (data.startsWith('o:')) answer = await adminAction(cq, data);
    else answer = (await menuAction(cq, data)) || {};
  } catch (e) {
    console.error('callback:', e.message);
  } finally {
    await tg('answerCallbackQuery', { callback_query_id: cq.id, ...answer }).catch(() => {}); // убирает «часики» на кнопке
  }
}

// Вход на сайт: ссылка вида t.me/<бот>?start=login_<токен> (параметр в ссылке Telegram делает только через /start).
async function handleLogin(m, token) {
  const p = pending.get(token);
  if (!p || p.exp < Date.now() || p.user) {
    await tg('sendMessage', { chat_id: m.chat.id, text: T(m.from.id, 'loginStale') });
    return;
  }
  p.user = { id: m.from.id, username: m.from.username || '', first_name: m.from.first_name || '' };
  await tg('sendMessage', { chat_id: m.chat.id, text: T(m.from.id, 'loginOk') });
}

// Привязка Telegram к аккаунту по паролю: t.me/<бот>?start=link_<токен>
async function handleLink(m, token) {
  const p = pending.get(token);
  const say = key => tg('sendMessage', { chat_id: m.chat.id, text: T(m.from.id, key) });
  if (!p || !p.link || p.exp < Date.now() || p.status) return say('linkStale');
  if (!pool) return say('linkNoDb');
  const tgId = String(m.from.id), uname = str(m.from.username, 32);
  try {
    const r = await dbq('UPDATE users SET tg_id = $1, username = $2, first_name = $3 WHERE id = $4 AND tg_id IS NULL RETURNING id',
      [tgId, uname, str(m.from.first_name, 64), p.link]);
    if (!r.length) { p.status = 'taken'; return say('linkAlready'); }
    await dbq('UPDATE orders SET tg_id = $1 WHERE user_id = $2', [tgId, p.link]);   // старые заказы тоже попадут в «Мои заказы» бота
    p.status = 'ok'; p.tg = { id: tgId, username: uname };
    return say('linkOk');
  } catch (e) {
    if (!isUnique(e)) throw e;
    p.status = 'taken';
    return say('linkTaken');
  }
}

async function handleUpdate(u) {
  if (u.callback_query) return handleCallback(u.callback_query);
  const m = u.message;
  if (!m || !m.text || !m.from || !m.chat || m.chat.type !== 'private') return;
  const text = m.text.trim();
  await ensureLang(m.from.id);

  // 1. Вход на сайт: /start login_<токен>
  const login = text.match(/^\/start(?:@\w+)?\s+login_([A-Za-z0-9_-]{16,64})$/);
  if (login) return handleLogin(m, login[1]);

  const link = text.match(/^\/start(?:@\w+)?\s+link_([A-Za-z0-9_-]{16,64})$/);
  if (link) return handleLink(m, link[1]);

  // 2. Обычный /start (без параметра) и /menu: главное меню бота. Если язык ещё не выбран, /start сначала предлагает выбрать.
  if (/^\/(?:start|menu)(?:@\w+)?(?:\s|$)/.test(text)) {
    dialogs.delete(String(m.from.id));
    if (/^\/start/.test(text) && !hasLang(m.from.id)) { await showLangPicker(m.chat.id); return; }
    await showMenu(m.chat.id, m.from.id);
    return;
  }

  // /lang: выбор языка
  if (/^\/lang(?:@\w+)?$/.test(text)) { await showLangPicker(m.chat.id); return; }

  // /id: показывает Telegram id (нужен для ADMIN_IDS)
  if (/^\/id(?:@\w+)?$/.test(text)) {
    await tg('sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: T(m.from.id, 'myId') + '<code>' + m.from.id + '</code>' });
    return;
  }

  // /orders: последние заказы (только для владельца)
  if (/^\/orders(?:@\w+)?$/.test(text) && ADMINS.includes(String(m.from.id))) {
    await tg('sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: await adminOrdersText() });
    return;
  }

  // Сюда добавляй свои команды, например:
  // if (/^\/help(?:@\w+)?$/.test(text)) { await tg('sendMessage', { chat_id: m.chat.id, text: '...' }); return; }

  const dlg = getDialog(m.from.id);
  if (dlg && !text.startsWith('/')) return dlgText(m, dlg, text);

  await tg('sendMessage', { chat_id: m.chat.id, text: T(m.from.id, 'unknown'), reply_markup: menuKeyboard(m.from.id) });
}

async function pollUpdates() {
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      if (!r.ok) throw new Error(r.description || 'getUpdates failed');
      for (const u of r.result) {
        offset = u.update_id + 1;
        try { await handleUpdate(u); } catch (e) { console.error('update:', e.message); }
      }
    } catch (e) {
      console.error('Telegram:', e.message);
      await new Promise(res => setTimeout(res, 3000));
    }
  }
}

/* ===== HTTP ===== */
function send(res, code, obj, req) {
  const reqOrigin = req && req.headers.origin;
  const allow = ORIGINS.includes('*') ? '*' : (ORIGINS.includes(reqOrigin) ? reqOrigin : ORIGINS[0]);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': allow,
    'vary': 'Origin',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, big = false; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) big = true; else chunks.push(c); });
    req.on('end', () => big ? resolve(null) : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, res, limit) {
  const raw = await readBody(req, limit || 10000);
  if (raw === null) { send(res, 413, { error: 'too big' }, req); return undefined; }
  try { return JSON.parse(raw); } catch (e) { send(res, 400, { error: 'bad json' }, req); return undefined; }
}

// Новый заказ от вошедшего покупателя
async function handleNewOrder(req, res) {
  const user = await authUser(req);
  if (!user) return send(res, 401, { error: 'auth' }, req);
  const body = await readJson(req, res); if (body === undefined) return;
  const chk = checkOrder(body);
  if (chk.error) return send(res, chk.error === 'prices' ? 409 : 400, { error: chk.error }, req);
  const recent = await dbq('SELECT COUNT(*) AS n FROM orders WHERE user_id = $1 AND created_at > $2', [user.id, tsFmt(Date.now() - 3600e3)]);
  if (Number(recent[0].n) >= 10) return send(res, 429, { error: 'too many' }, req);
  const o = await createOrder(user, chk.order);
  console.log('Заказ ' + o.no + ' создан, покупатель ' + user.tg_id);
  send(res, 200, { ok: true, order: publicOrder(o) }, req);
  // уведомления идут после ответа сайту: заказ уже сохранён и не потеряется
  if (!ADMINS.length) console.error('ADMIN_IDS не задан: владелец не получит уведомление о заказе ' + o.no);
  await notifyAdmins(o);
  await notifyCustomer(o);
}

/* ===== Аккаунты по логину и паролю, профиль, перенос старых данных ===== */
const regHits = new Map(), loginIpHits = new Map(), loginFails = new Map();   // ключ -> { n, reset }
const tooMany = (map, key, max) => { const h = map.get(key); return !!h && Date.now() <= h.reset && h.n >= max; };
function bump(map, key, win) {
  const now = Date.now(); let h = map.get(key);
  if (!h || now > h.reset) { h = { n: 0, reset: now + win }; map.set(key, h); }
  h.n++;
}
function sweepAuth() {
  const now = Date.now();
  for (const m of [regHits, loginIpHits, loginFails, handoffHits]) for (const [k, v] of m) if (v.reset < now) m.delete(k);
}

async function sessionReply(res, req, userId, extra) {
  const session = await newSession(userId);
  const u = await loadUser(userId);
  return send(res, 200, { ok: true, session, user: await userInfo(u), ...extra }, req);
}

async function handleRegister(req, res) {
  if (!pool) return send(res, 503, { error: 'no db' }, req);
  const ip = clientIp(req);
  if (tooMany(regHits, ip, 10)) return send(res, 429, { error: 'too many' }, req);
  const b = await readJson(req, res); if (b === undefined) return;
  const login = str(b && b.login, 20), pw = String((b && b.password) || '');
  if (!LOGIN_RE.test(login)) return send(res, 400, { error: 'bad login' }, req);
  if (pw.length < 6 || pw.length > 64) return send(res, 400, { error: 'bad password' }, req);
  bump(regHits, ip, 3600e3);
  const u = await registerUser(login, pw);
  if (!u) return send(res, 409, { error: 'taken' }, req);
  return sessionReply(res, req, u.id);
}

async function handlePwLogin(req, res) {
  if (!pool) return send(res, 503, { error: 'no db' }, req);
  const ip = clientIp(req);
  const b = await readJson(req, res); if (b === undefined) return;
  const login = str(b && b.login, 20), pw = String((b && b.password) || '').slice(0, 200), key = login.toLowerCase();
  if (tooMany(loginIpHits, ip, 30) || tooMany(loginFails, key, 10)) return send(res, 429, { error: 'too many' }, req);
  const rows = LOGIN_RE.test(login) ? await dbq('SELECT id, pw_hash FROM users WHERE login_key = $1', [key]) : [];
  const ok = await checkPw(pw, rows[0] && rows[0].pw_hash);
  if (!rows[0] || !ok) {
    bump(loginFails, key, 600e3); bump(loginIpHits, ip, 600e3);
    return send(res, 401, { error: 'bad credentials' }, req);   // один и тот же ответ для «нет логина» и «неверный пароль»
  }
  loginFails.delete(key);
  await dbq('UPDATE users SET last_login = $1 WHERE id = $2', [tsFmt(Date.now()), rows[0].id]);
  return sessionReply(res, req, rows[0].id);
}

async function handleChangePassword(req, res) {
  const user = await authUser(req);
  if (!user) return send(res, 401, { error: 'auth' }, req);
  const b = await readJson(req, res); if (b === undefined) return;
  const cur = String((b && b.current) || '').slice(0, 200), next = String((b && b.next) || '');
  if (next.length < 6 || next.length > 64) return send(res, 400, { error: 'bad password' }, req);
  const fkey = 'u:' + user.id;
  if (tooMany(loginFails, fkey, 10)) return send(res, 429, { error: 'too many' }, req);
  const rows = await dbq('SELECT pw_hash FROM users WHERE id = $1', [user.id]);
  if (!rows[0] || !rows[0].pw_hash) return send(res, 400, { error: 'no password' }, req);   // вход только через Telegram
  if (!(await checkPw(cur, rows[0].pw_hash))) { bump(loginFails, fkey, 600e3); return send(res, 403, { error: 'bad credentials' }, req); }
  loginFails.delete(fkey);
  await dbq('UPDATE users SET pw_hash = $1 WHERE id = $2', [await hashPw(next), user.id]);
  await dbq('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [user.id, hashTok(bearer(req))]);   // остальные устройства выходят
  return send(res, 200, { ok: true }, req);
}

async function handleProfile(req, res) {
  const user = await authUser(req);
  if (!user) return send(res, 401, { error: 'auth' }, req);
  const b = await readJson(req, res); if (b === undefined) return;
  const p = cleanProfile(b);
  if (!p) return send(res, 400, { error: 'bad profile' }, req);
  await dbq('UPDATE users SET profile = $1 WHERE id = $2', [JSON.stringify(p), user.id]);
  return send(res, 200, { ok: true, profile: p }, req);
}

// Перенос данных, которые раньше жили только в браузере: профиль (если на сервере пуст) и история заказов.
// Уведомлений владельцу нет, уже существующие номера не трогаем.
async function handleImport(req, res) {
  const user = await authUser(req);
  if (!user) return send(res, 401, { error: 'auth' }, req);
  const b = await readJson(req, res, 200000); if (b === undefined) return;
  if (!b || typeof b !== 'object') return send(res, 400, { error: 'bad import' }, req);
  const cp = cleanProfile(b.profile);
  if (cp && (cp.name || cp.tg || cp.accs.length))
    await dbq('UPDATE users SET profile = $1 WHERE id = $2 AND profile IS NULL', [JSON.stringify(cp), user.id]);
  let room = 500 - Number((await dbq('SELECT COUNT(*) AS n FROM orders WHERE user_id = $1', [user.id]))[0].n), added = 0;
  const now = Date.now();
  for (const x of (Array.isArray(b.orders) ? b.orders : []).slice(0, 100)) {
    if (room <= 0) break;
    const o = cleanLegacy(x);
    if (!o) continue;
    const ts = Number(x.ts), at = Number.isFinite(ts) && ts > 1.5e12 && ts <= now ? Math.floor(ts) : now;
    const r = await dbq(
      `INSERT INTO orders (no, user_id, tg_id, player_uid, player_name, pay, uc, total, items, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'new', $10, $10) ON CONFLICT (no) DO NOTHING RETURNING no`,
      [o.no, user.id, user.tg_id || '', o.id, o.an, o.pay, o.uc, o.total, JSON.stringify(o.it), tsFmt(at)]);
    if (r.length) { added++; room--; }
  }
  if (added) await refreshLevel(user.id);
  return send(res, 200, { ok: true, added }, req);
}

/* --- Старый приём заказов без входа (для аккаунтов по логину и паролю), пока они не перенесены на сервер --- */
const seen = new Map();   // номер заказа -> когда забыть (защита от дублей)
const hits = new Map();   // ip -> { n, reset } (ограничение частоты)
let globalHits = { n: 0, reset: 0 };

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  return String(req.headers['x-real-ip'] || xf[xf.length - 1] || req.socket.remoteAddress || '');
}

function limited(ip) {
  const now = Date.now();
  if (now > globalHits.reset) globalHits = { n: 0, reset: now + 3600e3 };
  if (++globalHits.n > 200) return true;                       // всего 200 заказов в час
  let h = hits.get(ip);
  if (!h || now > h.reset) { h = { n: 0, reset: now + 600e3 }; hits.set(ip, h); }
  return ++h.n > 10;                                            // 10 заказов с одного адреса за 10 минут
}

function sweepOrders() {
  const now = Date.now();
  for (const [k, v] of seen) if (v < now) seen.delete(k);
  for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
}

function cleanLegacy(b) {
  if (!b || typeof b !== 'object') return null;
  const no = str(b.no, 40);
  if (!/^NLS-\d{6}-[A-Z2-9]{6}$/.test(no)) return null;
  const id = str(b.id, 20);
  if (!/^\d{6,12}$/.test(id)) return null;
  if (!Array.isArray(b.it) || !b.it.length || b.it.length > 30) return null;
  const it = [];
  for (const x of b.it) {
    if (!x || typeof x !== 'object') return null;
    const q = Number(x.q), p = Number(x.p), l = str(x.l, 80);
    if (!l || !Number.isInteger(q) || q < 1 || q > 999 || !Number.isFinite(p) || p < 0 || p > 1e7) return null;
    it.push({ l, q, p });
  }
  const buyer = b.buyer && typeof b.buyer === 'object' ? b.buyer : {};
  const tgb = buyer.tg && typeof buyer.tg === 'object' ? buyer.tg : null;
  return {
    no, id, it,
    an: str(b.an, 24),
    pay: str(b.pay, 30) || '—',
    uc: Math.max(0, Math.min(1e7, Math.floor(Number(b.uc) || 0))),
    total: it.reduce((a, x) => a + x.p * x.q, 0),
    login: str(buyer.login, 33),
    tgId: tgb && /^\d{1,15}$/.test(String(tgb.id)) ? String(tgb.id) : '',
    tgUser: tgb && /^[A-Za-z0-9_]{0,32}$/.test(String(tgb.username || '')) ? String(tgb.username || '') : ''
  };
}

function legacyText(o) {
  const lines = [
    '🛒 <b>Новый заказ</b> <code>' + o.no + '</code>',
    '🕒 ' + esc(fmtDate(Date.now())),
    '⚠️ Без входа через Telegram: данные не проверены',
    '',
    '🎮 UID игрока: <code>' + o.id + '</code>' + (o.an ? ' (' + esc(o.an) + ')' : ''),
    ...o.it.map(x => '• ' + esc(x.l) + ' × ' + x.q + ' — ' + money(x.p * x.q)),
  ];
  if (o.uc) lines.push('Всего ' + o.uc.toLocaleString('ru-RU') + ' UC');
  lines.push('', '💳 Оплата: ' + esc(o.pay), '💰 Сумма: <b>' + money(o.total) + '</b>', '');
  let buyer = '👤 Покупатель: ' + esc(o.login || '—');
  if (o.tgId) buyer += ' · <a href="tg://user?id=' + o.tgId + '">' + (o.tgUser ? '@' + o.tgUser : 'Telegram ' + o.tgId) + '</a>';
  lines.push(buyer);
  return lines.join('\n');
}

async function handleLegacyOrder(req, res) {
  if (!LEGACY_ORDERS) return send(res, 410, { error: 'disabled' }, req);
  if (limited(clientIp(req))) return send(res, 429, { error: 'too many' }, req);
  const body = await readJson(req, res); if (body === undefined) return;
  const o = cleanLegacy(body);
  if (!o) return send(res, 400, { error: 'bad order' }, req);
  sweepOrders();
  if (seen.has(o.no)) return send(res, 200, { ok: true, dup: true }, req);   // повторная отправка того же заказа
  if (!ADMINS.length) { console.error('ADMIN_IDS не задан: заказ ' + o.no + ' некому отправить'); return send(res, 503, { error: 'no admin' }, req); }
  let okCount = 0;
  for (const id of ADMINS) {
    try {
      const r = await tg('sendMessage', { chat_id: id, text: legacyText(o), parse_mode: 'HTML', disable_web_page_preview: true });
      if (r.ok) okCount++; else console.error('sendMessage ->', id, r.description);
    } catch (e) { console.error('sendMessage ->', id, e.message); }
  }
  if (!okCount) return send(res, 502, { error: 'telegram' }, req);
  seen.set(o.no, Date.now() + 24 * 3600e3);
  console.log('Заказ ' + o.no + ' отправлен без входа (' + okCount + '/' + ADMINS.length + ')');
  return send(res, 200, { ok: true }, req);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  if (!['/', '/tg/poll', '/tg/link/poll', '/me'].includes(path)) console.log(req.method, path, 'origin=' + (req.headers.origin || '-'), 'allowed=' + ORIGINS.join('|'));
  if (req.method === 'OPTIONS') return send(res, 204, {}, req);
  if (req.method === 'GET' && path === '/') return send(res, 200, { ok: true, db: !!pool }, req); // для проверки работы (UptimeRobot)

  if (req.method === 'POST' && path === '/tg/start') {
    sweep();
    if (pending.size >= MAX_PENDING) return send(res, 429, { error: 'busy' }, req);
    const token = crypto.randomBytes(24).toString('base64url');
    pending.set(token, { exp: Date.now() + TTL, user: null });
    return send(res, 200, { token, url: 'https://t.me/' + botName + '?start=login_' + token }, req);
  }

  // Сайт открыт из бота по ссылке с токеном: меняем токен (одноразовый) на вход и корзину
  if (req.method === 'POST' && path === '/auth/handoff') {
    const ip = clientIp(req);
    if (tooMany(handoffHits, ip, 30)) return send(res, 429, { error: 'too many' }, req);
    bump(handoffHits, ip, 600e3);
    const b = await readJson(req, res); if (b === undefined) return;
    const t = String((b && b.token) || '');
    const h = handoffs.get(t);
    if (!pool || !h || h.exp < Date.now()) return send(res, 404, { error: 'expired' }, req);
    handoffs.delete(t);   // одноразовый
    const u = await upsertUser(h.from);
    const session = await newSession(u.id);
    return send(res, 200, { ok: true, session, user: { id: u.tg_id }, items: h.items }, req);
  }

  if (req.method === 'GET' && path === '/tg/poll') {
    const token = url.searchParams.get('token') || '';
    const p = pending.get(token);
    if (!p || p.exp < Date.now()) { pending.delete(token); return send(res, 200, { status: 'expired' }, req); }
    if (!p.user) return send(res, 200, { status: 'pending' }, req);
    pending.delete(token); // одноразовый
    const out = { status: 'ok', user: p.user };
    if (pool) {
      try {
        const u = await upsertUser(p.user);
        out.session = await newSession(u.id);
      } catch (e) { console.error('session:', e.message); }   // без сессии сайт работает по-старому
    }
    return send(res, 200, out, req);
  }

  if (req.method === 'GET' && path === '/me') {
    const u = await authUser(req);
    if (!u) return send(res, 401, { error: 'auth' }, req);
    return send(res, 200, { user: await userInfo(u) }, req);
  }

  if (req.method === 'POST' && path === '/tg/link') {
    const u = await authUser(req);
    if (!u) return send(res, 401, { error: 'auth' }, req);
    if (u.tg_id) return send(res, 400, { error: 'already' }, req);
    sweep();
    if (pending.size >= MAX_PENDING) return send(res, 429, { error: 'busy' }, req);
    const token = crypto.randomBytes(24).toString('base64url');
    pending.set(token, { exp: Date.now() + TTL, user: null, link: u.id });
    return send(res, 200, { token, url: 'https://t.me/' + botName + '?start=link_' + token }, req);
  }

  if (req.method === 'GET' && path === '/tg/link/poll') {
    const u = await authUser(req);
    if (!u) return send(res, 401, { error: 'auth' }, req);
    const token = url.searchParams.get('token') || '';
    const p = pending.get(token);
    if (!p || p.link !== u.id || p.exp < Date.now()) return send(res, 200, { status: 'expired' }, req);
    if (!p.status) return send(res, 200, { status: 'pending' }, req);
    pending.delete(token);
    return send(res, 200, { status: p.status, tg: p.tg || null }, req);
  }

  if (req.method === 'POST' && path === '/auth/register') return handleRegister(req, res);
  if (req.method === 'POST' && path === '/auth/login') return handlePwLogin(req, res);
  if (req.method === 'POST' && path === '/auth/password') return handleChangePassword(req, res);
  if (req.method === 'POST' && path === '/profile') return handleProfile(req, res);
  if (req.method === 'POST' && path === '/import') return handleImport(req, res);

  if (req.method === 'POST' && path === '/logout') {
    const t = bearer(req);
    if (pool && t) await dbq('DELETE FROM sessions WHERE token_hash = $1', [hashTok(t)]);
    return send(res, 200, { ok: true }, req);
  }

  if (path === '/orders' && (req.method === 'GET' || req.method === 'POST')) {
    if (!pool) return send(res, 503, { error: 'no db' }, req);
    if (req.method === 'POST') return handleNewOrder(req, res);
    const u = await authUser(req);
    if (!u) return send(res, 401, { error: 'auth' }, req);
    const rows = await dbq(ORDER_SELECT + ' WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT 100', [u.id]);
    return send(res, 200, { orders: rows.map(mapOrder).map(publicOrder) }, req);
  }

  if (req.method === 'POST' && path === '/order') return handleLegacyOrder(req, res);

  send(res, 404, { error: 'not found' }, req);
}

const server = http.createServer((req, res) => {
  route(req, res).catch(e => {
    console.error('http:', e.message);
    try { if (!res.headersSent) send(res, 500, { error: 'server' }, req); } catch (e2) { /* соединение закрыто */ }
  });
});

(async () => {
  const me = await tg('getMe');
  if (!me.ok) { console.error('Неверный BOT_TOKEN:', me.description); process.exit(1); }
  botName = me.result.username;
  await initDb();
  if (pool) refreshAllLevels().catch(e => console.error('levels:', e.message));   // один раз при запуске: заполняет уровни у уже существующих пользователей
  for (const [code, d] of [[undefined, I18N.en.cmdMenu], ['ru', I18N.ru.cmdMenu]])
    tg('setMyCommands', { commands: [{ command: 'start', description: d }, { command: 'lang', description: 'Язык / Language' }], ...(code ? { language_code: code } : {}) }).catch(() => {});
  if (!ADMINS.length) console.warn('ADMIN_IDS не задан: уведомления о заказах отключены (свой id покажет команда /id в боте)');
  setInterval(sweepAuth, 600e3).unref();
  setInterval(() => {
    const n = Date.now();
    for (const [k, c] of carts) if (c.exp < n) carts.delete(k);
    for (const [k, d] of dialogs) if (d.exp < n) dialogs.delete(k);
    for (const [k, h] of handoffs) if (h.exp < n) handoffs.delete(k);
  }, 600e3).unref();
  setInterval(() => { if (pool) dbq('DELETE FROM sessions WHERE expires_at < $1', [tsFmt(Date.now())]).catch(() => {}); }, 3600e3).unref();
  server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT + ', бот @' + botName));
  pollUpdates();
})();
