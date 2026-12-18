// bishMED service worker: shows reminders when the reminder service wakes the phone, handles the
// Took it / In 15 min buttons on them, and keeps the app working offline.
// What to show is worked out here from the medicines and log saved on this phone (core.js);
// the reminder service only knows the minutes at which to wake it.
importScripts("core.js");

/* ---------- offline + instant open (as in bishTV) ---------- */
var SHELL = "bishmed-shell-v1", FONTS = "bishmed-fonts-v1";
var CORE = ["./", "index.html", "core.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-180.png", "badge-96.png"];

self.addEventListener("install", function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then(function (c) {
    return Promise.all(CORE.map(function (u) {
      return fetch(u, { cache: "reload" }).then(function (r) { if (r.ok) return c.put(u, r); }).catch(function () {});
    }));
  }));
});
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf("bishmed-") === 0 && k !== SHELL && k !== FONTS; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    e.respondWith(caches.open(FONTS).then(function (c) {
      return c.match(req).then(function (hit) {
        return hit || fetch(req).then(function (r) { if (r.ok || r.type === "opaque") c.put(req, r.clone()); return r; });
      });
    }));
    return;
  }
  if (url.origin !== self.location.origin || /\/sw\.js$/.test(url.pathname)) return;
  var isPage = req.mode === "navigate" || /\/(index\.html)?$/.test(url.pathname);
  e.respondWith(caches.open(SHELL).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      var old = isPage && hit ? hit.clone() : null;
      var fresh = fetch(req.url, { cache: "no-cache" }).then(function (r) {
        if (!r.ok) return;
        var copy = r.clone();
        var differs = old ? Promise.all([old.text(), r.clone().text()]).then(function (t) { return t[0] !== t[1]; }) : Promise.resolve(false);
        return differs.then(function (changed) {
          return c.put(req, copy).then(function () {
            if (changed) return new Promise(function (res) { setTimeout(res, 2500); }).then(function () {
              return self.clients.matchAll({ type: "window", includeUncontrolled: true });
            }).then(function (wins) { wins.forEach(function (w) { w.postMessage({ type: "bishmed-update" }); }); });
          });
        });
      });
      e.waitUntil(fresh.catch(function () {}));
      return hit || fetch(req);
    });
  }));
});

/* ---------- reminders ---------- */
function tell() {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (wins) {
    wins.forEach(function (w) { w.postMessage({ type: "bishmed-state" }); });
  });
}
function show(n, data) {
  var opts = { body: n.body, tag: n.tag, renotify: true, icon: "icon-192.png", badge: "badge-96.png", data: data || {} };
  if (n.take) { opts.actions = [{ action: "take", title: "Took it" }, { action: "later", title: "In 15 min" }]; opts.requireInteraction = true; }
  return self.registration.showNotification(n.title, opts);
}

self.addEventListener("push", function (e) {
  e.waitUntil(BM.load().then(function (s) {
    var now = Date.now();
    if (!s) return self.registration.showNotification("bishMED", { body: "Open bishMED to see what's due.", icon: "icon-192.png", badge: "badge-96.png", tag: "bishmed-generic" });
    // anything due from the last few minutes to just ahead, not shown before and still worth showing
    var due = BM.events(s, now - 4 * BM.MIN, now + 90000).filter(function (ev) { return !s.shown[ev.id] && BM.applies(s, ev, now); });
    due.forEach(function (ev) {
      s.shown[ev.id] = now;
      if (ev.kind === "snooze") delete s.snooze[ev.o.key];
      if (ev.kind === "test") delete s.test;
    });
    Object.keys(s.shown).forEach(function (k) { if (s.shown[k] < now - 3 * BM.DAY) delete s.shown[k]; });
    Object.keys(s.snooze).forEach(function (k) { if (s.snooze[k] < now - BM.HOUR) delete s.snooze[k]; });
    var notes = due.map(function (ev) { return show(BM.note(s, ev, now), ev.o ? { key: ev.o.key } : {}); });
    if (!due.length) {
      // the phone must show something for every wake-up; a quiet one that removes itself
      notes.push(self.registration.showNotification("bishMED", { body: "Up to date.", tag: "bishmed-quiet", silent: true, icon: "icon-192.png", badge: "badge-96.png" })
        .then(function () { return self.registration.getNotifications({ tag: "bishmed-quiet" }); })
        .then(function (list) { list.forEach(function (n) { n.close(); }); }));
    }
    return Promise.all(notes)
      .then(function () { return BM.syncWake(s, now, fetch).catch(function () {}); }) // keep the next 7 days booked
      .then(function () { return BM.save(s); })
      .then(tell);
  }));
});

// The buttons on a reminder: "take" logs the dose now, "later" asks again in 15 minutes.
function act(action, key) {
  return BM.load().then(function (s) {
    var o = s && BM.find(s, key), now = Date.now();
    if (!o) return;
    if (action === "take") {
      if (!s.log[key]) s.log[key] = { s: "taken", at: now };
      delete s.snooze[key];
      var m = o.med, body = "Logged at " + BM.clock(s, s.log[key].at) + ".";
      if (m.food === "empty" && m.after) body += " No food until " + BM.clock(s, s.log[key].at + m.after * BM.MIN) + ".";
      return BM.syncWake(s, now, fetch).catch(function () {}).then(function () { return BM.save(s); })
        .then(function () { return self.registration.showNotification(m.name + " taken", { body: body, tag: "bishmed-" + key, silent: true, icon: "icon-192.png", badge: "badge-96.png" }); });
    }
    s.snooze[key] = now + 15 * BM.MIN;
    return BM.syncWake(s, now, fetch).catch(function () {}).then(function () { return BM.save(s); });
  }).then(tell);
}

self.addEventListener("notificationclick", function (e) {
  var n = e.notification, key = n.data && n.data.key;
  n.close();
  if ((e.action === "take" || e.action === "later") && key) { e.waitUntil(act(e.action, key)); return; }
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (wins) {
    for (var i = 0; i < wins.length; i++) if ("focus" in wins[i]) return wins[i].focus();
    return self.clients.openWindow("./#today");
  }));
});

// If the phone renews its push address, book the reminders again under the new one.
self.addEventListener("pushsubscriptionchange", function (e) {
  e.waitUntil(fetch(BM.PUSH + "/key").then(function (r) { return r.json(); }).then(function (k) {
    var b = atob(k.key.replace(/-/g, "+").replace(/_/g, "/")), key = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) key[i] = b.charCodeAt(i);
    return self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }).then(function (sub) {
    return BM.load().then(function (s) {
      if (!s) return;
      s.push = { endpoint: sub.endpoint, sent: {} };
      return BM.syncWake(s, Date.now(), fetch).catch(function () {}).then(function () { return BM.save(s); });
    });
  }).catch(function () {}));
});
