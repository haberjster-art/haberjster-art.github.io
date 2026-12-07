import { firebaseConfig } from './config.js';
import { createStore } from './store.js';

const appEl = document.getElementById('app');
const modalEl = document.getElementById('modal');
const toastEl = document.getElementById('toast');

const S = {
  store: null,
  uid: null,
  gid: null,
  group: undefined, // undefined = loading, null = not found
  isAdmin: false,
  tab: 'events',
  filter: 'active',
  unsubs: [],
  openWho: new Set(),
};

/* ───────────── helpers ───────────── */

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'open') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

const nf = new Intl.NumberFormat('he-IL');
const fmt = (n) => nf.format(Math.round(n || 0));
const fmtOdds = (o) => '\u2066×' + String(+(+o).toFixed(2)) + '\u2069';
const fmtTime = (t) => new Date(t).toLocaleString('he-IL', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
const coin = (n) => `${fmt(n)} 🪙`;
const payout = (b) => Math.round(b.amount * b.odds);

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function rid(n = 20) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((x) => ALPHA[x & 63]).join('');
}
const timeKey = () => Date.now().toString(36) + rid(6);

function toast(msg, ms = 2400) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (toastEl.hidden = true), ms);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('הועתק ✔');
  } catch {
    prompt('העתיקו את הקישור:', text);
  }
}

function errMsg(e) {
  const s = String((e && (e.code || e.message)) || e || '');
  if (/PERMISSION_DENIED|permission/i.test(s)) return 'אין הרשאה לפעולה הזו (אולי ההימורים כבר נסגרו או שהיחסים השתנו)';
  return 'משהו השתבש: ' + s;
}

const params = () => new URLSearchParams(location.hash.slice(1));
const baseUrl = () => location.origin + location.pathname;
const shareLink = (gid) => `${baseUrl()}#g=${gid}`;
const adminLink = (gid, key) => `${baseUrl()}#g=${gid}&k=${key}`;

const LS_GROUPS = 'bets-my-groups';
const LS_KEYS = 'bets-admin-keys';
const readLS = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
function rememberGroup(gid, name) {
  const all = readLS(LS_GROUPS);
  if (all[gid]?.name === name) return;
  all[gid] = { name, at: Date.now() };
  localStorage.setItem(LS_GROUPS, JSON.stringify(all));
}
function saveAdminKey(gid, key) {
  const all = readLS(LS_KEYS);
  all[gid] = key;
  localStorage.setItem(LS_KEYS, JSON.stringify(all));
}
const getAdminKey = (gid) => readLS(LS_KEYS)[gid];

const gpath = (p = '') => `groups/${S.gid}${p ? '/' + p : ''}`;

/* ───────────── computation ───────────── */

function effStatus(ev) {
  if (ev.status === 'open' && ev.closesAt && Date.now() >= ev.closesAt) return 'locked';
  return ev.status;
}
const STATUS_LABEL = {
  open: 'פתוח להימורים',
  locked: 'הזמן נגמר',
  closed: 'ההימורים סגורים',
  resolved: 'הוכרע',
  cancelled: 'בוטל',
};
const sortedOptions = (ev) =>
  Object.entries(ev.options || {}).sort((a, b) => (a[1].order ?? 0) - (b[1].order ?? 0));

function compute(g) {
  const start = Number(g.meta?.startCoins) || 0;
  const members = g.members || {};
  const grants = g.grants || {};
  const eventsRaw = g.events || {};
  const betsRaw = g.bets || {};
  const players = {};
  const ensure = (uid) =>
    (players[uid] ??= {
      uid,
      name: members[uid]?.name || 'שחקן שהוסר',
      member: !!members[uid],
      base: start + (Number(grants[uid]) || 0),
      balance: start + (Number(grants[uid]) || 0),
      pending: 0,
      won: 0,
      wins: 0,
      losses: 0,
    });
  Object.keys(members).forEach(ensure);

  const events = [];
  const myBets = [];
  for (const [eid, ev] of Object.entries(eventsRaw)) {
    const e = { id: eid, ...ev, eff: effStatus(ev), pools: {}, total: 0, bets: [] };
    for (const [oid] of sortedOptions(ev)) e.pools[oid] = { sum: 0, count: 0, people: new Set() };
    const byUser = betsRaw[eid] || {};
    for (const [uid, list] of Object.entries(byUser)) {
      const p = ensure(uid);
      for (const [bid, b] of Object.entries(list || {})) {
        const bet = { ...b, id: bid, uid, eid };
        e.bets.push(bet);
        if (e.pools[b.option]) {
          e.pools[b.option].sum += b.amount;
          e.pools[b.option].people.add(uid);
        }
        e.total += b.amount;
        if (ev.status === 'cancelled') { bet.state = 'refund'; }
        else {
          p.balance -= b.amount;
          if (ev.status === 'resolved') {
            if (b.option === ev.result) {
              bet.state = 'win';
              bet.win = payout(b);
              p.balance += bet.win;
              p.won += bet.win - b.amount;
              p.wins++;
            } else {
              bet.state = 'lose';
              p.losses++;
            }
          } else {
            bet.state = 'pending';
            p.pending += b.amount;
          }
        }
        if (uid === S.uid) myBets.push(bet);
      }
    }
    for (const pool of Object.values(e.pools)) pool.count = pool.people.size;
    e.bets.sort((a, b) => (a.at || 0) - (b.at || 0));
    events.push(e);
  }
  events.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  myBets.sort((a, b) => (b.at || 0) - (a.at || 0));
  return { players, events, myBets, me: players[S.uid] };
}

