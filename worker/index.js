// Med Med missed-dose checker on Cloudflare. Every five minutes it reads the family's log and alerts phones
// about a dose nobody has logged, the same way scripts/check_missed.py does on GitHub.
//
// Both can run together: each looks for the alert's marker in Firestore first, and notifications carry the
// same tag, so a phone shows one. This one writes the marker only after a phone took the alert, so if it
// can't send, the GitHub checker still will.
//
// MODE "watch" works out alerts and compares with GitHub's, sending nothing. "live" sends.
import { decide, plain } from "./checker.js";
import { apnsJwt, apnsKey, apnsPayload, vapidKey, webPush } from "./push.js";

const APNS = "https://api.push.apple.com/3/device/", TOPIC = "ca.davidalleyne.medmed", TEAM = "M8GX2N7YR2";
const SUBJECT = "mailto:alerts@davidanthonyalleyne-dot.github.io";
const FIRESTORE = "https://firestore.googleapis.com/v1", NEEDED = ["HOUSEHOLD_CODE", "VAPID_PRIVATE_KEY", "APNS_KEY_P8", "APNS_KEY_ID", "ADMIN_KEY"];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
class Oops extends Error {}   // messages that are safe to show: never the code, a dose or a phone

export class Checker {
  constructor(state, env) { this.s = state.storage; this.env = env; this.line = Promise.resolve(); }
  // one check at a time
  fetch(req) { return this.line = this.line.catch(() => {}).then(() => this.handle(new URL(req.url).pathname)); }

  async handle(path) {
    if (path === "/status") return json({ ...(await this.s.get("status") || { ok: false, note: "hasn't run yet" }), mode: this.env.MODE });
    if (path === "/compare") return json(await this.s.get("compare") || { matched: 0, missed: 0, waiting: 0 });
    const was = await this.s.get("status") || {};
    try {
      const did = path === "/test" ? await this.test() : await this.check();
      await this.s.put("status", { ok: true, at: new Date().toISOString(), fails: 0 });
      return json({ ok: true, ...did });
    } catch (e) {
      const note = e instanceof Oops ? e.message : e.name;
      await this.s.put("status", { ok: false, at: new Date().toISOString(), fails: (was.fails || 0) + 1, note });
      return json({ ok: false, note }, 500);
    }
  }

