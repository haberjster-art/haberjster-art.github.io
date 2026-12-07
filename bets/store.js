// Data layer: Firebase Realtime Database when configured, otherwise a
// localStorage-backed demo store with the same interface.
//
// Interface: { uid, demo, on(path, cb, onErr) -> unsubscribe,
//              set(path, value), update({path: value}), claimAdmin(gid, key) }

const FB_VERSION = '10.12.2';

export async function createStore(cfg) {
  if (cfg && cfg.apiKey && cfg.databaseURL) return firebaseStore(cfg);
  return demoStore();
}

async function firebaseStore(cfg) {
  const base = `https://www.gstatic.com/firebasejs/${FB_VERSION}`;
  const [appMod, authMod, dbMod] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-database.js`),
  ]);
  const app = appMod.initializeApp(cfg);
  const auth = authMod.getAuth(app);
  await auth.authStateReady();
  if (!auth.currentUser) await authMod.signInAnonymously(auth);
  const uid = auth.currentUser.uid;
  const db = dbMod.getDatabase(app);
  const { ref, onValue, set, update } = dbMod;

  return {
    uid,
    demo: false,
    on(path, cb, onErr) {
      return onValue(ref(db, path), (s) => cb(s.val()), (e) => onErr && onErr(e));
    },
    set: (path, value) => set(ref(db, path), value),
    update: (updates) => update(ref(db), updates),
    claimAdmin: (gid, key) => set(ref(db, `admins/${gid}/${uid}`), key),
  };
}

function demoStore() {
  const KEY = 'bets-demo-db';
  let uid = sessionStorage.getItem('bets-demo-uid');
  if (!uid) {
    uid = 'demo-' + Math.random().toString(36).slice(2, 10);
    sessionStorage.setItem('bets-demo-uid', uid);
  }
  const load = () => {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
  };
  let tree = load();
  const listeners = new Set();

  const segs = (p) => p.split('/').filter(Boolean);
  const get = (p) => segs(p).reduce((n, s) => (n && typeof n === 'object' ? n[s] : undefined), tree);
  const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const put = (p, v) => {
    const parts = segs(p);
    const stack = [];
    let node = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node[parts[i]] || typeof node[parts[i]] !== 'object') {
        if (v == null) return;
        node[parts[i]] = {};
      }
      stack.push([node, parts[i]]);
      node = node[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (v == null) delete node[last];
    else node[last] = clone(v);
    // prune empty parents (like Firebase)
    for (let i = stack.length - 1; i >= 0; i--) {
      const [parent, k] = stack[i];
      if (parent[k] && typeof parent[k] === 'object' && Object.keys(parent[k]).length === 0) delete parent[k];
      else break;
    }
  };
  const notify = () => setTimeout(() => listeners.forEach((l) => l.cb(clone(get(l.path)))), 0);
  const save = () => { localStorage.setItem(KEY, JSON.stringify(tree)); notify(); };

  window.addEventListener('storage', (e) => {
    if (e.key === KEY) { tree = load(); notify(); }
  });

  return {
    uid,
    demo: true,
    on(path, cb) {
      const l = { path, cb };
      listeners.add(l);
      setTimeout(() => listeners.has(l) && cb(clone(get(path))), 0);
      return () => listeners.delete(l);
    },
    async set(path, value) { put(path, value); save(); },
    async update(updates) { for (const [p, v] of Object.entries(updates)) put(p, v); save(); },
    async claimAdmin(gid, key) {
      const secret = get(`secrets/${gid}`);
      if (!secret || secret !== key) throw new Error('PERMISSION_DENIED');
      put(`admins/${gid}/${uid}`, key); save();
    },
  };
}