/* ───────────── boot & routing ───────────── */

async function boot() {
  try {
    S.store = await createStore(firebaseConfig);
  } catch (e) {
    console.error(e);
    appEl.replaceChildren(errorView('לא הצלחתי להתחבר לשרת. בדקו את ההגדרות ב-config.js ואת החיבור לאינטרנט.'));
    return;
  }
  S.uid = S.store.uid;
  window.addEventListener('hashchange', route);
  setInterval(() => {
    // keep deadlines fresh
    if (S.group?.events && Object.values(S.group.events).some((e) => e.status === 'open' && e.closesAt) && modalEl.hidden) render();
  }, 30000);
  route();
}

async function route() {
  S.unsubs.forEach((u) => u());
  S.unsubs = [];
  S.group = undefined;
  S.isAdmin = false;
  closeModal();
  const p = params();
  const gid = p.get('g');
  const key = p.get('k');
  S.gid = gid;
  if (!gid) { renderLanding(); return; }
  appEl.replaceChildren(loadingView());

  if (key) {
    try {
      await S.store.claimAdmin(gid, key);
      saveAdminKey(gid, key);
      toast('נכנסת כמנהל/ת הקבוצה ✔');
    } catch (e) {
      console.warn(e);
      toast('קישור המנהל אינו תקין');
    }
    history.replaceState(null, '', `#g=${gid}`);
  }

  const timer = setTimeout(() => {
    if (S.group === undefined) appEl.replaceChildren(errorView('הטעינה לוקחת יותר מדי זמן. בדקו את החיבור ורעננו את הדף.'));
  }, 10000);
  S.unsubs.push(
    S.store.on(gpath(), (v) => { clearTimeout(timer); S.group = v; render(); },
      (e) => { clearTimeout(timer); console.error(e); appEl.replaceChildren(errorView('אין גישה לקבוצה הזו.')); })
  );
  S.unsubs.push(S.store.on(`admins/${gid}/${S.uid}`, (v) => { S.isAdmin = !!v; render(); }, () => {}));
}

function render() {
  if (!S.gid || S.group === undefined) return;
  const g = S.group;
  if (!g || !g.meta) { appEl.replaceChildren(notFoundView()); return; }
  rememberGroup(S.gid, g.meta.name);
  if (!g.members?.[S.uid]) {
    if (!document.getElementById('join-name')) appEl.replaceChildren(joinView(g));
    return;
  }
  if (S.tab === 'admin' && !S.isAdmin) S.tab = 'events';
  const C = compute(g);
  const views = { events: eventsView, mine: myBetsView, board: boardView, admin: adminView };
  appEl.replaceChildren(topbar(g, C), (views[S.tab] || eventsView)(g, C), tabsBar());

  if (S.isAdmin && sessionStorage.getItem('bets-just-created') === S.gid) {
    sessionStorage.removeItem('bets-just-created');
    openShareModal(g, true);
  }
}

/* ───────────── simple views ───────────── */

const loadingView = () => h('div', { class: 'center-screen' }, h('div', { class: 'spinner' }));

const errorView = (msg) =>
  h('div', { class: 'center-screen' },
    h('div', null,
      h('div', { style: 'font-size:44px' }, '😕'),
      h('p', null, msg),
      h('button', { class: 'btn', onclick: () => location.reload() }, 'רענון')));

const notFoundView = () =>
  h('div', { class: 'center-screen' },
    h('div', null,
      h('div', { style: 'font-size:44px' }, '🔍'),
      h('h2', null, 'הקבוצה לא נמצאה'),
      h('p', { class: 'hint' }, 'ייתכן שהקישור שגוי או שהקבוצה נמחקה.'),
      h('a', { class: 'btn', href: baseUrl() }, 'לדף הבית')));

function demoBanner() {
  if (!S.store?.demo) return null;
  return h('div', { class: 'banner' },
    '🧪 מצב הדגמה: הנתונים נשמרים רק בדפדפן הזה. כל לשונית חדשה = שחקן חדש, ככה אפשר לנסות. ',
    'לשיתוף אמיתי עם חברים צריך לחבר Firebase (הוראות ב-README).');
}

/* ───────────── landing ───────────── */

