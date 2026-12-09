/**
 * hub-client.js — маленький SDK для приложений семьи (рута, ладно, будущие).
 *
 * Что делает:
 *  - узнаёт, кто вошёл: читает hub_user / hub_token из URL (хаб передаёт их
 *    и в link-режиме, и в iframe), запоминает в localStorage;
 *  - даёт profile(), getProgress(), saveProgress(), autosave(), saveOnExit();
 *  - весь прогресс уходит в хаб (Durable Object) → работает на всех
 *    устройствах; локальное зеркало в localStorage — мгновенная загрузка и
 *    офлайн-режим;
 *  - подставляет токен сам (Authorization Bearer + ?token=), сам чистит URL,
 *    чтобы токен не остался в адресной строке.
 *
 * Подключение (в приложении):
 *   1. скопируй этот файл к себе:  /hub-client.js
 *   2. перед ним укажи адрес хаба (обязательно, если файл скопирован):
 *        <script>window.HUB_URL = 'https://hubforapps.имя.workers.dev';</script>
 *   3. затем:
 *        <script src="hub-client.js"></script>
 *        const hub = HubClient.init('spanish'); // appId из листа apps таблицы
 *
 * Если файл ОТДАЁТСЯ самим хабом (лежит рядом со страницей хаба), адрес
 * определится автоматически — window.HUB_URL не нужен.
 */
(function (global) {
  'use strict';

  const LS_URL = 'hub_url';
  const LS_TOKEN = 'hub_token';
  const LS_USER = 'hub_user';
  const LS_PROFILE = 'hub_profile';
  const LS_PREFIX = 'hub_progress_';

  function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function lsSet(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }

  function detectHubUrl() {
    if (global.HUB_URL) return String(global.HUB_URL).replace(/\/+$/, '');
    // Если страницу открыли из хаба (iframe) — адрес хаба в document.referrer.
    try {
      if (document.referrer) {
        const o = new URL(document.referrer).origin;
        if (o && o !== location.origin) return o;
      }
    } catch {}
    const saved = lsGet(LS_URL);
    if (saved) return saved;
    // Файл отдаётся самим хабом? Тогда API на том же origin.
    try {
      const here = new URL(document.currentScript && document.currentScript.src || location.href);
      if (/workers\.dev$|\/hub-client\.js$/.test(here.pathname + here.hostname) === false) return here.origin;
    } catch {}
    return '';
  }

  let hubUrl = detectHubUrl();
  if (hubUrl) lsSet(LS_URL, hubUrl);

  // Личность пользователя: из URL (хаб подставил) или из памяти.
  const params = new URLSearchParams(location.search);
  let token = params.get('hub_token') || lsGet(LS_TOKEN) || '';
  let userId = params.get('hub_user') || lsGet(LS_USER) || '';
  if (token) lsSet(LS_TOKEN, token);
  if (userId) lsSet(LS_USER, userId);

  // Убираем токен из адресной строки — чтобы не остался в истории и шаринге.
  if (params.has('hub_token')) {
    try {
      const u = new URL(location.href);
      u.searchParams.delete('hub_token');
      u.searchParams.delete('hub_user');
      history.replaceState({}, '', u.toString());
    } catch {}
  }

  async function api(path, opts = {}) {
    if (!hubUrl) throw new Error('Не определён адрес хаба: задай window.HUB_URL перед hub-client.js');
    const headers = Object.assign({}, opts.headers);
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const q = token ? (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token) : '';
    const res = await fetch(hubUrl + path + q, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || 'HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** Кто вошёл: { id, name, emoji, color, role, lastApp }. Кэшируется мгновенно, обновляется с сервера. */
  async function profile(force) {
    if (!force) {
      const cached = lsGet(LS_PROFILE);
      if (cached) { try { return JSON.parse(cached); } catch {} }
    }
    const me = await api('/api/me');
    const p = Object.assign({}, me.user, { lastApp: me.lastApp });
    lsSet(LS_PROFILE, JSON.stringify(p));
    if (me.token) { token = me.token; lsSet(LS_TOKEN, token); }
    if (p.id) { userId = p.id; lsSet(LS_USER, userId); }
    return p;
  }

  /** Прогресс приложения: сначала отдаёт локальное зеркало (мгновенно), затем подтверждает с сервера. */
  async function getProgress(appId) {
    let cached = null;
    try { cached = JSON.parse(lsGet(LS_PREFIX + appId) || 'null'); } catch {}
    try {
      const { data } = await api('/api/progress/' + encodeURIComponent(appId));
      if (data) {
        lsSet(LS_PREFIX + appId, JSON.stringify(data));
        return data;
      }
    } catch (e) {
      if (!cached && e.status === 401) throw e; // не вошёл — пусть приложение покажет вход
      // сеть недоступна — работаем офлайн на локальном зеркале
    }
    return cached;
  }

  /** Сохранить прогресс (сервер — источник истины, localStorage — зеркало). */
  async function saveProgress(appId, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('saveProgress: нужен JSON-объект');
    }
    const blob = Object.assign({}, data, { updatedAt: new Date().toISOString() });
    lsSet(LS_PREFIX + appId, JSON.stringify(blob));
    await api('/api/progress/' + encodeURIComponent(appId), { method: 'PUT', body: { data: blob } });
    return blob;
  }

  /** Частые сохранения с дебаунсом (каждый ответ в тренажёре и т.п.). */
  const timers = {};
  function autosave(appId, getData, delay = 1500) {
    clearTimeout(timers[appId]);
    timers[appId] = setTimeout(() => {
      Promise.resolve(getData())
        .then((d) => saveProgress(appId, d))
        .catch(() => {});
    }, delay);
  }

  /** Гарантированное сохранение при закрытии/переключении вкладки (sendBeacon). */
  function saveOnExit(appId, getData) {
    global.addEventListener('pagehide', () => {
      try {
        const d = getData();
        const blob = Object.assign({}, d, { updatedAt: new Date().toISOString() });
        lsSet(LS_PREFIX + appId, JSON.stringify(blob));
        if (hubUrl && token && navigator.sendBeacon) {
          navigator.sendBeacon(
            hubUrl + '/api/progress/' + encodeURIComponent(appId) + '?token=' + encodeURIComponent(token),
            new Blob([JSON.stringify({ data: blob })], { type: 'application/json' })
          );
        }
      } catch {}
    });
  }

  function returnToHub() { location.href = hubUrl || '/'; }
  function forget() { // «сменить профиль» внутри приложения
    lsSet(LS_TOKEN, null); lsSet(LS_USER, null); lsSet(LS_PROFILE, null);
    token = ''; userId = '';
  }

  global.HubClient = {
    /**
     * @param {string} appId — id приложения из листа apps Google-таблицы хаба
     */
    init(appId) {
      if (!appId) throw new Error('HubClient.init: укажи appId (например "spanish")');
      return {
        appId,
        get hubUrl() { return hubUrl; },
        get userId() { return userId; },
        get isAuthed() { return !!token; },
        api,
        profile,
        getProgress: () => getProgress(appId),
        saveProgress: (data) => saveProgress(appId, data),
        autosave: (getData, delay) => autosave(appId, getData, delay),
        saveOnExit: (getData) => saveOnExit(appId, getData),
        returnToHub,
        forget,
      };
    },
  };
})(window);
