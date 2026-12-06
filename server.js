'use strict';

/**
 * HubForApps — семейный хаб приложений.
 *
 * Что делает:
 *  - раз в 5 минут (и по POST /api/sync) подтягивает пользователей и приложения
 *    из Google-таблицы (config.json → spreadsheetId), если таблица доступна;
 *  - если таблица недоступна — берёт кэш data/registry.cache.json,
 *    а если и его нет — захардкоченный снимок config/users.snapshot.json;
 *  - вход: выбор профиля + 4-значный PIN, сессия в httpOnly-cookie
 *    («запомнить меня» = cookie на 90 дней, иначе до закрытия браузера);
 *  - защита от подбора: после 5 неверных PIN — блокировка на 60 секунд;
 *  - API прогресса для приложений: GET/PUT /api/progress/:appId —
 *    прогресс хранится на сервере и доступен с любого устройства.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const SESSION_COOKIE = 'hub_session';
const REMEMBER_DAYS = 90;
const MAX_FAILS = 5;
const LOCK_MS = 60_000;

// ---------------------------------------------------------------- утилиты ---

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
const writeJson = (file, value) => {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
};
const hash = (v) => crypto.createHash('sha256').update(String(v) + config.salt).digest('hex');
const nowIso = () => new Date().toISOString();
const truthy = (v) => ['true', '1', 'yes', 'да'].includes(String(v ?? '').trim().toLowerCase());

// ------------------------------------------------------------------- CSV ---

/** Маленький парсер CSV с кавычками (для gviz-выгрузки Google Sheets). */
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

function rowsToObjects(rows) {
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1)
    .filter((r) => r.some((c) => String(c).trim() !== ''))
    .map((r) => {
      const o = {};
      head.forEach((h, i) => { o[h] = String(r[i] ?? '').trim(); });
      return o;
    });
}

// ---------------------------------------------------- реестр (users/apps) ---

function normalizeUsers(rows) {
  return rows
    .filter((r) => r.id && truthy(r.active ?? 'true'))
    .map((r) => ({
      id: r.id,
      name: (r.name || r.id).trim(),
      emoji: (r.emoji || '🙂').trim(),
      color: (r.color || 'violet').trim(),
      pin: String(r.pin ?? '').trim(),
      role: String(r.role || 'adult').trim().toLowerCase() === 'child' ? 'child' : 'adult',
      apps: String(r.apps || '').split(',').map((s) => s.trim()).filter(Boolean),
    }));
}

function normalizeApps(rows) {
  return rows
    .filter((r) => r.id)
    .map((r) => ({
      id: r.id,
      name: (r.name || r.id).trim(),
      description: String(r.description || '').trim(),
      emoji: (r.emoji || '✨').trim(),
      gradient: (r.gradient || 'violet').trim(),
      mode: ['link', 'embed', 'soon'].includes(r.mode) ? r.mode : 'soon',
      url: String(r.url || '').trim(),
      order: parseInt(r.order, 10) || 99,
    }))
    .sort((a, b) => a.order - b.order);
}