function renderLanding() {
  const mine = Object.entries(readLS(LS_GROUPS)).sort((a, b) => b[1].at - a[1].at);
  const err = h('div', { class: 'error-text' });
  const name = h('input', { class: 'input', placeholder: 'למשל: המונדיאל של החבר׳ה', maxlength: 40 });
  const myName = h('input', { class: 'input', placeholder: 'איך יקראו לך בקבוצה', maxlength: 30 });
  const coins = h('input', { class: 'input', type: 'number', min: 1, value: 1000, inputmode: 'numeric' });
  const btn = h('button', { class: 'btn primary block' }, 'יצירת קבוצה 🚀');

  btn.onclick = async () => {
    err.textContent = '';
    const n = name.value.trim();
    const me = myName.value.trim();
    const c = Math.floor(Number(coins.value));
    if (!n) return (err.textContent = 'צריך לתת שם לקבוצה');
    if (!me) return (err.textContent = 'צריך שם שלך');
    if (!(c > 0)) return (err.textContent = 'מספר המטבעות צריך להיות חיובי');
    btn.disabled = true;
    const gid = rid(20);
    const key = rid(24);
    try {
      await S.store.update({
        [`secrets/${gid}`]: key,
        [`groups/${gid}/meta`]: { name: n, startCoins: c, creator: S.uid, createdAt: Date.now() },
      });
      await S.store.claimAdmin(gid, key);
      saveAdminKey(gid, key);
      await S.store.set(`groups/${gid}/members/${S.uid}`, { name: me, joinedAt: Date.now() });
      rememberGroup(gid, n);
      sessionStorage.setItem('bets-just-created', gid);
      location.hash = `g=${gid}`;
    } catch (e) {
      console.error(e);
      err.textContent = errMsg(e);
      btn.disabled = false;
    }
  };

  appEl.replaceChildren(
    h('div', { class: 'hero' },
      h('div', { class: 'logo' }, '🎲'),
      h('h1', null, 'הימורון'),
      h('p', null, 'מנחשים מה יקרה, עם מטבעות דמיוניים, רק עם מי שקיבל את הקישור')),
    demoBanner(),
    h('div', { class: 'steps' },
      step(1, 'יוצרים קבוצה ושולחים לחברים את הקישור'),
      step(2, 'מוסיפים אירוע, אפשרויות ויחס לכל אפשרות'),
      step(3, 'כל אחד מהמר במטבעות שלו'),
      step(4, 'מכריזים מה קרה באמת, והזוכים מקבלים לפי היחס')),
    mine.length
      ? h('div', { class: 'panel' }, h('h2', null, 'הקבוצות שלי'),
          mine.map(([gid, g]) => h('a', { class: 'group-link', href: `#g=${gid}` }, h('span', null, g.name), h('span', null, '←'))))
      : null,
    h('div', { class: 'panel' },
      h('h2', null, 'קבוצה חדשה'),
      h('div', { class: 'field' }, h('label', null, 'שם הקבוצה'), name),
      h('div', { class: 'field' }, h('label', null, 'השם שלך'), myName),
      h('div', { class: 'field' }, h('label', null, 'מטבעות התחלה לכל שחקן'), coins),
      err, btn)
  );
}
const step = (n, t) => h('div', { class: 'step' }, h('div', { class: 'num' }, n), h('div', null, t));

/* ───────────── join ───────────── */

function joinView(g) {
  const err = h('div', { class: 'error-text' });
  const input = h('input', { id: 'join-name', class: 'input', placeholder: 'השם שלך', maxlength: 30, autofocus: true });
  const btn = h('button', { class: 'btn primary block' }, 'הצטרפות 🎉');
  const go = async () => {
    const n = input.value.trim();
    if (!n) return (err.textContent = 'צריך לכתוב שם');
    const taken = Object.values(g.members || {}).some((m) => m.name === n);
    if (taken) return (err.textContent = 'השם הזה כבר תפוס בקבוצה, בחרו שם אחר');
    btn.disabled = true;
    try {
      await S.store.set(gpath(`members/${S.uid}`), { name: n, joinedAt: Date.now() });
    } catch (e) {
      err.textContent = errMsg(e);
      btn.disabled = false;
    }
  };
  btn.onclick = go;
  input.onkeydown = (e) => { if (e.key === 'Enter') go(); };
  return h('div', null,
    h('div', { class: 'hero' },
      h('div', { class: 'logo' }, '🎲'),
      h('p', null, 'הוזמנת לקבוצה'),
      h('h1', null, g.meta.name)),
    demoBanner(),
    h('div', { class: 'panel' },
      h('p', { style: 'margin-top:0' }, `כל משתתף מקבל ${coin(g.meta.startCoins)} להתחלה. מהמרים על אירועים, ומי שצודק מקבל לפי היחס.`),
      h('div', { class: 'field' }, h('label', null, 'איך יקראו לך?'), input),
      err, btn));
}

/* ───────────── chrome ───────────── */

function topbar(g, C) {
  return h('div', { class: 'topbar' },
    h('div', null,
      h('div', { class: 'gname' }, g.meta.name),
      h('div', { class: 'me' }, `${C.me?.name || ''}${S.isAdmin ? ' · מנהל/ת' : ''}`)),
    h('div', { class: 'coins', title: 'היתרה שלך' }, '🪙 ', fmt(C.me?.balance)));
}

function tabsBar() {
  const items = [
    ['events', '🎯', 'אירועים'],
    ['mine', '🎟️', 'ההימורים שלי'],
    ['board', '🏆', 'טבלה'],
  ];
  if (S.isAdmin) items.push(['admin', '⚙️', 'ניהול']);
  return h('nav', { class: 'tabs' },
    h('div', { class: 'inner' },
      items.map(([id, ico, label]) =>
        h('button', { class: 'tab' + (S.tab === id ? ' active' : ''), onclick: () => { S.tab = id; render(); window.scrollTo(0, 0); } },
          h('span', { class: 'ico' }, ico), label))));
}

/* ───────────── events ───────────── */

function eventsView(g, C) {
  const active = C.events.filter((e) => ['open', 'locked', 'closed'].includes(e.eff));
  const done = C.events.filter((e) => ['resolved', 'cancelled'].includes(e.eff));
  const list = S.filter === 'active' ? active : done;
  return h('div', null,
    demoBanner(),
    h('div', { class: 'section-head' },
      h('div', { class: 'chips' },
        h('button', { class: 'chip' + (S.filter === 'active' ? ' active' : ''), onclick: () => { S.filter = 'active'; render(); } }, `פעילים (${active.length})`),
        h('button', { class: 'chip' + (S.filter === 'done' ? ' active' : ''), onclick: () => { S.filter = 'done'; render(); } }, `הסתיימו (${done.length})`)),
      S.isAdmin ? h('button', { class: 'btn primary small', onclick: () => openEventForm() }, '+ אירוע חדש') : null),
    list.length
      ? list.map((e) => eventCard(e, g, C))
      : h('div', { class: 'empty' },
          h('div', { class: 'big' }, S.filter === 'active' ? '🗓️' : '📜'),
          S.filter === 'active'
            ? (S.isAdmin ? 'אין עדיין אירועים. לחצו על "+ אירוע חדש" כדי להתחיל!' : 'אין כרגע אירועים פתוחים. המנהל/ת יוסיף בקרוב.')
            : 'עוד אין אירועים שהסתיימו.'));
}

