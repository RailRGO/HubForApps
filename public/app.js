'use strict';

/* хаб. — клиентская логика (вход по PIN, главная, встроенные приложения) */

const root = document.getElementById('root');
const toastEl = document.getElementById('toast');

let state = {
  screen: 'boot', // boot | select | pin | home | embed
  me: null,       // текущий пользователь
  users: [],
  apps: [],
  pinUser: null,
  pin: '',
  remember: true,
  lockUntil: 0,
  embedApp: null,
  source: '',
};

// Токен — запасной канал авторизации для случаев, когда браузер не сохраняет
// куки (например, превью в кросс-доменном iframe). Храним аккуратно: доступ к
// localStorage может быть запрещён в сторонних фреймах.
const storage = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
let authToken = storage.get('hub_token') || '';

let toastTimer = null;
let shakeTimer = null;
let lockInterval = null;

// ------------------------------------------------------------- утилиты ---

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
    // Дублируем токен в query: некоторые прокси вырезают заголовки,
    // а параметры запроса доходят всегда. Сервер принимает и то, и то.
    path += (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(authToken);
  }
  const res = await fetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || 'Что-то пошло не так');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  requestAnimationFrame(() => toastEl.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('show');
    setTimeout(() => { toastEl.hidden = true; }, 320);
  }, 2800);
}

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return ['Доброй ночи', '🌙'];
  if (h < 12) return ['Доброе утро', '☀️'];
  if (h < 18) return ['Добрый день', '🌤️'];
  return ['Добрый вечер', '🌆'];
}

function avatar(user, size) {
  return `<div class="avatar color-${esc(user.color)}" style="--size:${size}px"><span>${esc(user.emoji)}</span></div>`;
}

// -------------------------------------------------------------- экраны ---

function bootHtml() {
  return `<section class="screen login"><div class="glass placeholder" style="min-height:200px;width:min(420px,100%)">
    <div class="ph-emoji">🧩</div><h2>Загружаем хаб…</h2></div></section>`;
}

function selectHtml() {
  const cards = state.users.map((u) => `
    <button class="user-card" data-action="pick-user" data-id="${esc(u.id)}" title="Войти как ${esc(u.name)}">
      ${avatar(u, 64)}
      <span class="user-name">${esc(u.name)}</span>
      <span class="user-hint">${u.role === 'child' ? 'вход по PIN ✨' : 'вход по PIN'}</span>
    </button>`).join('');
  return `
  <section class="screen login">
    <div class="login-head">
      <div class="logo">хаб<span class="logo-dot">.</span></div>
      <h1>Кто сегодня занимается?</h1>
      <p class="sub">Выбери свой профиль и введи PIN-код</p>
    </div>
    <div class="users-grid glass">${cards}</div>
    <p class="login-hint">Профили и PIN-коды настраиваются в нашей Google-таблице.<br>Прогресс сохраняется на всех устройствах 🌍</p>
  </section>`;
}

function pinHtml() {
  const u = state.pinUser;
  const locked = Date.now() < state.lockUntil;
  const dots = [0, 1, 2, 3].map((i) => `<span class="dot ${i < state.pin.length ? 'on' : ''}"></span>`).join('');
  const keys = ['1','2','3','4','5','6','7','8','9','_','0','del'].map((k) => {
    if (k === '_') return '<span class="key invisible" aria-hidden="true"></span>';
    if (k === 'del') return `<button class="key" data-action="key" data-k="del" ${locked ? 'disabled' : ''} aria-label="Стереть">⌫</button>`;
    return `<button class="key" data-action="key" data-k="${k}" ${locked ? 'disabled' : ''}>${k}</button>`;
  }).join('');
  return `
  <section class="screen pin-screen">
    <button class="back-link" data-action="back-to-select">← Выбрать другой профиль</button>
    <div class="pin-card glass" id="pinCard">
      ${avatar(u, 84)}
      <h2>Привет, ${esc(u.name)}!</h2>
      <p class="sub">Введи свой PIN-код</p>
      <div class="pin-dots">${dots}</div>
      <div class="pin-error" aria-live="polite"></div>
      <div class="keypad">${keys}</div>
      <label class="remember">
        <input type="checkbox" data-action="toggle-remember" ${state.remember ? 'checked' : ''}>
        Запомнить меня на этом устройстве
      </label>
    </div>
  </section>`;
}

function appCard(app) {
  const badge = app.mode === 'soon'
    ? '<span class="badge">Скоро</span>'
    : app.mode === 'embed'
      ? '<span class="badge accent">Встроено в хаб</span>'
      : '<span class="badge">Откроется по ссылке ↗</span>';
  return `
  <button class="app-card glass mode-${esc(app.mode)}" data-action="open-app" data-id="${esc(app.id)}">
    <div class="app-tile color-${esc(app.gradient)}"><span>${esc(app.emoji)}</span></div>
    <div>
      <div class="app-name">${esc(app.name)}</div>
      <div class="app-desc">${esc(app.description)}</div>
    </div>
    <div class="app-foot">
      ${badge}
      <span class="app-arrow">${app.mode === 'soon' ? '🌙' : '→'}</span>
    </div>
  </button>`;
}

