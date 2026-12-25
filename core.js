/* bishMED core: the schedule, no-food windows, reminder times and storage.
   Shared by the app (index.html) and the service worker (sw.js), so both work out the same answers.
   Everything is kept on this device. The reminder service only ever gets "wake this phone at this minute". */
(function (G) {
  "use strict";
  var MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  var PUSH = "https://bishtv-push.perham-ben.workers.dev"; // the same Cloudflare Worker that wakes bishTV
  var COLORS = ["teal", "green", "purple", "yellow", "pink", "orange"];

  function pad(n) { return String(n).padStart(2, "0"); }
  function dkey(d) { d = new Date(d); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); } // local date
  function day0(ms) { var d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  function fromKey(k) { var p = k.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2]); }
  function atTime(d, hm) { var p = hm.split(":").map(Number); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), p[0], p[1]).getTime(); }

  function fresh() {
    return { v: 1, meds: [], log: {}, fx: [], temps: [], prn: [], taken: [], snooze: {}, shown: {},
      set: { remind: true, fast: true, eat: true, follow: 30, h12: false, theme: "auto", feverAt: 38 },
      push: { endpoint: "", sent: {} } };
  }
  /* A medicine: { id, name, dose, color, times ["10:00"], days [] (every day) or weekday numbers (0 = Sunday),
     food "empty" | "with" | "none", before and after (minutes with no food), notes,
     periods [[first day, day it stopped or null]], deleted, replaced (the id of the version that took over) }.
     A change of times or days starts a new version, so the history keeps the times that applied back then. */
  function seed(now) {
    var s = fresh();
    s.meds.push({ id: "m1", name: "Tablets", dose: "", color: "teal", times: ["10:00"], days: [], food: "empty", before: 60, after: 120, notes: "", periods: [[dkey(now || Date.now()), null]] });
    return s;
  }
  function norm(s) {
    var f = fresh();
    if (!s || typeof s !== "object" || !Array.isArray(s.meds)) return null;
    for (var k in f) if (s[k] == null) s[k] = f[k];
    s.set = Object.assign(f.set, s.set);
    s.push = Object.assign(f.push, s.push);
    if (!s.push.sent || typeof s.push.sent !== "object") s.push.sent = {};
    return s;
  }

  /* ---------- the schedule ---------- */
  function medById(s, id) { for (var i = 0; i < s.meds.length; i++) if (s.meds[i].id === id) return s.meds[i]; return null; }
  function dose(s, m, d, hm) { var dk = dkey(d), key = m.id + "|" + dk + "|" + hm; return { key: key, med: m, t: atTime(d, hm), date: dk, hm: hm, log: s.log[key] || null }; }
  function onDay(m, d) {
    var dk = dkey(d);
    if (m.days && m.days.length && m.days.indexOf(d.getDay()) < 0) return false;
    return (m.periods || []).some(function (p) { return dk >= p[0] && (!p[1] || dk < p[1]); });
  }
  // Every dose scheduled on one local day, in time order.
  function doses(s, when) {
    var d = day0(+when), out = [];
    s.meds.forEach(function (m) { if (onDay(m, d)) m.times.forEach(function (hm) { out.push(dose(s, m, d, hm)); }); });
    return out.sort(function (a, b) { return a.t - b.t || a.med.name.localeCompare(b.med.name); });
  }
  function range(s, from, to) {
    var out = [];
    for (var d = day0(from); d.getTime() <= to; d = addDays(d, 1)) out = out.concat(doses(s, d));
    return out.filter(function (o) { return o.t >= from && o.t <= to; });
  }
  function find(s, key) {
    var p = key.split("|"), m = medById(s, p[0]);
    return m && p.length === 3 ? dose(s, m, fromKey(p[1]), p[2]) : null;
  }
  // taken | skipped | upcoming | due (its first hour) | late (not logged after that)
  function status(o, now) { if (o.log) return o.log.s; if (now < o.t) return "upcoming"; if (now < o.t + HOUR) return "due"; return "late"; }

  /* ---------- no-food windows ----------
     A dose to take on an empty stomach has a window from `before` minutes ahead of it to `after` minutes after it.
     Once it is logged as taken, the window ends `after` minutes after the time it was taken. A skipped dose has none. */
  function windows(s, now) {
    var out = [];
    range(s, now - 2 * DAY, now + 2 * DAY).forEach(function (o) {
      var m = o.med;
      if (m.food !== "empty" || (!m.before && !m.after) || (o.log && o.log.s === "skipped")) return;
      var took = o.log && o.log.s === "taken" ? o.log.at : null, T = took || o.t;
      out.push({ o: o, start: Math.min(o.t, T) - m.before * MIN, end: T + m.after * MIN, taken: !!took });
    });
    return out.sort(function (a, b) { return a.start - b.start; });
  }
  function blocks(ws) {
    var out = [];
    ws.forEach(function (w) {
      var last = out[out.length - 1];
      if (last && w.start <= last.end) { last.end = Math.max(last.end, w.end); last.ws.push(w); }
      else out.push({ start: w.start, end: w.end, ws: [w] });
    });
    return out;
  }
  // Can you eat now, and until when (or from when)?
  function food(s, now) {
    var b = blocks(windows(s, now)), cur = null, next = null;
    b.forEach(function (x) { if (x.start <= now && now < x.end) cur = x; else if (x.start > now && !next) next = x; });
    return cur ? { ok: false, until: cur.end, block: cur, blocks: b } : { ok: true, until: next ? next.start : null, block: next, blocks: b };
  }

  /* ---------- reminders ---------- */
  function events(s, from, to) {
    var out = [], st = s.set;
    range(s, from - DAY, to + DAY).forEach(function (o) {
      var m = o.med, empty = m.food === "empty";
      if (st.fast && empty && m.before > 0) out.push({ id: "f|" + o.key, at: o.t - m.before * MIN, o: o, kind: "fast" });
      if (st.remind) out.push({ id: "d|" + o.key, at: o.t, o: o, kind: "dose" });
      if (st.follow > 0) out.push({ id: "l|" + o.key, at: o.t + st.follow * MIN, o: o, kind: "follow" });
      if (st.eat && empty && m.after > 0 && o.log && o.log.s === "taken") out.push({ id: "e|" + o.key + "|" + o.log.at, at: o.log.at + m.after * MIN, o: o, kind: "eat" });
    });
    Object.keys(s.snooze || {}).forEach(function (key) {
      var o = find(s, key), t = s.snooze[key];
      if (o) out.push({ id: "z|" + key + "|" + t, at: t, o: o, kind: "snooze" });
    });
    if (s.test) out.push({ id: "t|" + s.test, at: s.test, o: null, kind: "test" });
    return out.filter(function (e) { return e.at >= from && e.at <= to; }).sort(function (a, b) { return a.at - b.at; });
  }
  // Is a reminder still worth showing when its moment comes?
  function applies(s, e, now) {
    if (e.kind === "test") return true;
    if (e.kind === "eat") return food(s, now + 1000).ok;
    return !e.o.log;
  }
  function clock(s, ms) {
    var d = new Date(ms), h = d.getHours(), m = pad(d.getMinutes());
    return s.set.h12 ? (h % 12 || 12) + ":" + m + (h < 12 ? "am" : "pm") : pad(h) + ":" + m;
  }
  function note(s, e, now) {
    if (e.kind === "test") return { title: "bishMED reminders are working", body: "This is the test you asked for. Dose reminders will look like this.", tag: "bishmed-test" };
    var m = e.o.med, t = clock(s, e.o.t), what = m.name + (m.dose ? " · " + m.dose : ""), f;
    if (e.kind === "fast") { f = food(s, now + 1000); return { title: "No food from now", body: m.name + " at " + t + ". You can eat again from " + clock(s, f.ok ? e.o.t + m.after * MIN : f.until) + ".", tag: "bishmed-food" }; }
    if (e.kind === "eat") return { title: "Food OK again", body: "Your no-food time after " + m.name + " has ended.", tag: "bishmed-food" };
    var rule = m.food === "empty" && m.after ? " No food for " + span(m.after * MIN) + " after taking it." : m.food === "with" ? " Take it with food." : "";
    if (e.kind === "follow") return { title: what, body: "Due at " + t + " and not logged yet.", tag: "bishmed-" + e.o.key, take: true };
    return { title: what, body: "Due at " + t + "." + rule, tag: "bishmed-" + e.o.key, take: true };
  }
  function span(ms) {
    var m = Math.round(ms / MIN), h = Math.floor(m / 60), r = m % 60;
    return h ? h + " h" + (r ? " " + r + " min" : "") : r + " min";
  }

  /* The reminder service wakes the phone at whole minutes. The app (and the service worker after each wake-up)
     keeps the next 8 or so days booked, adding new minutes and cancelling ones that are no longer needed. */
  function wakeTimes(s, now) {
    var seen = {}, any = false, reach = now + 8.5 * DAY; // the service accepts up to 9 days ahead
    events(s, now + 30000, reach).forEach(function (e) { seen[Math.floor(e.at / MIN) * MIN] = 1; any = true; });
    // Nothing to remind about within reach, but a medicine starts later: book one quiet wake-up a few days on,
    // so the service worker books its reminders once they come within reach.
    if (!any && range(s, reach, now + 60 * DAY).length) { var d = day0(now + 8 * DAY); seen[new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime()] = 1; }
    return Object.keys(seen).map(Number).sort(function (a, b) { return a - b; }).slice(0, 120);
  }
  function syncWake(s, now, fetchFn) {
    var p = s.push, want = {}, jobs = [];
    if (!p.endpoint) return Promise.resolve(false);
    wakeTimes(s, now).forEach(function (t) { want[t] = 1; });
    Object.keys(p.sent).forEach(function (k) {
      if (+k < now - 5 * MIN) delete p.sent[k];                      // already happened
      else if (!want[k]) jobs.push(["DELETE", +k, p.sent[k]]);       // no longer needed
    });
    Object.keys(want).forEach(function (k) { if (!(k in p.sent)) jobs.push(["POST", +k, +k]); });
    var send = function (method, at) {
      return fetchFn(PUSH + "/remind", { method: method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: p.endpoint, at: at }) })
        .then(function (r) { if (!r.ok) throw new Error("Reminder service said " + r.status); return r.json(); });
    };
    return jobs.reduce(function (chain, j) {
      return chain.then(function () {
        return send(j[0], j[2]).then(function (res) { if (j[0] === "POST") p.sent[j[1]] = res.at; else delete p.sent[j[1]]; });
      });
    }, Promise.resolve()).then(function () { return jobs.length > 0; });
  }

  /* ---------- storage (IndexedDB, shared by the app and the service worker) ---------- */
  var memory = null;
  function db() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open("bishmed", 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("kv"); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function load() {
    return db().then(function (d) {
      return new Promise(function (res) {
        var q = d.transaction("kv").objectStore("kv").get("state");
        q.onsuccess = function () { res(q.result); };
        q.onerror = function () { res(null); };
      });
    }).catch(function () { return memory; }).then(function (v) { return norm(v); });
  }
  function save(s) {
    memory = s;
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction("kv", "readwrite"); t.objectStore("kv").put(JSON.parse(JSON.stringify(s)), "state");
        t.oncomplete = res; t.onerror = function () { rej(t.error); };
      });
    }).catch(function () {});
  }

  G.BM = { MIN: MIN, HOUR: HOUR, DAY: DAY, PUSH: PUSH, COLORS: COLORS, pad: pad, dkey: dkey, day0: day0, addDays: addDays, fromKey: fromKey,
    fresh: fresh, seed: seed, norm: norm, medById: medById, doses: doses, range: range, find: find, status: status,
    windows: windows, blocks: blocks, food: food, events: events, applies: applies, note: note, clock: clock, span: span,
    wakeTimes: wakeTimes, syncWake: syncWake, load: load, save: save };
})(typeof self !== "undefined" ? self : this);