async function fetchTab(tab) {
  const url =
    `https://docs.google.com/spreadsheets/d/${config.spreadsheetId}` +
    `/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tab)}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.trimStart().startsWith('<')) throw new Error('таблица не публично доступна (пришёл HTML)');
    return rowsToObjects(parseCSV(text));
  } finally {
    clearTimeout(timer);
  }
}

let registry = null; // { users, apps, source, fetchedAt }

function fallbackRegistry() {
  const cache = readJson(path.join(DATA_DIR, 'registry.cache.json'), null);
  if (cache && Array.isArray(cache.users) && cache.users.length) {
    return { users: cache.users, apps: cache.apps || [], source: 'cache', fetchedAt: cache.fetchedAt };
  }
  const snap = readJson(path.join(ROOT, 'config', 'users.snapshot.json'), { users: [], apps: [] });
  return { users: snap.users || [], apps: snap.apps || [], source: 'snapshot', fetchedAt: null };
}

async function syncRegistry() {
  let users = null;
  let apps = null;
  try { users = normalizeUsers(await fetchTab('users')); } catch (e) { console.warn('[sync] users:', e.message); }
  try { apps = normalizeApps(await fetchTab('apps')); } catch (e) { console.warn('[sync] apps:', e.message); }

  if (users && apps && users.length) {
    writeJson(path.join(DATA_DIR, 'registry.cache.json'), { users, apps, fetchedAt: nowIso() });
    registry = { users, apps, source: 'sheet', fetchedAt: nowIso() };
  } else {
    registry = fallbackRegistry();
  }
  const emptyPins = registry.users.filter((u) => !u.pin).map((u) => u.id);
  if (emptyPins.length) console.warn('[sync] ВНИМАНИЕ: у пользователей без PIN вход невозможен:', emptyPins.join(', '));
  console.log(`[sync] источник=${registry.source} пользователей=${registry.users.length} приложений=${registry.apps.length}`);
}

// ------------------------------------------------------- хранилище данных ---

const sessionsFile = path.join(DATA_DIR, 'sessions.json');
const authFile = path.join(DATA_DIR, 'auth.json');
const progressFile = path.join(DATA_DIR, 'progress.json');

let sessions = readJson(sessionsFile, {});
let authState = readJson(authFile, {}); // { [userId]: { fails, lockedUntil } }
let progress = readJson(progressFile, {}); // { "userId:appId": { data, updatedAt } }

const persistSessions = () => writeJson(sessionsFile, sessions);
const persistAuth = () => writeJson(authFile, authState);
const persistProgress = () => writeJson(progressFile, progress);

// На старте чистим сессии старше 90 дней.
(function pruneSessions() {
  const cutoff = Date.now() - REMEMBER_DAYS * 24 * 3600 * 1000;
  let changed = false;
  for (const [token, s] of Object.entries(sessions)) {
    if (new Date(s.createdAt).getTime() < cutoff) { delete sessions[token]; changed = true; }
  }
  if (changed) persistSessions();
})();

// --------------------------------------------------------------- express ---

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// HTML и ответы API не кэшируем — чтобы правки сразу были видны в превью
// и браузер не держал старую страницу.
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html') || req.path.startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

function publicUser(u) {
  return { id: u.id, name: u.name, emoji: u.emoji, color: u.color, role: u.role, apps: u.apps || [] };
}

function getToken(req) {
  const header = req.headers.cookie;
  if (header) {
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      if (k === SESSION_COOKIE) return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7);
  if (req.query && req.query.token) return String(req.query.token);
  return null;
}

function requireAuth(req, res, next) {
  const token = getToken(req);
  const session = token && sessions[token];
  const user = session && registry.users.find((u) => u.id === session.userId);
  if (!user) return res.status(401).json({ message: 'Нужно войти в хаб' });
  req.user = user;
  req.token = token;
  next();
}

function setSessionCookie(req, res, token, remember) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  // В iframe-превью куки «сторонние»: нужен SameSite=None + Partitioned (CHIPS),
  // иначе браузер их не сохранит. На обычном (http) домене хватает Lax.
  let cookie = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly`;
  cookie += isHttps ? '; Secure; SameSite=None; Partitioned' : '; SameSite=Lax';
  if (remember) cookie += `; Max-Age=${REMEMBER_DAYS * 24 * 3600}`;
  res.setHeader('Set-Cookie', cookie);
}

// Простая CSRF-защита для cookie-запросов: если пришёл Origin с чужим host —
// отклоняем. Bearer-запросы (внешние приложения) пропускаем — заголовок
// Authorization нельзя подделать кросс-сайтом. Учитываем x-forwarded-host:
// прокси может подменять Host, а Origin остаётся публичным.
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) return next();
  if (req.headers.authorization) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try {
    if (new URL(origin).host === host) return next();
  } catch { /* кривой Origin — отклоним */ }
  return res.status(403).json({ message: 'Запрос с чужого источника' });
});

// ------------------------------------------------------------------- API ---

app.get('/api/health', (req, res) => res.json({ ok: true, source: registry.source }));

app.get('/api/users', (req, res) => {
  res.json({ users: registry.users.map(publicUser), source: registry.source });
});

app.post('/api/login', (req, res) => {
  const { userId, pin, remember } = req.body || {};
  const user = registry.users.find((u) => u.id === userId);
  if (!user) return res.status(400).json({ message: 'Профиль не найден' });

  const st = authState[user.id];
  if (st && st.lockedUntil && st.lockedUntil > Date.now()) {
    return res.status(429).json({
      message: 'Слишком много попыток. Попроси взрослого помочь 🙂',
      retryAfter: Math.ceil((st.lockedUntil - Date.now()) / 1000),
    });
  }

  if (!user.pin || hash(pin) !== hash(user.pin)) {
    const fails = (st && st.fails ? st.fails : 0) + 1;
    const locked = fails >= MAX_FAILS;
    authState[user.id] = locked
      ? { fails: 0, lockedUntil: Date.now() + LOCK_MS }
      : { fails, lockedUntil: 0 };
    persistAuth();
    const left = MAX_FAILS - fails;
    return res.status(401).json({
      message: locked
        ? 'Слишком много попыток. Попроси взрослого помочь 🙂'
        : `Неверный PIN. Осталось попыток: ${left}`,
      retryAfter: locked ? Math.ceil(LOCK_MS / 1000) : 0,
    });
  }

  delete authState[user.id];
  persistAuth();

  const token = crypto.randomBytes(32).toString('hex');
  sessions[token] = { userId: user.id, createdAt: nowIso(), remember: !!remember };
  persistSessions();
  setSessionCookie(req, res, token, !!remember);

  // Отдаём всё одним ответом: профиль, приложения и последний шаг.
  // Клиент после ввода PIN не делает ни одного лишнего запроса —
  // даже если куки/заголовки порежет прокси, человек попадёт на главную.
  const mine = user.apps && user.apps.length
    ? registry.apps.filter((a) => user.apps.includes(a.id))
    : registry.apps;
  const hub = progress[`${user.id}:_hub`];
  res.json({
    user: publicUser(user),
    token,
    remember: !!remember,
    apps: mine,
    lastApp: (hub && hub.data && hub.data.lastApp) || null,
    source: registry.source,
  });
});