  async api(method, url, body, token) {
    const r = await fetch(url, { method, signal: AbortSignal.timeout(15000), body: body ? JSON.stringify(body) : undefined,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }
  /** The checker's own anonymous sign-in, kept between runs. */
  async signIn() {
    const t = await this.s.get("token") || {}, k = this.env.FIREBASE_KEY;
    if (t.id && t.until > Date.now() + 5 * 60e3) return t.id;
    if (t.refresh) {
      const r = await this.api("POST", `https://securetoken.googleapis.com/v1/token?key=${k}`, { grant_type: "refresh_token", refresh_token: t.refresh });
      if (r.status === 200) { await this.s.put("token", { id: r.body.id_token, refresh: r.body.refresh_token, until: Date.now() + 3600e3 }); return r.body.id_token; }
      if (r.status >= 500 || r.status === 429) throw new Oops(`Firebase sign-in: ${r.status}`);   // a bad moment, not a dead sign-in
    }
    const r = await this.api("POST", `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${k}`, { returnSecureToken: true });
    if (r.status !== 200) throw new Oops(`Firebase sign-in: ${r.status}`);
    await this.s.put("token", { id: r.body.idToken, refresh: r.body.refreshToken, until: Date.now() + 3600e3 });
    return r.body.idToken;
  }
  async open() {
    const missing = NEEDED.filter((k) => !this.env[k]);
    if (missing.length) throw new Oops("missing keys: " + missing.join(", "));
    const house = this.env.HOUSEHOLD_CODE.trim().toUpperCase();
    if (!/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(house)) throw new Oops("HOUSEHOLD_CODE isn't in the right form");
    const token = await this.signIn(), root = `projects/${this.env.FIREBASE_PROJECT}/databases/(default)/documents/households/${house}`;
    const url = (p) => `${FIRESTORE}/${root}/${p}`;
    return {
      get: async (p) => {
        const r = await this.api("GET", url(p), null, token);
        if (r.status === 404) return null;
        if (r.status !== 200) throw new Oops(`Firestore read: ${r.status}`);
        return r.body;
      },
      list: async (c) => {
        const docs = []; let page = "";
        do {
          const r = await this.api("GET", url(`${c}?pageSize=300${page}`), null, token);
          if (r.status !== 200) throw new Oops(`Firestore list: ${r.status}`);
          docs.push(...(r.body.documents || []));
          page = r.body.nextPageToken ? `&pageToken=${encodeURIComponent(r.body.nextPageToken)}` : "";
        } while (page);
        return docs.map((d) => ({ id: d.name.split("/").pop(), ...plain({ mapValue: d }) }));
      },
      mark: async (id) => (await this.api("POST", url(`alerts?documentId=${id}`), { fields: { at: { stringValue: new Date().toISOString() } } }, token)).status,
      drop: (id) => this.api("DELETE", url(`subs/${id}`), null, token),
    };
  }
  async work(fs) {
    const meds = Object.fromEntries((await fs.list("meds")).map(({ id, ...m }) => [id, m])), days = {};
    return decide(Date.now(), meds,
      async (d) => days[d] ??= ((x) => x ? plain({ mapValue: x }).slots || {} : {})(await fs.get(`days/${d}`)),
      async (m) => !!(await this.s.get("sent:" + m)) || !!(await fs.get(`alerts/${m}`)));
  }

  /** Sends one alert to every phone. Returns how many took it and how many are signed up. */
  async send(fs, subs, marker, payload) {
    const vapid = await vapidKey(this.env.VAPID_PRIVATE_KEY, this.env.VAPID_PUBLIC);
    let jwt = await this.s.get("apns");
    if (!jwt || Date.now() - jwt.at > 45 * 60e3) {
      jwt = { t: await apnsJwt(await apnsKey(this.env.APNS_KEY_P8), this.env.APNS_KEY_ID.trim(), TEAM), at: Date.now() };
      await this.s.put("apns", jwt);
    }
    const one = async (sub) => {
      try {
        if (String(sub.endpoint).startsWith(APNS)) {
          const r = await fetch(sub.endpoint, { method: "POST", body: JSON.stringify(apnsPayload(payload)), signal: AbortSignal.timeout(15000), headers: {
            authorization: `bearer ${jwt.t}`, "apns-topic": TOPIC, "apns-push-type": "alert", "apns-priority": "10",
            "apns-expiration": String(Math.floor(Date.now() / 1000) + 3 * 3600), "apns-collapse-id": marker.slice(0, 64), "content-type": "application/json" } });
          const text = await r.text();
          if (r.status === 410 || (r.status === 400 && text.includes("BadDeviceToken"))) { await fs.drop(sub.id); return "gone"; }
          return r.status === 200 ? "sent" : `apple ${r.status}`;
        }
        const r = await webPush(sub, JSON.stringify(payload), vapid, this.env.VAPID_PUBLIC, SUBJECT);
        await r.body?.cancel();
        if (r.status === 404 || r.status === 410) { await fs.drop(sub.id); return "gone"; }
        return r.ok ? "sent" : `web ${r.status}`;
      } catch (e) { return e.name; }
    };
    const res = await Promise.all(subs.map(one));
    return { sent: res.filter((r) => r === "sent").length, phones: res.filter((r) => r !== "gone").length, why: [...new Set(res.filter((r) => r !== "sent" && r !== "gone"))] };
  }

  async check() {
    const fs = await this.open(), { out } = await this.work(fs);
    if (this.env.MODE !== "live") return this.watch(fs, out);
    if (!out.length) return { alerts: 0 };
    const subs = await fs.list("subs"), bad = [];
    for (const { marker, payload } of out) {
      const r = await this.send(fs, subs, marker, payload);
      if (!r.sent && r.phones) { bad.push(...r.why); continue; }   // no marker, so the next run and GitHub's checker try again
      await this.s.put("sent:" + marker, Date.now());
      await fs.mark(marker);
    }
    for (const [k, at] of await this.s.list({ prefix: "sent:" })) if (Date.now() - at > 5 * 864e5) await this.s.delete(k);
    if (bad.length) throw new Oops("no phone took an alert: " + [...new Set(bad)].join(", "));
    return { alerts: out.length };
  }

  /** Watch mode: note each alert this would have sent, then see whether GitHub's checker sent it too. */
  async watch(fs, out) {
    const seen = await this.s.get("seen") || {}, c = await this.s.get("compare") || { matched: 0, missed: 0 };
    for (const { marker } of out) seen[marker] ??= Date.now();
    for (const [m, at] of Object.entries(seen)) {
      if (await fs.get(`alerts/${m}`)) { c.matched++; delete seen[m]; }
      else if (Date.now() - at > 40 * 60e3) { if (out.some((o) => o.marker === m)) c.missed++; delete seen[m]; }   // else it was logged in the meantime
    }
    c.waiting = Object.keys(seen).length;
    await this.s.put({ seen, compare: c });
    return { alerts: 0 };
  }

  /** One test alert to the iPhones, recorded nowhere. */
  async test() {
    const fs = await this.open(), { pet } = await this.work(fs);
    await vapidKey(this.env.VAPID_PRIVATE_KEY, this.env.VAPID_PUBLIC);
    const subs = await fs.list("subs"), phones = subs.filter((s) => String(s.endpoint).startsWith(APNS));
    const r = await this.send(fs, phones, `test${Date.now()}`, { title: "Med Med alerts are working",
      body: `This is a test from the new alert checker. ${pet}'s dose alerts will look like this.`, tag: "test", url: "./#today" });
    if (r.phones && !r.sent) throw new Oops("no iPhone took the test: " + r.why.join(", "));
    return { iphones: r.phones, sent: r.sent, web: subs.length - phones.length };
  }
}

const same = async (a, b) => {   // compares without giving away how much matched
  const h = async (x) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x)));
  const [x, y] = [await h(a), await h(b)]; return x.reduce((d, v, i) => d | (v ^ y[i]), 0) === 0;
};
const ask = (env, path) => env.CHECKER.get(env.CHECKER.idFromName("med-med")).fetch("https://checker" + path);

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(ask(env, "/check").then((r) => { if (!r.ok) throw new Error("check failed"); })); },
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/health") {
      const s = await (await ask(env, "/status")).json(), late = !s.at || Date.now() - Date.parse(s.at) > 20 * 60e3;
      return json({ ok: s.ok && !late, mode: s.mode, late, fails: s.fails || 0 }, s.ok && !late ? 200 : 503);
    }
    if (req.method === "POST" && ["/check", "/test", "/compare"].includes(path)) {
      const key = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!env.ADMIN_KEY || !key || !await same(key, env.ADMIN_KEY)) return json({ error: "no" }, 403);
      return ask(env, path);
    }
    return json({ error: "not here" }, 404);
  },
};