function eventCard(e, g, C) {
  const canBet = e.eff === 'open';
  const myOnEvent = e.bets.filter((b) => b.uid === S.uid);
  const myByOpt = {};
  myOnEvent.forEach((b) => (myByOpt[b.option] = (myByOpt[b.option] || 0) + b.amount));

  let timeInfo = '';
  if (e.eff === 'open' && e.closesAt) timeInfo = `נסגר ${fmtTime(e.closesAt)}`;
  else if (e.eff === 'resolved' && e.resolvedAt) timeInfo = fmtTime(e.resolvedAt);
  else if (e.createdAt) timeInfo = fmtTime(e.createdAt);

  const options = sortedOptions(e).map(([oid, o]) => {
    const pool = e.pools[oid] || { sum: 0, count: 0 };
    const pct = e.total ? Math.round((pool.sum / e.total) * 100) : 0;
    const cls = ['opt'];
    if (canBet) cls.push('clickable');
    if (e.eff === 'resolved') cls.push(oid === e.result ? 'winner' : 'loser');
    return h(canBet ? 'button' : 'div', { class: cls.join(' '), onclick: canBet ? () => openBetModal(e.id, oid) : null },
      h('div', { class: 'bar', style: `width:${pct}%` }),
      h('div', { class: 'label' }, o.label),
      h('div', { class: 'odds' }, fmtOdds(o.odds)),
      h('div', { class: 'sub' },
        pool.count ? `${pool.count === 1 ? 'מהמר אחד' : pool.count + ' מהמרים'} · ${coin(pool.sum)}` : 'עוד אין הימורים',
        myByOpt[oid] ? h('span', { class: 'mine' }, ` · שלך: ${coin(myByOpt[oid])}`) : null));
  });

  let result = null;
  if (myOnEvent.length) {
    const staked = myOnEvent.reduce((s, b) => s + b.amount, 0);
    if (e.eff === 'resolved') {
      const won = myOnEvent.reduce((s, b) => s + (b.win || 0), 0);
      const net = won - staked;
      result = net > 0
        ? h('div', { class: 'result-line win' }, `🎉 זכית! קיבלת ${coin(won)} (רווח ${fmt(net)}+)`)
        : won > 0
          ? h('div', { class: 'result-line neutral' }, `קיבלת ${coin(won)} על השקעה של ${coin(staked)}`)
          : h('div', { class: 'result-line lose' }, `הפסדת ${coin(staked)} 😬`);
    } else if (e.eff === 'cancelled') {
      result = h('div', { class: 'result-line neutral' }, `האירוע בוטל, הוחזרו לך ${coin(staked)}`);
    } else {
      const potential = myOnEvent.map((b) => `${coin(payout(b))} אם "${e.options?.[b.option]?.label ?? '?'}"`);
      result = h('div', { class: 'result-line pending' }, `הימרת ${coin(staked)} · זכייה אפשרית: ${potential.join(' / ')}`);
    }
  }

  const who = e.bets.length
    ? h('details', {
        class: 'who', open: S.openWho.has(e.id),
        ontoggle: (ev) => (ev.target.open ? S.openWho.add(e.id) : S.openWho.delete(e.id)),
      },
      h('summary', null, `מי הימר על מה (${e.bets.length})`),
      h('div', { class: 'who-list' },
        e.bets.map((b) =>
          h('div', { class: 'who-row' },
            h('span', null, h('b', null, C.players[b.uid]?.name || '?'), ' ← ', e.options?.[b.option]?.label ?? '?', ` (${fmtOdds(b.odds)})`),
            h('span', { class: b.state === 'win' ? 'pos' : b.state === 'lose' ? 'neg' : '' },
              b.state === 'win' ? `+${fmt(b.win)}` : coin(b.amount))))))
    : null;

  return h('div', { class: 'event' },
    h('div', { class: 'meta' }, h('span', { class: `badge ${e.eff}` }, STATUS_LABEL[e.eff] || e.eff), h('span', null, timeInfo)),
    h('h3', null, e.title),
    e.desc ? h('p', { class: 'desc' }, e.desc) : null,
    h('div', { class: 'options' }, options),
    canBet && !myOnEvent.length ? h('div', { class: 'hint', style: 'margin-top:8px;text-align:center' }, 'לחצו על אפשרות כדי להמר') : null,
    result,
    who,
    S.isAdmin ? adminBar(e) : null);
}