app.post('/api/logout', (req, res) => {
  const token = getToken(req);
  if (token && sessions[token]) { delete sessions[token]; persistSessions(); }
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  const hub = progress[`${req.user.id}:_hub`];
  res.json({ user: publicUser(req.user), lastApp: (hub && hub.data && hub.data.lastApp) || null, source: registry.source });
});

app.get('/api/apps', requireAuth, (req, res) => {
  const mine = req.user.apps && req.user.apps.length
    ? registry.apps.filter((a) => req.user.apps.includes(a.id))
    : registry.apps;
  res.json({ apps: mine, source: registry.source });
});

app.post('/api/visit', requireAuth, (req, res) => {
  const { appId } = req.body || {};
  if (!registry.apps.some((a) => a.id === appId)) return res.status(400).json({ message: 'Неизвестное приложение' });
  const key = `${req.user.id}:_hub`;
  const entry = progress[key] && progress[key].data ? progress[key].data : {};
  entry.lastApp = appId;
  entry.lastVisitAt = nowIso();
  progress[key] = { data: entry, updatedAt: nowIso() };
  persistProgress();
  res.json({ ok: true });
});

// API прогресса для приложений: приложение сохраняет свой JSON-блоб на сервер,
// и он одинаков на всех устройствах пользователя.
app.get('/api/progress/:appId', requireAuth, (req, res) => {
  const entry = progress[`${req.user.id}:${req.params.appId}`];
  res.json({ data: entry ? entry.data : null });
});

app.put('/api/progress/:appId', requireAuth, (req, res) => {
  const { data } = req.body || {};
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return res.status(400).json({ message: 'Ожидался JSON-объект в поле data' });
  }
  progress[`${req.user.id}:${req.params.appId}`] = { data, updatedAt: nowIso() };
  persistProgress();
  res.json({ ok: true });
});

// Редирект для «карточек-ссылок»: приложение открывается с подставленными
// hub_user и hub_token, чтобы приложение узнало профиль.
app.get('/api/open/:appId', requireAuth, (req, res) => {
  const target = registry.apps.find((a) => a.id === req.params.appId);
  if (!target) return res.status(404).send('Приложение не найдено в таблице хаба');
  if (target.mode === 'soon') return res.status(400).send('Это приложение ещё в разработке');
  if (!target.url) return res.status(400).send(`Ссылка ещё не добавлена: открой таблицу хаба, лист «apps», строка «${target.id}», колонка «url»`);
  const sep = target.url.includes('?') ? '&' : '?';
  const url = `${target.url}${sep}hub_user=${encodeURIComponent(req.user.id)}&hub_token=${encodeURIComponent(req.token)}`;
  res.redirect(url);
});

app.post('/api/sync', async (req, res) => {
  await syncRegistry();
  res.json({ source: registry.source, users: registry.users.length, apps: registry.apps.length, fetchedAt: registry.fetchedAt });
});

// ------------------------------------------------------------- статика ----

app.use(express.static(path.join(ROOT, 'public')));

app.use((req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ message: 'Не найдено' });
  res.sendFile(path.join(ROOT, 'public', 'index.html'));
});

// ----------------------------------------------------------------- старт ---

registry = fallbackRegistry();
syncRegistry().catch((e) => console.error('[sync] ошибка синхронизации:', e.message));
setInterval(() => syncRegistry().catch((e) => console.error('[sync] ошибка:', e.message)), config.syncMs || 300_000);

const PORT = process.env.PORT || config.port || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`хаб запущен: http://0.0.0.0:${PORT} (источник данных: ${registry.source})`);
});
