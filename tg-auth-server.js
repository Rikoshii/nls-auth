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
 *   ADMIN_IDS     Telegram id владельца (или нескольких через запятую): сюда приходят заказы.
 *                 Свой id покажет команда /id в боте.
 *   TIMEZONE      часовой пояс для времени заказа (по умолчанию Europe/Moscow)
 *   SHOP_URL      адрес магазина для кнопки меню (по умолчанию https://nlsshop.vercel.app)
 *   CHANNEL_URL   адрес канала (по умолчанию https://t.me/PUBGM_NAMELESS)
 *   SUPPORT_URL   ссылка на поддержку, например https://t.me/ваш_ник (если не задана, кнопки нет)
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
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x));
const TZ = process.env.TIMEZONE || 'Europe/Moscow';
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

/* ===== Меню бота: тексты и кнопки можно менять здесь ===== */
const httpsUrl = v => (/^https:\/\/\S+$/.test(String(v || '')) ? String(v) : '');
const SHOP_URL = httpsUrl(process.env.SHOP_URL) || 'https://nlsshop.vercel.app';
const CHANNEL_URL = httpsUrl(process.env.CHANNEL_URL) || 'https://t.me/PUBGM_NAMELESS';
const SUPPORT_URL = httpsUrl(process.env.SUPPORT_URL);

const TEXTS = {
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
    '<b>Как войти на сайт?</b>\nНажми «Войти через Telegram» на сайте, затем Start у этого бота.'
};

function menuKeyboard() {
  const rows = [
    [{ text: '🛒 Открыть сайт магазина', url: SHOP_URL }],
    [{ text: '📖 Как заказать', callback_data: 'how' }, { text: '❓ Вопросы', callback_data: 'faq' }],
    [{ text: '📢 Канал', url: CHANNEL_URL }]
  ];
  if (SUPPORT_URL) rows[2].push({ text: '💬 Поддержка', url: SUPPORT_URL });
  return { inline_keyboard: rows };
}
const backKeyboard = { inline_keyboard: [[{ text: '← Назад в меню', callback_data: 'menu' }]] };

function showMenu(chatId) {
  return tg('sendMessage', { chat_id: chatId, text: TEXTS.menu, reply_markup: menuKeyboard() });
}

// Нажатия на кнопки меню: меняем текст того же сообщения
async function handleCallback(cq) {
  const msg = cq.message;
  try {
    if (msg && msg.chat && msg.chat.type === 'private') {
      const key = cq.data;
      if (key === 'menu') {
        await tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: TEXTS.menu, reply_markup: menuKeyboard() });
      } else if (key === 'how' || key === 'faq') {
        await tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: TEXTS[key], parse_mode: 'HTML', reply_markup: backKeyboard });
      }
    }
  } finally {
    await tg('answerCallbackQuery', { callback_query_id: cq.id }); // убирает «часики» на кнопке
  }
}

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
  if (u.callback_query) return handleCallback(u.callback_query);
  const m = u.message;
  if (!m || !m.text || !m.from || !m.chat || m.chat.type !== 'private') return;
  const text = m.text.trim();

  // 1. Вход на сайт: /start login_<токен>
  const login = text.match(/^\/start(?:@\w+)?\s+login_([A-Za-z0-9_-]{16,64})$/);
  if (login) return handleLogin(m, login[1]);

  // 2. Обычный /start (без параметра) и /menu: главное меню бота
  if (/^\/(?:start|menu)(?:@\w+)?(?:\s|$)/.test(text)) {
    await showMenu(m.chat.id);
    return;
  }

  // 3. Сюда добавляй свои команды, например:
  // if (/^\/help(?:@\w+)?$/.test(text)) { await tg('sendMessage', { chat_id: m.chat.id, text: '...' }); return; }

  // /id: показывает Telegram id (нужен для ADMIN_IDS)
  if (/^\/id(?:@\w+)?$/.test(text)) {
    await tg('sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: 'Твой Telegram ID: <code>' + m.from.id + '</code>' });
    return;
  }

  // 4. Всё остальное
  await tg('sendMessage', { chat_id: m.chat.id, text: 'Не понял команду. Вот меню:', reply_markup: menuKeyboard() });
}

async function pollUpdates() {
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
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

/* ===== Заказы: сайт шлёт заказ, бот пересылает его владельцу ===== */
const esc = v => String(v).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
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

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, big = false; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) big = true; else chunks.push(c); });
    req.on('end', () => big ? resolve(null) : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function str(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); }

function cleanOrder(b) {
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

function orderText(o) {
  const money = n => n.toLocaleString('ru-RU') + ' ₽';
  const when = new Date().toLocaleString('ru-RU', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const lines = [
    '🛒 <b>Новый заказ</b> <code>' + o.no + '</code>',
    '🕒 ' + esc(when),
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

async function handleOrder(req, res) {
  try {
    if (limited(clientIp(req))) return send(res, 429, { error: 'too many' }, req);
    const raw = await readBody(req, 10000);
    if (raw === null) return send(res, 413, { error: 'too big' }, req);
    let body; try { body = JSON.parse(raw); } catch (e) { return send(res, 400, { error: 'bad json' }, req); }
    const o = cleanOrder(body);
    if (!o) return send(res, 400, { error: 'bad order' }, req);
    sweepOrders();
    if (seen.has(o.no)) return send(res, 200, { ok: true, dup: true }, req);   // повторная отправка того же заказа
    if (!ADMINS.length) { console.error('ADMIN_IDS не задан: заказ ' + o.no + ' некому отправить'); return send(res, 503, { error: 'no admin' }, req); }
    let okCount = 0;
    for (const id of ADMINS) {
      try {
        const r = await tg('sendMessage', { chat_id: id, text: orderText(o), parse_mode: 'HTML', disable_web_page_preview: true });
        if (r.ok) okCount++; else console.error('sendMessage ->', id, r.description);
      } catch (e) { console.error('sendMessage ->', id, e.message); }
    }
    if (!okCount) return send(res, 502, { error: 'telegram' }, req);
    seen.set(o.no, Date.now() + 24 * 3600e3);
    console.log('Заказ ' + o.no + ' отправлен (' + okCount + '/' + ADMINS.length + ')');
    return send(res, 200, { ok: true }, req);
  } catch (e) {
    console.error('order:', e.message);
    return send(res, 500, { error: 'server' }, req);
  }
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
  if (req.method === 'POST' && url.pathname === '/order') return handleOrder(req, res);
  send(res, 404, { error: 'not found' }, req);
});

(async () => {
  const me = await tg('getMe');
  if (!me.ok) { console.error('Неверный BOT_TOKEN:', me.description); process.exit(1); }
  botName = me.result.username;
  tg('setMyCommands', { commands: [{ command: 'start', description: 'Главное меню' }] }).catch(() => {});
  if (!ADMINS.length) console.warn('ADMIN_IDS не задан: уведомления о заказах отключены (свой id покажет команда /id в боте)');
  server.listen(PORT, () => console.log('Сервер входа запущен на порту ' + PORT + ', бот @' + botName));
  pollUpdates();
})();