function adminBar(e) {
  const b = (label, fn, cls = '') => h('button', { class: `btn small ${cls}`, onclick: fn }, label);
  const setStatus = (status, extra = {}) =>
    S.store.update({ [gpath(`events/${e.id}/status`)]: status, ...extra }).catch((err) => toast(errMsg(err)));
  const items = [];
  if (e.eff === 'open' || e.eff === 'locked' || e.eff === 'closed') items.push(b('✏️ עריכה / יחסים', () => openEventForm(e.id)));
  if (e.eff === 'open') items.push(b('⏸️ סגירת הימורים', () => setStatus('closed')));
  if (e.eff === 'closed' || e.eff === 'locked')
    items.push(b('▶️ פתיחה מחדש', () => setStatus('open', e.closesAt && e.closesAt <= Date.now() ? { [gpath(`events/${e.id}/closesAt`)]: null } : {})));
  if (e.eff !== 'cancelled') items.push(b(e.eff === 'resolved' ? '🔁 שינוי תוצאה' : '🏁 מה קרה באמת?', () => openResolveModal(e.id), 'primary'));
  if (e.eff !== 'cancelled' && e.eff !== 'resolved')
    items.push(b('🚫 ביטול', async () => {
      if (await confirmModal('לבטל את האירוע?', 'כל מי שהימר יקבל את המטבעות שלו בחזרה.', 'ביטול האירוע', true)) setStatus('cancelled');
    }, 'danger'));
  items.push(b('🗑️', async () => {
    if (await confirmModal('למחוק את האירוע לגמרי?', 'האירוע וכל ההימורים עליו יימחקו, והמטבעות יחזרו למהמרים. אי אפשר לבטל את זה.', 'מחיקה', true))
      S.store.update({ [gpath(`events/${e.id}`)]: null, [gpath(`bets/${e.id}`)]: null }).catch((err) => toast(errMsg(err)));
  }, 'danger'));
  return h('div', { class: 'admin-bar' }, h('div', { class: 'tag' }, 'ניהול'), items);
}

/* ───────────── my bets & leaderboard ───────────── */

function myBetsView(g, C) {
  const me = C.me;
  const evMap = Object.fromEntries(C.events.map((e) => [e.id, e]));
  return h('div', null,
    h('div', { class: 'section-head' }, h('h2', null, 'ההימורים שלי')),
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('div', { class: 'v' }, fmt(me.balance)), h('div', { class: 'k' }, 'יתרה')),
      h('div', { class: 'stat' }, h('div', { class: 'v' }, fmt(me.pending)), h('div', { class: 'k' }, 'במשחק עכשיו')),
      h('div', { class: 'stat' },
        h('div', { class: 'v ' + (me.balance - me.base >= 0 ? 'pos' : 'neg') }, (me.balance - me.base > 0 ? '+' : '') + fmt(me.balance - me.base)),
        h('div', { class: 'k' }, 'רווח / הפסד'))),
    C.myBets.length
      ? C.myBets.map((b) => {
          const e = evMap[b.eid];
          const label = e?.options?.[b.option]?.label ?? '?';
          let r;
          if (b.state === 'win') r = h('span', { class: 'pos' }, `+${fmt(b.win)} 🪙`);
          else if (b.state === 'lose') r = h('span', { class: 'neg' }, `-${fmt(b.amount)} 🪙`);
          else if (b.state === 'refund') r = h('span', { class: 'hint' }, 'הוחזר');
          else r = h('span', null, coin(b.amount), h('div', { class: 'hint' }, `→ ${fmt(payout(b))} אם יצליח`));
          return h('div', { class: 'bet-row' },
            h('div', null,
              h('div', { class: 't' }, e?.title || 'אירוע'),
              h('div', { class: 's' }, `${label} · ${fmtOdds(b.odds)} · ${fmtTime(b.at)}`)),
            h('div', { class: 'r' }, r));
        })
      : h('div', { class: 'empty' }, h('div', { class: 'big' }, '🎟️'), 'עוד לא הימרת על כלום. לכו ללשונית "אירועים"!'));
}

function boardView(g, C) {
  const rows = Object.values(C.players).filter((p) => p.member).sort((a, b) => b.balance - a.balance);
  const medal = ['🥇', '🥈', '🥉'];
  return h('div', null,
    h('div', { class: 'section-head' }, h('h2', null, 'טבלת המובילים'), h('span', { class: 'hint' }, `${rows.length} שחקנים`)),
    rows.map((p, i) => {
      const net = p.balance - p.base;
      return h('div', { class: 'lb-row' + (p.uid === S.uid ? ' me' : '') },
        h('div', { class: 'lb-rank' }, medal[i] || i + 1),
        h('div', { class: 'lb-name' }, p.name, p.uid === S.uid ? ' (את/ה)' : '',
          h('span', { class: 'small' }, `${p.wins} זכיות · ${p.losses} הפסדים${p.pending ? ` · ${fmt(p.pending)} במשחק` : ''}`)),
        h('div', { class: 'lb-bal' }, coin(p.balance),
          h('span', { class: 'small ' + (net > 0 ? 'pos' : net < 0 ? 'neg' : '') }, net > 0 ? `+${fmt(net)}` : fmt(net))));
    }));
}

/* ───────────── admin ───────────── */

