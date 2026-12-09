/**
 * HubForApps — семейный хаб приложений.
 *
 * Cloudflare Worker:
 *  - статика хаба отдаётся из public/ через Assets;
 *  - весь /api/* обслуживает Durable Object «Hub» (SQLite-хранилище):
 *    сессии, попытки входа, прогресс приложений, кэш реестра;
 *  - реестр (users/apps) тянется из Google-таблицы (gviz CSV) при холодном
 *    старте и по крону каждые 5 минут; если таблица недоступна —
 *    используется кэш или вшитый снимок config/users.snapshot.json;
 *  - вход: профиль + 4-значный PIN, блокировка после 5 неверных попыток;
 *  - API совместим с прежним Node-сервером: клиент public/app.js не менялся.
 */

import snapshot from './config/users.snapshot.json';
import { DurableObject } from 'cloudflare:workers';

const SESSION_COOKIE = 'hub_session';
const REMEMBER_DAYS = 90;
const REMEMBER_TTL = REMEMBER_DAYS * 24 * 3600 * 1000; // «запомнить меня»
const SHORT_TTL = 12 * 3600 * 1000;                    // сессия без запоминания
const AUTH_TTL = 10 * 60 * 1000;                       // счётчик неверных PIN
const MAX_FAILS = 5;
const LOCK_MS = 60_000;
const SYNC_MS = 5 * 60_000;

// ------------------------------------------------------------- утилиты ---

const truthy = (v) => ['true', '1', 'yes', 'да'].includes(String(v ?? '').trim().toLowerCase());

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

function publicUser(u) {
  return { id: u.id, name: u.name, emoji: u.emoji, color: u.color, role: u.role, apps: u.apps || [] };
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });

const text = (msg, status = 400) =>
  new Response(msg, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newToken() {
  return (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '');
}

function getToken(request, url) {
  const auth = request.headers.get('Authorization');
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7);
  const t = url.searchParams.get('token');
  if (t) return t;
  const cookie = request.headers.get('Cookie') || '';
  for (const part of cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

/** Откуда пришёл токен: важно для /api/me (куки-сессию можно обменять на токен). */
function getTokenWithSource(request, url) {
  const auth = request.headers.get('Authorization');
  if (auth && auth.startsWith('Bearer ')) return { token: auth.slice(7), via: 'bearer' };
  const t = url.searchParams.get('token');
  if (t) return { token: t, via: 'query' };
  const token = getToken(request, url);
  return token ? { token, via: 'cookie' } : null;
}

/** CORS для приложений семьи на других доменах (workers.dev и т.п.). */
function corsHeaders(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function isSecure(request, url) {
  return url.protocol === 'https:' || String(request.headers.get('x-forwarded-proto') || '').includes('https');
}

function sessionCookie(token, remember, secure) {
  let c = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`;
  if (secure) c += '; Secure';
  if (remember) c += `; Max-Age=${REMEMBER_DAYS * 24 * 3600}`;
  return c;
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

async function fetchTab(sheetId, tab) {
  const url =
    `https://docs.google.com/spreadsheets/d/${sheetId}` +
    `/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tab)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const t = await res.text();
  if (t.trimStart().startsWith('<')) throw new Error('таблица не публично доступна (пришёл HTML)');
  return rowsToObjects(parseCSV(t));
}

/** Лёгкая CSRF-защита для cookie-запросов; токен-запросы (Bearer/query) не трогаем. */
function checkCsrf(request, url) {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) return true;
  if (request.headers.get('Authorization')) return true;
  if (url && url.searchParams.get('token')) return true; // sendBeacon не умеет заголовки
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || new URL(request.url).host;
    if (new URL(origin).host === host) return true;
  } catch { /* кривой Origin — отклоним */ }
  return false;
}

// ---------------------------------------------------- Durable Object ----

export class Hub extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.state = state;
    this.sql = state.storage.sql; // SQLite-хранилище DO
    this.env = env;
    this.ready = false;
    this.regCache = null;
  }

  ensureSchema() {
    if (this.ready) return;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires INTEGER NOT NULL DEFAULT 0)'
    );
    this.ready = true;
  }

  getRaw(k) {
    for (const row of this.sql.exec(
      'SELECT v FROM kv WHERE k = ?1 AND (expires = 0 OR expires > ?2)', k, Date.now()
    )) return row.v;
    return null;
  }

  jget(k) {
    const raw = this.getRaw(k);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  putRaw(k, v, ttlMs = 0) {
    const expires = ttlMs ? Date.now() + ttlMs : 0;
    this.sql.exec(
      'INSERT INTO kv (k, v, expires) VALUES (?1, ?2, ?3) ' +
      'ON CONFLICT(k) DO UPDATE SET v = ?2, expires = ?3',
      k, v, expires
    );
  }

  jput(k, obj, ttlMs = 0) { this.putRaw(k, JSON.stringify(obj), ttlMs); }

  del(k) { this.sql.exec('DELETE FROM kv WHERE k = ?1', k); }

  /** Реестр пользователей и приложений: кэш в памяти → кэш в SQLite → живая таблица → снимок. */
  async registry(env, opts = {}) {
    const force = !!opts.force;
    if (!force && this.regCache && Date.now() - this.regCache.at < SYNC_MS) return this.regCache;

    const kvReg = await this.jget('reg');
    if (!force && kvReg && kvReg.fetchedAt && Date.now() - new Date(kvReg.fetchedAt).getTime() < SYNC_MS) {
      this.regCache = { ...kvReg, source: 'sheet', at: Date.now() };
      return this.regCache;
    }

    try {
      const [usersRaw, appsRaw] = await Promise.all([
        fetchTab(env.SPREADSHEET_ID, 'users'),
        fetchTab(env.SPREADSHEET_ID, 'apps'),
      ]);
      const users = normalizeUsers(usersRaw);
      const apps = normalizeApps(appsRaw);
      if (!users.length || !apps.length) throw new Error('таблица пуста');
      const reg = { users, apps, fetchedAt: new Date().toISOString() };
      this.jput('reg', reg);
      this.regCache = { ...reg, source: 'sheet', at: Date.now() };
    } catch (e) {
      console.warn('[registry] живая таблица недоступна:', e && e.message);
      const reg = kvReg || snapshot;
      this.regCache = {
        users: reg.users || [],
        apps: reg.apps || [],
        fetchedAt: reg.fetchedAt || null,
        source: kvReg ? 'cache' : 'snapshot',
        at: Date.now(),
      };
    }
    return this.regCache;
  }

  async auth(request, url) {
    const src = getTokenWithSource(request, url);
    if (!src || !src.token) return null;
    const sess = await this.jget('sess:' + src.token);
    if (!sess) return null;
    const reg = await this.registry(this.env);
    const user = reg.users.find((u) => u.id === sess.userId);
    if (!user) return null;
    return { token: src.token, via: src.via, user, reg };
  }

  async login(request, env, url) {
    const body = await readJson(request);
    const reg = await this.registry(env);
    const user = reg.users.find((u) => u.id === body.userId);
    if (!user) return json({ message: 'Профиль не найден' }, 400);

    const st = (await this.jget('auth:' + user.id)) || { fails: 0, lockedUntil: 0 };
    if (st.lockedUntil && st.lockedUntil > Date.now()) {
      return json({
        message: 'Слишком много попыток. Попроси взрослого помочь 🙂',
        retryAfter: Math.ceil((st.lockedUntil - Date.now()) / 1000),
      }, 429);
    }

    const h = (v) => sha256hex(String(v ?? '') + (env.SALT || ''));
    if (!user.pin || (await h(body.pin)) !== (await h(user.pin))) {
      const fails = (st.fails || 0) + 1;
      if (fails >= MAX_FAILS) {
        this.jput('auth:' + user.id, { fails: 0, lockedUntil: Date.now() + LOCK_MS }, AUTH_TTL);
        return json({
          message: 'Слишком много попыток. Попроси взрослого помочь 🙂',
          retryAfter: Math.ceil(LOCK_MS / 1000),
        }, 429);
      }
      this.jput('auth:' + user.id, { fails, lockedUntil: 0 }, AUTH_TTL);
      return json({ message: `Неверный PIN. Осталось попыток: ${MAX_FAILS - fails}`, retryAfter: 0 }, 401);
    }

    this.del('auth:' + user.id);
    const token = newToken();
    const remember = !!body.remember;
    this.jput('sess:' + token, { userId: user.id, createdAt: new Date().toISOString(), remember },
      remember ? REMEMBER_TTL : SHORT_TTL);

    // Отдаём всё одним ответом: после ввода PIN клиент больше ничего не запрашивает.
    const mine = user.apps && user.apps.length ? reg.apps.filter((a) => user.apps.includes(a.id)) : reg.apps;
    const hub = await this.jget(`prog:${user.id}:_hub`);
    return json({
      user: publicUser(user),
      token,
      remember,
      apps: mine,
      lastApp: (hub && hub.data && hub.data.lastApp) || null,
      source: reg.source,
    }, 200, { 'Set-Cookie': sessionCookie(token, remember, isSecure(request, url)) });
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const path = url.pathname;
    const env = this.env;

    // Изредка подчищаем протухшие записи (сессии, счётчики попыток).
    if (Math.random() < 0.05) {
      this.sql.exec('DELETE FROM kv WHERE expires > 0 AND expires < ?1', Date.now());
    }

    try {
      if (!checkCsrf(request, url)) return json({ message: 'Запрос с чужого источника' }, 403);

      if (path === '/api/health' && request.method === 'GET') {
        const reg = await this.registry(env);
        return json({ ok: true, source: reg.source, users: reg.users.length, apps: reg.apps.length });
      }

      if (path === '/api/users' && request.method === 'GET') {
        const reg = await this.registry(env);
        return json({ users: reg.users.map(publicUser), source: reg.source });
      }

      if (path === '/api/login' && request.method === 'POST') return this.login(request, env, url);

      if (path === '/api/logout' && request.method === 'POST') {
        const token = getToken(request, url);
        if (token) this.del('sess:' + token);
        return json({ ok: true }, 200, {
          'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        });
      }

      const ctx = await this.auth(request, url);
      if (!ctx) return json({ message: 'Нужно войти в хаб' }, 401);
      const { user, reg, token } = ctx;

      if (path === '/api/me' && request.method === 'GET') {
        const hub = await this.jget(`prog:${user.id}:_hub`);
        return json({
          user: publicUser(user),
          lastApp: (hub && hub.data && hub.data.lastApp) || null,
          source: reg.source,
          // Куки-сессию (тот же origin) можно обменять на токен — его забирает
          // hub-client.js для встроенных приложений и внешних вкладок.
          ...(ctx.via === 'cookie' ? { token } : {}),
        });
      }

      if (path === '/api/apps' && request.method === 'GET') {
        const mine = user.apps && user.apps.length ? reg.apps.filter((a) => user.apps.includes(a.id)) : reg.apps;
        return json({ apps: mine, source: reg.source });
      }

      if (path === '/api/visit' && request.method === 'POST') {
        const body = await readJson(request);
        if (!reg.apps.some((a) => a.id === body.appId)) return json({ message: 'Неизвестное приложение' }, 400);
        const hub = (await this.jget(`prog:${user.id}:_hub`)) || {};
        this.jput(`prog:${user.id}:_hub`, {
          data: { ...(hub.data || {}), lastApp: body.appId, lastVisitAt: new Date().toISOString() },
        });
        return json({ ok: true });
      }

      if (path.startsWith('/api/progress/')) {
        const appId = decodeURIComponent(path.split('/')[3] || '');
        if (request.method === 'GET') {
          const e = await this.jget(`prog:${user.id}:${appId}`);
          return json({ data: e ? e.data : null });
        }
        if (request.method === 'PUT' || request.method === 'POST') { // POST — для navigator.sendBeacon
          const body = await readJson(request);
          const d = body && body.data;
          if (typeof d !== 'object' || d === null || Array.isArray(d)) {
            return json({ message: 'Ожидался JSON-объект в поле data' }, 400);
          }
          this.jput(`prog:${user.id}:${appId}`, { data: d, updatedAt: new Date().toISOString() });
          return json({ ok: true });
        }
      }

      if (path.startsWith('/api/open/') && request.method === 'GET') {
        const appId = decodeURIComponent(path.split('/')[3] || '');
        const target = reg.apps.find((a) => a.id === appId);
        if (!target) return text('Приложение не найдено в таблице хаба', 404);
        if (target.mode === 'soon') return text('Это приложение ещё в разработке', 400);
        if (!target.url) {
          return text(`Ссылка ещё не добавлена: открой таблицу хаба, лист «apps», строка «${appId}», колонка «url»`);
        }
        const sep = target.url.includes('?') ? '&' : '?';
        const loc = `${target.url}${sep}hub_user=${encodeURIComponent(user.id)}&hub_token=${encodeURIComponent(token)}`;
        return new Response(null, { status: 302, headers: { Location: loc } });
      }

      if (path === '/api/sync' && request.method === 'POST') {
        const r = await this.registry(env, { force: true });
        return json({ source: r.source, users: r.users.length, apps: r.apps.length, fetchedAt: r.fetchedAt });
      }

      return json({ message: 'Не найдено' }, 404);
    } catch (e) {
      console.error('[api]', path, e);
      return json({ message: 'Ошибка сервера: ' + (e && e.message ? e.message : String(e)) }, 500);
    }
  }
}

// ------------------------------------------------------------- воркер ---

// Все запросы идут в один DO-инстанс «singleton»: для семьи этого достаточно,
// зато состояние полностью консистентно (счётчики PIN, сессии, прогресс).
function hubFetch(env, request) {
  const id = env.HUB.idFromName('singleton');
  return env.HUB.get(id).fetch(request);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) {
        const cors = corsHeaders(request);
        // Preflight от приложений на других доменах (испанский, пианино, …)
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
        if (!env.HUB) return json({ message: 'Durable Object не привязан' }, 500, cors);
        const resp = await hubFetch(env, request);
        // Заголовки DO-ответа иммутабельны — собираем новый Response с CORS.
        const h = new Headers(resp.headers);
        for (const [k, v] of Object.entries(cors)) h.set(k, v);
        return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
      }
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return text('Статика не настроена: в wrangler.toml должен быть блок [assets]', 500);
    } catch (e) {
      return json({ message: 'Ошибка: ' + (e && e.message ? e.message : String(e)) }, 500);
    }
  },

  // Крон каждые 5 минут: освежает реестр из Google-таблицы.
  async scheduled(controller, env, ctx) {
    if (!env.HUB) return;
    ctx.waitUntil(
      hubFetch(env, new Request('https://hub.local/api/sync', { method: 'POST' })).catch(() => {})
    );
  },
};
