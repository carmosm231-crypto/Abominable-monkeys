// Abominable Monkeys: runs the game outside claude.ai.
// It provides the same window.claude.use('room' | 'db' | 'user') the game already uses, backed by Firebase and your own game server,
// plus sign-in (guest or Google), cloud saves, transfer codes and player reports (window.AMB).
// Load order in index.html: firebase-config.js, then this file, then the game.
(function () {
  'use strict';
  if (window.claude && window.claude.use) return;          // running inside claude.ai: leave the real one alone
  var CFG = window.AM_FIREBASE_CONFIG, SDK = window.AM_FIREBASE_SDK || '13.4.0', SERVER = window.AM_SERVER_URL || '';
  var GS = 'https://www.gstatic.com/firebasejs/' + SDK + '/';

  // ---------------- small helpers ----------------
  function defer() { var d = {}; d.p = new Promise(function (a, b) { d.res = a; d.rej = b; }); return d; }
  var rid = 0; function nextRid() { return ++rid; }
  function bar(t) { try { UI.status(t); } catch (e) {} }

  // ---------------- Firebase (loaded in the background; the game starts at once) ----------------
  var FB = null, auth = null, fsdb = null, ME = null;      // ME: { uid, anon, owner }
  var fbReady = defer(), helloReady = defer();
  var loader = window.AM_TEST_FIREBASE ? Promise.resolve(window.AM_TEST_FIREBASE) :
    Promise.all([import(GS + 'firebase-app.js'), import(GS + 'firebase-auth.js'), import(GS + 'firebase-firestore.js')])
      .then(function (m) { return { app: m[0], auth: m[1], fs: m[2] }; });

  loader.then(function (M) {
    FB = M;
    var app = M.app.initializeApp(CFG);
    auth = M.auth.getAuth(app);
    fsdb = M.fs.getFirestore(app);
    fbReady.res();
    if (M.auth.getRedirectResult) M.auth.getRedirectResult(auth).catch(function (e) { handleLinkError(e); });
    M.auth.onAuthStateChanged(auth, function (u) {
      if (!u) { M.auth.signInAnonymously(auth).catch(function () { bar('Could not sign in. Check your connection.'); }); return; }
      UI.user(u);
      NET.start(u);
    });
  }).catch(function () { bar('Could not load sign-in. Check your connection.'); });

  // ---------------- connection to the game server (reconnects by itself) ----------------
  var NET = {
    ws: null, user: null, open: false, tries: 0, timer: null, waits: {}, room: null, started: false,
    start: function (u) {
      if (NET.user && NET.user.uid !== u.uid) { location.reload(); return; }   // switched to another account: start clean
      NET.user = u; if (NET.started) return; NET.started = true;
      try { fetch(SERVER.replace(/^ws/, 'http').replace(/\/ws$/, '/'), { mode: 'no-cors', cache: 'no-store' }).catch(function () {}); } catch (e) {}   // wake a sleeping server early
      NET.connect();
    },
    connect: function () {
      clearTimeout(NET.timer);
      if (!SERVER) { bar('Game server address is not set yet.'); return; }
      var ws; try { ws = new WebSocket(SERVER); } catch (e) { return NET.retry(); }
      NET.ws = ws;
      ws.onopen = function () {
        NET.user.getIdToken().then(function (tok) { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'auth', token: tok })); });
      };
      ws.onmessage = function (e) { var m; try { m = JSON.parse(e.data); } catch (x) { return; } NET.on(m); };
      ws.onclose = function () {
        var was = NET.open; NET.open = false; NET.ws = null;
        for (var k in NET.waits) { NET.waits[k].rej(new Error('disconnected')); } NET.waits = {};
        if (NET.room) NET.room._drop();
        if (was) bar('Reconnecting to the game server...');
        NET.retry();
      };
      ws.onerror = function () {};
    },
    retry: function () {
      var d = Math.min(15000, 1000 * Math.pow(2, NET.tries++)) + Math.random() * 500;   // 1s, 2s, 4s ... up to 15s
      if (NET.tries > 2) bar('Waking up the game server... (this can take up to a minute)');
      NET.timer = setTimeout(NET.connect, d);
    },
    send: function (o) { if (NET.ws && NET.open) { NET.ws.send(JSON.stringify(o)); return true; } return false; },
    ask: function (o, ms) {                         // send and wait for the matching reply
      var d = defer(), id = nextRid(); o.rid = id; NET.waits[id] = d;
      if (!NET.send(o)) { delete NET.waits[id]; d.rej(new Error('offline')); }
      else setTimeout(function () { if (NET.waits[id]) { delete NET.waits[id]; d.rej(new Error('timeout')); } }, ms || 15000);
      return d.p;
    },
    on: function (m) {
      if (m.rid && NET.waits[m.rid] && m.t !== 'joined' && m.t !== 'joinErr') { var w = NET.waits[m.rid]; delete NET.waits[m.rid]; w.res(m); }
      switch (m.t) {
        case 'hello':
          NET.open = true; NET.tries = 0; ME = { uid: m.uid, anon: m.anon, owner: !!m.owner };
          helloReady.res(ME); bar('');
          SAVE.server(m.save, true);
          if (NET.room) NET.room._rejoin();
          return;
        case 'authErr': bar('Sign-in could not be verified. Reload the page.'); return;
        case 'joined': case 'joinErr': if (NET.room) NET.room._joinReply(m); return;
        case 'peer+': case 'peer-': case 'pres': case 'ev': case 'removed': if (NET.room) NET.room._msg(m); return;
        case 'bye': return;
      }
    }
  };

  // ---------------- room: the same interface the game used on claude.ai ----------------
  function Room(name) {
    var me = { peer: 'me', isMe: true, by: null, kind: 'viewer', presence: {} };
    var others = new Map(), handlers = {}, joining = null, alive = true, R;
    function pub(p) { return { peer: p.peer, isMe: false, by: p.by, kind: p.kind || 'viewer', presence: p.presence || {} }; }
    R = {
      peers: function () { var a = [me]; others.forEach(function (p) { a.push(p); }); return a; },
      presence: function (obj) { me.presence = obj || {}; if (me.peer !== 'me') NET.send({ t: 'pres', p: me.presence }); return Promise.resolve(); },
      emit: function (topic, data) {
        return NET.ask({ t: 'emit', topic: topic, data: data }).then(function (r) { if (!r.ok) throw new Error(r.err || 'refused'); });
      },
      on: function (topic, cb) { (handlers[topic] = handlers[topic] || []).push(cb); },
      leave: function () { alive = false; NET.send({ t: 'leave' }); if (NET.room === R) NET.room = null; others.clear(); return Promise.resolve(); },
      _start: function () { joining = defer(); R._rejoin(); return joining.p; },
      _rejoin: function () { if (!alive) return; NET.send({ t: 'join', room: name, presence: me.presence }); },
      _joinReply: function (m) {
        if (m.t === 'joinErr') { if (joining) { joining.rej(new Error(m.err)); joining = null; } alive = false; if (NET.room === R) NET.room = null; return; }
        me.peer = m.me; me.by = ME && ME.uid; others.clear();
        (m.peers || []).forEach(function (p) { others.set(p.peer, pub(p)); });
        if (joining) { joining.res(R); joining = null; }
      },
      _drop: function () { others.clear(); me.peer = 'me'; },       // connection lost: others vanish until we are back
      _msg: function (m) {
        if (m.t === 'peer+') others.set(m.p.peer, pub(m.p));
        else if (m.t === 'peer-') others.delete(m.peer);
        else if (m.t === 'pres') { var p = others.get(m.peer); if (p) p.presence = m.p || {}; }
        else if (m.t === 'ev') (handlers[m.topic] || []).forEach(function (cb) { try { cb({ data: m.data, by: m.by, peer: m.peer, isMe: false }); } catch (e) {} });
        else if (m.t === 'removed') { alive = false; others.clear(); }
      }
    };
    return R;
  }
  var rooms = {
    join: function (name) {
      return helloReady.p.then(function () {
        if (NET.room) NET.room.leave();
        var r = Room(name); NET.room = r;
        var t = new Promise(function (a, b) { setTimeout(function () { b(new Error('timeout')); }, 60000); });
        return Promise.race([r._start(), t]);
      });
    }
  };

  // ---------------- db: Firestore with the snapshot shape the game expects ----------------
  function wrapDoc(s) { return { exists: s.exists(), data: function () { return s.data(); }, metadata: s.metadata, id: s.id }; }
  var dbApi = {
    doc: function (path) {
      return {
        onSnapshot: function (cb, err) { fbReady.p.then(function () { FB.fs.onSnapshot(FB.fs.doc(fsdb, path), { includeMetadataChanges: true }, function (s) { cb(wrapDoc(s)); }, err || function () {}); }); return function () {}; },
        set: function (v) { return fbReady.p.then(function () { return FB.fs.setDoc(FB.fs.doc(fsdb, path), v); }); },
        get: function () { return fbReady.p.then(function () { return FB.fs.getDoc(FB.fs.doc(fsdb, path)).then(wrapDoc); }); }
      };
    },
    collection: function (path) {
      return {
        onSnapshot: function (cb, err) {
          fbReady.p.then(function () {
            FB.fs.onSnapshot(FB.fs.collection(fsdb, path), function (s) { cb({ docs: s.docs.map(function (d) { return { id: d.id, data: function () { return d.data(); } }; }) }); }, err || function () {});
          }); return function () {};
        }
      };
    }
  };

  // ---------------- user: identity decided by Firebase and the server ----------------
  var userApi = {
    me: function () { return helloReady.p.then(function () { return { id: ME.uid, name: SAVE.base ? SAVE.base.name : '' }; }); },
    isOwner: function () { return helloReady.p.then(function () { return !!ME.owner; }); },
    profiles: function (ids) {
      return fbReady.p.then(function () {
        return Promise.all((ids || []).slice(0, 32).map(function (id) {
          return FB.fs.getDoc(FB.fs.doc(fsdb, 'users/' + id)).then(function (s) { return [id, s.exists() ? s.data() : null]; }, function () { return [id, null]; });
        })).then(function (rows) { var o = {}; rows.forEach(function (r) { if (r[1]) o[r[0]] = { name: r[1].name }; }); return o; });
      });
    }
  };

  window.claude = { use: function (what) {
    if (what === 'room') return Promise.resolve(rooms);
    if (what === 'db') return Promise.resolve(dbApi);
    if (what === 'user') return Promise.resolve(userApi);
    return Promise.reject(new Error('unknown'));
  } };

  // ---------------- cloud saves: the server owns coins; the game keeps playing instantly ----------------
  // The game calls AMB.changed() whenever it saves. We compare its state with the last save the server confirmed
  // and send only the actions (picked up gem g3, bought the top hat, claimed today...). The server checks each one and
  // replies with the real save, which is then copied back into the game. Coins are never sent: the server works them out.
  var SAVE = {
    G: null, base: null, q: [], busy: false, first: true,
    attach: function (G) { SAVE.G = G; if (SAVE.base) SAVE.changed(); },
    server: function (s, isHello) {
      SAVE.base = s;
      if (isHello && SAVE.G) {
        var last = null; try { last = localStorage.getItem('am-uid'); } catch (e) {}
        if (last !== ME.uid) { SAVE.copyIn(true); try { localStorage.setItem('am-uid', ME.uid); } catch (e) {} return; }   // new account on this device: take the cloud copy as it is
      }
      SAVE.changed();
    },
    changed: function () {
      if (!SAVE.G || !SAVE.base || !NET.open) return;
      var S = SAVE.G.S, b = SAVE.base, q = [], i;
      function add(a) { var k = JSON.stringify(a); for (var j = 0; j < SAVE.q.length; j++) if (SAVE.q[j].k === k) return; q.push({ k: k, a: a }); }
      for (i = 0; i < S.gem.length; i++) if (b.gem.indexOf(S.gem[i]) < 0) add({ a: 'gem', id: S.gem[i] });
      var f = S.fcol.slice().sort(function (x, y) { return (x === 'runes' ? -1 : 0) - (y === 'runes' ? -1 : 0); });
      for (i = 0; i < f.length; i++) if (b.fcol.indexOf(f[i]) < 0) add({ a: 'fcol', id: f[i] });
      for (i = 0; i < S.disc.length; i++) if (b.disc.indexOf(S.disc[i]) < 0) add({ a: 'disc', id: S.disc[i] });
      if (S.day && S.day !== b.day && S.day > b.day) add({ a: 'claim', day: S.day });
      for (i = 0; i < S.own.length; i++) if (b.own.indexOf(S.own[i]) < 0) add({ a: 'buy', id: S.own[i] });
      if (JSON.stringify(S.eq) !== JSON.stringify(b.eq)) add({ a: 'equip', eq: S.eq });
      if (S.name !== b.name || S.col !== b.col) add({ a: 'profile', name: S.name, col: S.col });
      var st = { turn: S.turn, snapDeg: S.snapDeg, smoothSpd: S.smoothSpd, move: S.move, punch: S.punch, pos: S.pos };
      if (JSON.stringify(st) !== JSON.stringify(b.settings)) add({ a: 'settings', settings: st });
      SAVE.q = SAVE.q.concat(q); SAVE.pump();
      if (!SAVE.q.length && !SAVE.busy) SAVE.copyIn(false);
    },
    pump: function () {
      if (SAVE.busy || !SAVE.q.length) return;
      SAVE.busy = true; var it = SAVE.q[0];
      NET.ask({ t: 'act', act: it.a }).then(function (r) {
        SAVE.q.shift(); if (r.save) SAVE.base = r.save;
        if (!r.ok && /coins|owned|claimed|collected/.test(r.err || '') === false) console.warn('save refused:', it.a.a, r.err);
      }, function () { /* offline: keep it queued; it is sent again after reconnecting */ SAVE.q = []; })
        .then(function () { SAVE.busy = false; if (SAVE.q.length) SAVE.pump(); else SAVE.copyIn(false); });
    },
    // copy the server's save into the game (coins, items, gear, gems, notes, places, daily) and redraw the shop
    copyIn: function (withProfile) {
      var G = SAVE.G, S = G && G.S, b = SAVE.base; if (!S || !b) return;
      S.coins = b.coins; S.own = b.own.slice(); S.eq = JSON.parse(JSON.stringify(b.eq)); S.day = b.day;
      S.gem = b.gem.slice(); S.fcol = b.fcol.slice(); S.disc = b.disc.slice();
      if (withProfile) {
        S.name = b.name; S.col = b.col;
        var st = b.settings || {}; ['turn', 'snapDeg', 'smoothSpd', 'move', 'punch', 'pos'].forEach(function (k) { if (st[k] !== undefined) S[k] = st[k]; });
      }
      try { G.local(); } catch (e) {}
      try { G.redraw(); } catch (e) {}
    }
  };

  // ---------------- what the game and the page can call ----------------
  window.AMB = {
    attach: SAVE.attach,
    changed: function () { SAVE.changed(); },
    online: function () { return NET.open; },
    me: function () { return ME; },
    report: function (target, targetName, reason, details) {
      return NET.ask({ t: 'report', target: target, targetName: targetName, reason: reason, details: details || '' }).then(function (r) { if (!r.ok) throw new Error(r.err); });
    },
    importCode: function (code) {
      return NET.ask({ t: 'act', act: { a: 'import', code: code } }, 20000).then(function (r) {
        if (r.save) { SAVE.base = r.save; SAVE.copyIn(true); }
        if (!r.ok) throw new Error(r.err);
      });
    },
    google: function () { return linkGoogle(); },
    signOut: function () { return fbReady.p.then(function () { return FB.auth.signOut(auth); }).then(function () { try { localStorage.removeItem('am-uid'); } catch (e) {} location.reload(); }); }
  };

  // ---------------- Google: a guest keeps the same player id and progress when linking ----------------
  function linkGoogle() {
    return fbReady.p.then(function () {
      var A = FB.auth, p = new A.GoogleAuthProvider(), u = auth.currentUser;
      if (u && u.isAnonymous) {
        return A.linkWithPopup(u, p).then(function (r) { UI.user(r.user); bar('Google account linked. Your progress is safe.'); setTimeout(function () { bar(''); }, 4000); })
          .catch(function (e) {
            if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment' || e.code === 'auth/cancelled-popup-request')) return A.linkWithRedirect(u, p);
            return handleLinkError(e);
          });
      }
      return A.signInWithPopup(auth, p).catch(function (e) {
        if (e && e.code === 'auth/popup-blocked') return A.signInWithRedirect(auth, p);
        throw e;
      });
    });
  }
  function handleLinkError(e) {
    if (!e) return;
    if (e.code === 'auth/credential-already-in-use' || e.code === 'auth/email-already-in-use') {
      // that Google account already has its own player: switch to it (this guest's progress stays with the guest)
      var cred = FB.auth.GoogleAuthProvider.credentialFromError(e);
      if (cred && confirm('That Google account already has a player. Switch to it? (This guest player stays separate.)')) {
        return FB.auth.signInWithCredential(auth, cred).then(function () { location.reload(); });
      }
      return;
    }
    if (e.code !== 'auth/popup-closed-by-user') bar('Google sign-in failed: ' + (e.code || e.message));
  }

  // ---------------- account bar on the start screen (phone and Quest browser, before entering VR) ----------------
  var UI = {
    el: null, st: null,
    mount: function () {
      if (UI.el) return;
      var card = document.getElementById('card') || document.body, d = document.createElement('div');
      d.id = 'amAccount';
      d.style.cssText = 'margin:0 0 16px;padding:12px 14px;border-radius:14px;background:rgba(63,224,197,.08);border:1px solid rgba(63,224,197,.3);font-size:14px;line-height:1.4;color:#efe9ff';
      d.innerHTML = '<div id="amWho">Signing in...</div><div id="amBtns" style="margin-top:8px"></div><div id="amSt" style="margin-top:6px;color:#e8b0a0;font-size:13px"></div>';
      var h1 = card.querySelector('h1'); if (h1 && h1.nextSibling) card.insertBefore(d, h1.nextSibling); else card.appendChild(d);
      UI.el = d; UI.st = d.querySelector('#amSt');
    },
    btn: function (label, fn) {
      var b = document.createElement('button'); b.type = 'button'; b.textContent = label;
      b.style.cssText = 'padding:9px 16px;margin:0 8px 6px 0;font-size:14px;background:#efe9ff;color:#150c33';
      b.onclick = function () { Promise.resolve().then(fn).catch(function (e) { bar(e && e.message ? e.message : 'Something went wrong'); }); };
      return b;
    },
    user: function (u) {
      UI.mount();
      var who = UI.el.querySelector('#amWho'), bs = UI.el.querySelector('#amBtns'); bs.innerHTML = '';
      if (u.isAnonymous) {
        who.textContent = 'Playing as a guest. Link Google to keep your monkey on every device.';
        bs.appendChild(UI.btn('Link Google account', linkGoogle));
      } else {
        who.textContent = 'Signed in as ' + (u.displayName || u.email || 'Google player');
        bs.appendChild(UI.btn('Sign out', function () { if (confirm('Sign out? You can sign back in with Google any time.')) return AMB.signOut(); }));
      }
      bs.appendChild(UI.btn('Transfer progress', function () {
        var c = prompt('Paste the transfer code from the claude.ai version of the game (one time only):');
        if (!c) return;
        bar('Transferring...');
        return AMB.importCode(c).then(function () { bar('Progress transferred!'); });
      }));
      bs.appendChild(UI.btn('My player ID', function () {
        var id = ME ? ME.uid : u.uid;
        if (navigator.clipboard) navigator.clipboard.writeText(id).catch(function () {});
        alert('Your player ID (copied):\n' + id);
      }));
    },
    status: function (t) { UI.mount(); UI.st.textContent = t || ''; }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', UI.mount); else UI.mount();
})();