function adminView(g, C) {
  const key = getAdminKey(S.gid);
  const gname = h('input', { class: 'input', value: g.meta.name, maxlength: 40 });
  const start = h('input', { class: 'input', type: 'number', min: 1, value: g.meta.startCoins, inputmode: 'numeric' });
  const players = Object.values(C.players).filter((p) => p.member).sort((a, b) => a.name.localeCompare(b.name, 'he'));

  return h('div', null,
    h('div', { class: 'section-head' }, h('h2', null, 'ניהול הקבוצה')),
    h('div', { class: 'panel' },
      h('h3', null, '📨 קישור הזמנה לחברים'),
      h('p', { class: 'hint', style: 'margin-top:0' }, 'רק מי שיש לו את הקישור הזה יכול להיכנס ולהמר.'),
      copyBox(shareLink(S.gid)),
      navigator.share ? h('button', { class: 'btn block', style: 'margin-top:8px', onclick: () => navigator.share({ title: g.meta.name, text: `בואו להמר איתי ב"${g.meta.name}" 🎲`, url: shareLink(S.gid) }).catch(() => {}) }, 'שיתוף…') : null),
    key
      ? h('div', { class: 'panel' },
          h('h3', null, '🔑 קישור מנהל (סודי!)'),
          h('p', { class: 'hint', style: 'margin-top:0' }, 'שמרו אותו אצלכם (למשל בהודעה לעצמכם). איתו אפשר לחזור לנהל מכל מכשיר. אל תשלחו אותו לאחרים: מי שפותח אותו הופך למנהל.'),
          copyBox(adminLink(S.gid, key)))
      : null,
    h('div', { class: 'panel' },
      h('h3', null, '👥 שחקנים'),
      players.map((p) =>
        h('div', { class: 'player-row' },
          h('div', null, h('b', null, p.name), h('div', { class: 'hint' }, `${coin(p.balance)}${p.base !== (Number(g.meta.startCoins) || 0) ? ` · תוספות: ${fmt(p.base - g.meta.startCoins)}` : ''}`)),
          h('div', { class: 'btn-row' },
            h('button', { class: 'btn small', onclick: () => openGrantModal(p) }, '± מטבעות'),
            p.uid !== S.uid ? h('button', { class: 'btn small danger', onclick: async () => {
              if (await confirmModal(`להסיר את ${p.name}?`, 'ההימורים שלו יישארו בהיסטוריה. הוא יוכל להצטרף שוב עם הקישור.', 'הסרה', true))
                S.store.set(gpath(`members/${p.uid}`), null).catch((e) => toast(errMsg(e)));
            } }, 'הסרה') : null)))),
    h('div', { class: 'panel' },
      h('h3', null, '⚙️ הגדרות'),
      h('div', { class: 'field' }, h('label', null, 'שם הקבוצה'), gname),
      h('div', { class: 'field' }, h('label', null, 'מטבעות התחלה לכל שחקן'), start,
        h('div', { class: 'hint' }, 'שינוי כאן משנה את היתרה של כולם בהתאם (גם למי שכבר הצטרף).')),
      h('button', { class: 'btn primary', onclick: () => {
        const n = gname.value.trim();
        const c = Math.floor(Number(start.value));
        if (!n || !(c > 0)) return toast('שם ומספר מטבעות חיובי, בבקשה');
        S.store.update({ [gpath('meta/name')]: n, [gpath('meta/startCoins')]: c }).then(() => toast('נשמר ✔'), (e) => toast(errMsg(e)));
      } }, 'שמירה')));
}

function copyBox(text) {
  return h('div', { class: 'copy-box' },
    h('input', { class: 'input', value: text, readonly: true, onclick: (e) => e.target.select() }),
    h('button', { class: 'btn', onclick: () => copy(text) }, 'העתקה'));
}

/* ───────────── modals ───────────── */

function openModal(title, ...content) {
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'sheet-head' }, h('h2', null, title), h('button', { class: 'x', 'aria-label': 'סגירה', onclick: closeModal }, '×')),
    ...content);
  modalEl.replaceChildren(sheet);
  modalEl.hidden = false;
  modalEl.onclick = (e) => { if (e.target === modalEl) closeModal(); };
  const first = sheet.querySelector('input:not([readonly]), textarea');
  if (first) setTimeout(() => first.focus(), 50);
}
function closeModal() {
  if (modalEl.hidden) return;
  modalEl.hidden = true;
  modalEl.replaceChildren();
  if (closeModal.after) { const f = closeModal.after; closeModal.after = null; f(); }
  render();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

function confirmModal(title, text, okLabel, danger) {
  return new Promise((resolve) => {
    let answered = false;
    closeModal.after = () => !answered && resolve(false);
    openModal(title,
      h('p', { style: 'margin-top:0' }, text),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => { answered = true; resolve(true); closeModal(); } }, okLabel),
        h('button', { class: 'btn ghost', onclick: closeModal }, 'חזרה')));
  });
}

function openShareModal(g, fresh) {
  const key = getAdminKey(S.gid);
  openModal(fresh ? 'הקבוצה מוכנה! 🎉' : 'שיתוף',
    h('p', { style: 'margin-top:0' }, 'שלחו לחברים את קישור ההזמנה:'),
    copyBox(shareLink(S.gid)),
    key ? h('div', { class: 'banner warn' }, '🔑 שמרו גם את קישור המנהל אצלכם בלבד, כדי שתוכלו לנהל מכל מכשיר:') : null,
    key ? copyBox(adminLink(S.gid, key)) : null,
    h('button', { class: 'btn primary block', style: 'margin-top:16px', onclick: () => { closeModal(); openEventForm(); } }, 'ליצירת האירוע הראשון ←'));
}