function homeHtml() {
  const [phrase, sun] = greeting();
  const lastApp = (state.me && state.me.lastApp) ? state.apps.find((a) => a.id === state.me.lastApp) : null;
  const continueCard = lastApp && lastApp.mode !== 'soon' ? `
    <button class="continue-card glass" data-action="open-app" data-id="${esc(lastApp.id)}">
      <div class="app-tile color-${esc(lastApp.gradient)}" style="width:46px;height:46px;border-radius:14px;font-size:22px"><span>${esc(lastApp.emoji)}</span></div>
      <div>
        <div class="cont-title">Продолжить</div>
        <div class="cont-name">${esc(lastApp.name)}</div>
      </div>
      <span class="cont-arrow">→</span>
    </button>` : '';
  return `
  <section class="screen home">
    <header class="topbar glass">
      <div class="logo">хаб<span class="logo-dot">.</span></div>
      <div class="topbar-right">
        ${avatar(state.me, 36)}
        <span class="topbar-name">${esc(state.me.name)}</span>
        <button class="btn ghost small" data-action="logout">Сменить профиль</button>
      </div>
    </header>
    <div class="home-body">
      <h1 class="greet">${phrase}, ${esc(state.me.name)}! <span class="greet-sun">${sun}</span></h1>
      <p class="sub">Маленькие шаги каждый день — всё в одном месте. Прогресс сохранится на всех устройствах.</p>
      ${continueCard}
      <h3 class="section-title">Твои приложения</h3>
      <div class="apps-grid">${state.apps.map(appCard).join('')}</div>
      <p class="home-foot">Добавить приложение или участника можно в нашей Google-таблице — хаб сам всё подхватит 🧩</p>
    </div>
  </section>`;
}

function embedHtml() {
  const a = state.embedApp;
  let src = a.url || '';
  // Встроенное приложение — на другом домене, куки хаба ему не видны,
  // поэтому передаём личность так же, как для link-приложений.
  if (src && authToken && state.me) {
    const sep = src.includes('?') ? '&' : '?';
    src += `${sep}hub_user=${encodeURIComponent(state.me.id)}&hub_token=${encodeURIComponent(authToken)}`;
  }
  const content = src
    ? `<iframe class="app-frame" src="${esc(src)}" allow="autoplay; fullscreen; midi; microphone; camera" allowfullscreen referrerpolicy="no-referrer-when-downgrade"></iframe>`
    : `<div class="app-frame placeholder glass">
         <div class="ph-emoji">🔌</div>
         <h2>«${esc(a.name)}» пока не подключён</h2>
         <ol class="ph-steps">
           <li>Открой Google-таблицу хаба, лист <b>apps</b></li>
           <li>Вставь ссылку на приложение в колонку <b>url</b> (строка «<b>${esc(a.id)}</b>»)</li>
           <li>Хаб сам подхватит ссылку — до 5 минут, либо перезапусти сервер</li>
         </ol>
       </div>`;
  return `
  <section class="screen embed">
    <header class="topbar glass">
      <button class="btn ghost small" data-action="back-home">← В хаб</button>
      <div class="embed-title"><span class="embed-emoji">${esc(a.emoji)}</span> ${esc(a.name)}</div>
      <div class="topbar-right">
        ${avatar(state.me, 34)}
        <button class="btn ghost small" data-action="logout">Сменить</button>
      </div>
    </header>
    ${content}
  </section>`;
}

function render() {
  clearInterval(lockInterval);
  switch (state.screen) {
    case 'boot':   root.innerHTML = bootHtml(); break;
    case 'select': root.innerHTML = selectHtml(); break;
    case 'pin':
      root.innerHTML = pinHtml();
      if (Date.now() < state.lockUntil) startLockCountdown();
      break;
    case 'home':  root.innerHTML = homeHtml(); break;
    case 'embed': root.innerHTML = embedHtml(); break;
  }
}

// Точечные обновления PIN-экрана — без перерисовки всего DOM,
// чтобы не мигал скроллбар и не переигрывалась анимация.
function updatePinDots() {
  root.querySelectorAll('.pin-dots .dot').forEach((el, i) => {
    el.classList.toggle('on', i < state.pin.length);
  });
}

function setPinError(msg) {
  const el = root.querySelector('.pin-error');
  if (el) el.textContent = msg;
}

function shakePinCard() {
  const card = root.querySelector('#pinCard');
  if (!card) return;
  card.classList.add('shake');
  clearTimeout(shakeTimer);
  shakeTimer = setTimeout(() => card.classList.remove('shake'), 450);
}

