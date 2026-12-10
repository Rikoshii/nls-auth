/*
 * Сервер входа через Telegram для магазина NLS.
 * Node.js 18+, без зависимостей.
 *
 * Как это работает:
 *   1. Сайт просит у сервера одноразовый токен (POST /tg/start) и получает ссылку t.me/<бот>?start=login_<токен>.
 *   2. Пользователь открывает ссылку и нажимает Start. Telegram сам присылает боту
 *      его настоящий id и ник, подделать их нельзя.
 *   3. Сайт опрашивает сервер (GET /tg/poll?token=...) и, когда бот подтвердил токен,
 *      получает данные пользователя. Токен одноразовый и живёт 5 минут.
 *
 * Запуск:
 *   BOT_TOKEN=123456:ABC... ALLOW_ORIGIN=https://ваш-сайт.ру node tg-auth-server.js
 *
 * Переменные окружения:
 *   BOT_TOKEN     токен бота от @BotFather (обязательно)
 *   ALLOW_ORIGIN  адрес сайта для CORS, например https://shop.example.com (по умолчанию *)
 *   PORT          порт сервера (по умолчанию 8787)
 *
 * Бот работает через getUpdates, поэтому у него не должен быть установлен webhook.
 * Сервер надо запускать по HTTPS (например, за nginx или Caddy).
 */
const http = require('http');
const crypto = require('crypto');

const TOKEN = process.env.BOT_TOKEN;
const PORT = +process.env.PORT || 8787;
const ORIGINS = (process.env.ALLOW_ORIGIN || '*')
  .split(',')
  .map(x => x.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, ''))
  .filter(Boolean);
const TTL = 5 * 60 * 1000;
const MAX_PENDING = 5000;

if (!TOKEN) { console.error('Задай BOT_TOKEN'); process.exit(1); }

const API = 'https://api.telegram.org/bot' + TOKEN;
const pending = new Map(); // токен -> { exp, user }
let botName = '';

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

const WELCOME = 'Привет! Это бот магазина NLS.\n\nЗдесь будут другие функции магазина. Чтобы войти на сайт, нажми «Войти через Telegram» на сайте.';

// Вход на сайт: ссылка вида t.me/<бот>?start=login_<токен> (параметр в ссылке Telegram делает только через /start).
async function handleLogin(m, token) {
  const p = pending.get(token);
  if (!p || p.exp < Date.now() || p.user) {
    await tg('sendMessage', { chat_id: m.chat.id, text: 'Ссылка устарела. Вернись на сайт и нажми «Войти через Telegram» ещё раз.' });
    return;
  }
  p.user = { id: m.from.id, username: m.from.username || '', first_name: m.from.first_name || '' };
  await tg('sendMessage', { chat_id: m.chat.id, text: 'Готово! Вернись на сайт: вход выполнен.' });
}

async function handleUpdate(u) {
  const m = u.message;
  if (!m || !m.text || !m.from || !m.chat || m.chat.type !== 'private') return;
  const text = m.text.trim();

  // 1. Вход на сайт: /start login_<токен>
  const login = text.match(/^\/start(?:@\w+)?\s+login_([A-Za-z0-9_-]{16,64})$/);
  if (login) return handleLogin(m, login[1]);

  // 2. Обычный /start (без параметра): главное меню бота
  if (/^\/start(?:@\w+)?(?:\s|$)/.test(text)) {
    await tg('sendMessage', { chat_id: m.chat.id, text: WELCOME });
    return;
  }

  // 3. Сюда добавляй свои команды, например:
  // if (/^\/help(?:@\w+)?$/.test(text)) { await tg('sendMessage', { chat_id: m.chat.id, text: '...' }); return; }

  // 4. Всё остальное
  await tg('sendMessage', { chat_id: m.chat.id, text: 'Не понял команду. Нажми /start, чтобы открыть меню.' });
}

async function pollUpdates() {
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      if (!r.ok) throw new Error(r.description || 'getUpdates failed');
      for (const u of r.result) { offset = u.update_id + 1; await handleUpdate(u); }
    } catch (e) {
      console.error('Telegram:', e.message);
      await new Promise(res => setTimeout(res, 3000));
    }
  }
}

function send(res, code, obj, req) {
  const reqOrigin = req && req.headers.origin;
  const allow = ORIGINS.includes('*') ? '*' : (ORIGINS.includes(reqOrigin) ? reqOrigin : ORIGINS[0]);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': allow,
    'vary': 'Origin',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/') console.log(req.method, url.pathname, 'origin=' + (req.headers.origin || '-'), 'allowed=' + ORIGINS.join('|'));
  if (req.method === 'OPTIONS') return send(res, 204, {}, req);
  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { ok: true }, req); // для проверки работы (UptimeRobot)
  if (req.method === 'POST' && url.pathname === '/tg/start') {
    sweep();
    if (pending.size >= MAX_PENDING) return send(res, 429, { error: 'busy' }, req);
    const token = crypto.randomBytes(24).toString('base64url');
    pending.set(token, { exp: Date.now() + TTL, user: null });
    return send(res, 200, { token, url: 'https://t.me/' + botName + '?start=login_' + token }, req);
  }
  if (req.method === 'GET' && url.pathname === '/tg/poll') {
    const token = url.searchParams.get('token') || '';
    const p = pending.get(token);
    if (!p || p.exp < Date.now()) { pending.delete(token); return send(res, 200, { status: 'expired' }, req); }
    if (!p.user) return send(res, 200, { status: 'pending' }, req);
    pending.delete(token); // одноразовый
    return send(res, 200, { status: 'ok', user: p.user }, req);
  }
  send(res, 404, { error: 'not found' }, req);
});

(async () => {
  const me = await tg('getMe');
  if (!me.ok) { console.error('Неверный BOT_TOKEN:', me.description); process.exit(1); }
  botName = me.result.username;
  server.listen(PORT, () => console.log('Сервер входа запущен на порту ' + PORT + ', бот @' + botName));
  pollUpdates();
})();