function openBetModal(eid, oid) {
  const g = S.group;
  const ev = g.events?.[eid];
  if (!ev) return;
  let odds = ev.options[oid].odds;
  const balance = () => compute(S.group).me?.balance || 0;
  const err = h('div', { class: 'error-text' });
  const input = h('input', { class: 'input', type: 'number', min: 1, step: 1, inputmode: 'numeric', value: Math.max(1, Math.min(100, Math.floor(balance()))) });
  const winEl = h('b');
  const oddsEl = h('span', null, fmtOdds(odds));
  const upd = () => { winEl.textContent = coin(Math.round((Math.floor(Number(input.value)) || 0) * odds)); };
  input.oninput = upd;
  upd();
  const setAmt = (v) => { input.value = Math.max(0, Math.floor(v)); upd(); };
  const btn = h('button', { class: 'btn primary block' }, 'הימור ✔');

  btn.onclick = async () => {
    err.textContent = '';
    const latest = S.group?.events?.[eid];
    if (!latest || effStatus(latest) !== 'open') return (err.textContent = 'ההימורים על האירוע הזה כבר נסגרו');
    const amount = Math.floor(Number(input.value));
    if (!(amount >= 1)) return (err.textContent = 'סכום לא תקין');
    if (amount > balance()) return (err.textContent = `אין מספיק מטבעות (יש לך ${coin(balance())})`);
    const now = latest.options?.[oid]?.odds;
    if (now == null) return (err.textContent = 'האפשרות הזו כבר לא קיימת');
    if (now !== odds) {
      odds = now;
      oddsEl.textContent = fmtOdds(odds);
      upd();
      return (err.textContent = `שימו לב: היחס התעדכן ל-${fmtOdds(odds)}. לחצו שוב כדי לאשר.`);
    }
    btn.disabled = true;
    try {
      await S.store.set(gpath(`bets/${eid}/${S.uid}/${timeKey()}`), { option: oid, amount, odds, at: Date.now() });
      closeModal();
      toast(`הימרת ${coin(amount)} על "${latest.options[oid].label}" 🤞`);
    } catch (e) {
      err.textContent = errMsg(e);
      btn.disabled = false;
    }
  };

  const bal = balance();
  openModal(ev.title,
    h('div', { class: 'opt', style: 'margin-bottom:14px' },
      h('div', { class: 'label' }, ev.options[oid].label),
      h('div', { class: 'odds' }, oddsEl),
      h('div', { class: 'sub' }, `יש לך ${coin(bal)}`)),
    h('div', { class: 'field' }, h('label', null, 'כמה מטבעות להמר?'), input,
      h('div', { class: 'amount-chips' },
        [10, 50, 100, 250].filter((v) => v <= bal).map((v) => h('button', { class: 'chip', onclick: () => setAmt(v) }, v)),
        h('button', { class: 'chip', onclick: () => setAmt(bal / 2) }, 'חצי'),
        h('button', { class: 'chip', onclick: () => setAmt(bal) }, 'הכל 🔥'))),
    h('div', { class: 'potential' }, h('span', null, 'אם צדקת תקבל/י:'), winEl),
    err, btn);
}