function startLockCountdown() {
  lockInterval = setInterval(() => {
    const left = Math.ceil((state.lockUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(lockInterval);
      state.lockUntil = 0;
      setPinError('');
      root.querySelectorAll('.key').forEach((k) => { k.disabled = false; });
      return;
    }
    const el = root.querySelector('.pin-error');
    if (el) el.textContent = `Подожди ${left} с…`;
  }, 500);
}

// ------------------------------------------------------------- действия --

function goSelect() {
  state.screen = 'select';
  state.pin = '';
  state.pinUser = null;
  state.embedApp = null;
  render();
}

function pickUser(id) {
  const u = state.users.find((x) => x.id === id);
  if (!u) return;
  state.pinUser = u;
  state.pin = '';
  state.screen = 'pin';
  render();
}

function pushDigit(d) {
  if (Date.now() < state.lockUntil) return;
  if (state.pin.length >= 4) return;
  state.pin += d;
  setPinError('');
  updatePinDots();
  if (state.pin.length === 4) submitPin();
}

function backspace() {
  if (!state.pin) return;
  state.pin = state.pin.slice(0, -1);
  updatePinDots();
}

async function submitPin() {
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: { userId: state.pinUser.id, pin: state.pin, remember: state.remember },
    });
    authToken = data.token || '';
    storage.set('hub_token', authToken);
    // В ответе логина уже всё: профиль, приложения, последний шаг.
    state.me = Object.assign({}, data.user, { lastApp: data.lastApp ?? null });
    state.apps = data.apps || [];
    state.source = data.source || '';
    state.screen = 'home';
    render();
  } catch (e) {
    console.error('ошибка входа:', e.status, e.message, e.data);
    state.pin = '';
    updatePinDots();
    if (e.status === 429 || (e.data && e.data.retryAfter > 0)) {
      state.lockUntil = Date.now() + (e.data.retryAfter || 60) * 1000;
      render(); // перерисовать с заблокированными клавишами и таймером
      return;
    }
    setPinError(e.status ? `${e.message} · код ${e.status}` : (e.message || 'Неверный PIN'));
    shakePinCard();
  }
}

async function loadAppsAndMe() {
  const appsRes = await api('/api/apps');
  state.apps = appsRes.apps;
  state.source = appsRes.source;
  const meRes = await api('/api/me');
  state.me.lastApp = meRes.lastApp;
}

function openApp(id) {
  const app = state.apps.find((a) => a.id === id);
  if (!app) return;
  if (app.mode === 'soon') {
    toast(`«${app.name}» ещё в работе 🙂`);
    return;
  }
  api('/api/visit', { method: 'POST', body: { appId: app.id } })
    .then(() => { state.me.lastApp = app.id; })
    .catch(() => {});
  if (app.mode === 'embed') {
    state.embedApp = app;
    state.screen = 'embed';
    render();
  } else {
    if (!app.url) {
      toast('Ссылка ещё не добавлена — открой таблицу хаба, лист «apps»');
      return;
    }
    window.location.href = `/api/open/${encodeURIComponent(app.id)}`;
  }
}

async function logout() {
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  authToken = '';
  storage.del('hub_token');
  state.me = null;
  state.apps = [];
  state.embedApp = null;
  state.remember = true;
  if (!state.users.length) {
    try { state.users = (await api('/api/users')).users; } catch {}
  }
  goSelect();
}

// ----------------------------------------------------------- обработчики -

root.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  switch (el.dataset.action) {
    case 'pick-user': pickUser(el.dataset.id); break;
    case 'back-to-select': goSelect(); break;
    case 'key':
      if (el.dataset.k === 'del') backspace();
      else pushDigit(el.dataset.k);
      break;
    case 'toggle-remember': state.remember = el.checked; break;
    case 'open-app': openApp(el.dataset.id); break;
    case 'back-home':
      state.embedApp = null;
      state.screen = 'home';
      loadAppsAndMe().then(render).catch(() => render());
      break;
    case 'logout': logout(); break;
  }
});

document.addEventListener('keydown', (e) => {
  if (state.screen !== 'pin') return;
  if (/^[0-9]$/.test(e.key)) pushDigit(e.key);
  else if (e.key === 'Backspace') backspace();
});

// ---------------------------------------------------------------- старт --

(async function boot() {
  try {
    const me = await api('/api/me');
    // Если сессия живёт в куках — сервер обменяет её на токен: он нужен
    // встроенным приложениям (iframe) и внешним вкладкам.
    if (me.token) { authToken = me.token; storage.set('hub_token', authToken); }
    state.me = Object.assign(me.user, { lastApp: me.lastApp });
    await loadAppsAndMe();
    state.screen = 'home';
    render();
    return;
  } catch {
    // куки нет/не сработала — если есть сохранённый токен, он уже в заголовке;
    // иначе показываем выбор профиля
    if (authToken) storage.del('hub_token');
    authToken = '';
  }
  try {
    state.users = (await api('/api/users')).users;
  } catch {
    toast('Сервер недоступен — попробуй обновить страницу');
  }
  state.screen = 'select';
  render();
})();