function toLocalInput(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function openEventForm(eid) {
  const ev = eid ? S.group.events?.[eid] : null;
  if (eid && !ev) return;
  const betsOn = new Set();
  if (eid) Object.values(S.group.bets?.[eid] || {}).forEach((l) => Object.values(l || {}).forEach((b) => betsOn.add(b.option)));
  let rows = ev
    ? sortedOptions(ev).map(([id, o]) => ({ id, label: o.label, odds: o.odds }))
    : [{ id: 'o' + rid(8), label: '', odds: 2 }, { id: 'o' + rid(8), label: '', odds: 2 }];

  const title = h('input', { class: 'input', value: ev?.title || '', placeholder: 'למשל: מי תנצח בגמר?', maxlength: 120 });
  const desc = h('textarea', { class: 'input', placeholder: 'פרטים נוספים (לא חובה)', maxlength: 500 }, ev?.desc || '');
  const closes = h('input', { class: 'input', type: 'datetime-local', value: ev?.closesAt ? toLocalInput(ev.closesAt) : '' });
  const rowsEl = h('div');
  const err = h('div', { class: 'error-text' });

  const drawRows = () => {
    rowsEl.replaceChildren(
      h('div', { class: 'opt-edit hint' }, h('span', null, 'אפשרות'), h('span', null, 'יחס (×)'), h('span')),
      ...rows.map((r, i) =>
        h('div', { class: 'opt-edit' },
          h('input', { class: 'input', value: r.label, placeholder: `אפשרות ${i + 1}`, maxlength: 60, oninput: (e) => (r.label = e.target.value) }),
          h('input', { class: 'input', type: 'number', min: 1.01, step: 0.05, inputmode: 'decimal', value: r.odds, oninput: (e) => (r.odds = e.target.value) }),
          h('button', {
            class: 'btn small ghost', title: betsOn.has(r.id) ? 'יש הימורים על האפשרות הזו' : 'הסרה',
            disabled: rows.length <= 2 || betsOn.has(r.id),
            onclick: () => { rows = rows.filter((x) => x !== r); drawRows(); },
          }, '✕'))));
  };
  drawRows();

  const btn = h('button', { class: 'btn primary block' }, ev ? 'שמירת שינויים' : 'פרסום האירוע 🎯');
  btn.onclick = async () => {
    err.textContent = '';
    const t = title.value.trim();
    if (!t) return (err.textContent = 'צריך כותרת לאירוע');
    const clean = rows.map((r) => ({ ...r, label: r.label.trim(), odds: Math.round(Number(r.odds) * 100) / 100 }));
    if (clean.length < 2) return (err.textContent = 'צריך לפחות 2 אפשרויות');
    if (clean.some((r) => !r.label)) return (err.textContent = 'לכל אפשרות צריך שם');
    if (clean.some((r) => !(r.odds >= 1.01 && r.odds <= 1000))) return (err.textContent = 'יחס צריך להיות בין 1.01 ל-1000');
    let closesAt = null;
    if (closes.value) {
      closesAt = new Date(closes.value).getTime();
      if (!ev && closesAt <= Date.now()) return (err.textContent = 'זמן הסגירה כבר עבר');
    }
    const options = {};
    clean.forEach((r, i) => (options[r.id] = { label: r.label, odds: r.odds, order: i }));
    const desc_ = desc.value.trim();
    btn.disabled = true;
    try {
      if (ev) {
        const base = gpath(`events/${eid}`);
        await S.store.update({
          [`${base}/title`]: t,
          [`${base}/desc`]: desc_ || null,
          [`${base}/options`]: options,
          [`${base}/closesAt`]: closesAt,
        });
        toast('האירוע עודכן ✔');
      } else {
        const id = timeKey();
        await S.store.set(gpath(`events/${id}`), { title: t, desc: desc_ || null, options, status: 'open', createdAt: Date.now(), closesAt });
        S.filter = 'active';
        S.tab = 'events';
        toast('האירוע פורסם 🎯');
      }
      closeModal();
    } catch (e) {
      err.textContent = errMsg(e);
      btn.disabled = false;
    }
  };

  openModal(ev ? 'עריכת אירוע' : 'אירוע חדש',
    h('div', { class: 'field' }, h('label', null, 'מה יקרה?'), title),
    h('div', { class: 'field' }, h('label', null, 'תיאור'), desc),
    h('div', { class: 'field' }, h('label', null, 'אפשרויות ויחסים'), rowsEl,
      h('button', { class: 'btn small', onclick: () => { rows.push({ id: 'o' + rid(8), label: '', odds: 2 }); drawRows(); } }, '+ אפשרות'),
      h('div', { class: 'hint' }, 'יחס ×2 = מי שמהמר 100 וצודק מקבל 200. ' + (ev ? 'שינוי יחס חל רק על הימורים חדשים; מי שכבר הימר שומר על היחס שהיה.' : ''))),
    h('div', { class: 'field' }, h('label', null, 'סגירת הימורים אוטומטית (לא חובה)'), closes,
      h('div', { class: 'hint' }, 'אפשר גם לסגור ידנית מתי שרוצים.')),
    err, btn);
}

function openResolveModal(eid) {
  const ev = S.group.events?.[eid];
  if (!ev) return;
  const C = compute(S.group);
  const e = C.events.find((x) => x.id === eid);
  let sel = ev.status === 'resolved' ? ev.result : null;
  const list = h('div');
  const summary = h('div', { class: 'hint', style: 'margin:8px 0 14px' });
  const btn = h('button', { class: 'btn primary block', disabled: !sel }, 'הכרזה וחלוקת מטבעות 🏁');

  const draw = () => {
    list.replaceChildren(...sortedOptions(ev).map(([oid, o]) =>
      h('label', { class: 'radio-opt' + (sel === oid ? ' sel' : '') },
        h('input', { type: 'radio', name: 'res', checked: sel === oid, onchange: () => { sel = oid; draw(); } }),
        h('span', { style: 'flex:1;font-weight:700' }, o.label),
        h('span', { class: 'hint' }, `${e.pools[oid]?.count || 0} מהמרים`))));
    if (sel) {
      const winners = e.bets.filter((b) => b.option === sel);
      const paid = winners.reduce((s, b) => s + payout(b), 0);
      const names = [...new Set(winners.map((b) => C.players[b.uid]?.name))].filter(Boolean);
      summary.textContent = winners.length
        ? `ישולמו ${coin(paid)} ל: ${names.join(', ')}`
        : 'אף אחד לא הימר על זה, כל המהמרים מפסידים.';
    }
    btn.disabled = !sel;
  };
  draw();

  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await S.store.update({
        [gpath(`events/${eid}/status`)]: 'resolved',
        [gpath(`events/${eid}/result`)]: sel,
        [gpath(`events/${eid}/resolvedAt`)]: Date.now(),
      });
      S.filter = 'done';
      closeModal();
      toast('התוצאה נקבעה והמטבעות חולקו 🏆');
    } catch (err) {
      toast(errMsg(err));
      btn.disabled = false;
    }
  };

  openModal('מה קרה באמת?',
    h('p', { style: 'margin-top:0;font-weight:700' }, ev.title),
    list, summary, btn,
    h('div', { class: 'hint', style: 'margin-top:8px;text-align:center' }, 'אפשר לשנות את התוצאה גם אחר כך אם טעיתם.'));
}

function openGrantModal(p) {
  const input = h('input', { class: 'input', type: 'number', step: 1, inputmode: 'numeric', placeholder: 'למשל 500 או ‎-200' });
  const err = h('div', { class: 'error-text' });
  const btn = h('button', { class: 'btn primary block' }, 'עדכון');
  btn.onclick = async () => {
    const v = Math.floor(Number(input.value));
    if (!v) return (err.textContent = 'כתבו מספר (שלילי כדי להוריד)');
    const cur = Number(S.group.grants?.[p.uid]) || 0;
    btn.disabled = true;
    try {
      await S.store.set(gpath(`grants/${p.uid}`), cur + v);
      closeModal();
      toast(`${v > 0 ? 'נוספו' : 'הורדו'} ${fmt(Math.abs(v))} מטבעות ל${p.name}`);
    } catch (e) {
      err.textContent = errMsg(e);
      btn.disabled = false;
    }
  };
  openModal(`מטבעות ל${p.name}`,
    h('p', { style: 'margin-top:0' }, `יתרה נוכחית: ${coin(p.balance)}`),
    h('div', { class: 'field' }, h('label', null, 'כמה להוסיף? (מספר שלילי מוריד)'), input),
    err, btn);
}

boot();
