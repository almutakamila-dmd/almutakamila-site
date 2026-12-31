import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getStore } from "@netlify/blobs";

/* ---------------------------------------------------------------------------
   Storage namespacing
   Site-wide Blobs stores are shared across every deploy of a site, so a draft
   deploy must never write where production reads. The store name is derived
   from the deploy the request is served by:
     - published (production) deploy  -> "site"      (the real content)
     - anything else (draft/preview)  -> "draft-<deploy id>"  (throwaway)
   When the deploy context is unknown we fall back to a draft store, so an
   unexpected environment can never write to production by accident.
--------------------------------------------------------------------------- */
const LOCAL_DIR = process.env.LOCAL_STORE_DIR || "";
function localStore(name) {
  const root = path.join(LOCAL_DIR, name.replace(/[^a-zA-Z0-9_-]/g, "_"));
  const p = (k) => path.join(root, Buffer.from(k).toString("hex"));
  return {
    async get(k, opts) {
      const type = opts && opts.type;
      try {
        const b = fs.readFileSync(p(k));
        return type === "arrayBuffer" ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b.toString("utf8");
      } catch { return null; }
    },
    async set(k, v) { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(p(k), typeof v === "string" ? v : Buffer.from(v)); },
    async delete(k) { try { fs.unlinkSync(p(k)); } catch {} }
  };
}
const PROD_HOSTS = /^(www\.)?almutakamila-decor\.com$/i;
function deployInfo(context, host) {
  const d = (context && context.deploy) || null;
  const id = (d && (d.id || d.deployId)) || "unknown";
  const published = !!(d && d.published === true);
  const ctxName = (d && d.context) || "";
  // Production is the published deploy, and always anything served on the live
  // domain. Everything else gets a throwaway store, so a draft can never write
  // where the live site reads.
  const isProduction = published || PROD_HOSTS.test(String(host || ""));
  return { id, published, context: ctxName, isProduction };
}
/* --------- GitHub-repo storage backend (used when Blobs is unavailable) ---------
   Netlify Blobs is not provisioned for this site, so the panel can instead keep
   its state in the site's own GitHub repository: one JSON document per store
   name, written through the Contents API with a token limited to that repo.
   Every write is a commit, so the panel's history is visible and reversible.
   Enabled only when GITHUB_STORE_TOKEN is set; otherwise Blobs is used as before.
--------------------------------------------------------------------------- */
/* storage backend: repo, branch and token come from GITHUB_STORE_REPO, GITHUB_STORE_BRANCH and GITHUB_STORE_TOKEN (env only). */
const GH_TOKEN = process.env.GITHUB_STORE_TOKEN || "";
const GH_REPO = process.env.GITHUB_STORE_REPO || "almutakamila-dmd/almutakamila-site";
const GH_API = process.env.GITHUB_API_BASE || "https://api.github.com";
const GH_BRANCH = process.env.GITHUB_STORE_BRANCH || "content";
const ghCache = new Map();

async function ghFetch(path, opts) {
  const r = await fetch(`${GH_API}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "almutakamila-admin",
      "Content-Type": "application/json",
      ...(opts && opts.headers ? opts.headers : {})
    }
  });
  return r;
}

async function ghLoad(name) {
  const cached = ghCache.get(name);
  if (cached) return cached;
  const path = `/repos/${GH_REPO}/contents/store-${name}.json?ref=${GH_BRANCH}`;
  const r = await ghFetch(path);
  let doc = {}, sha = null;
  if (r.status === 200) {
    const j = await r.json();
    sha = j.sha;
    try { doc = JSON.parse(Buffer.from(j.content, "base64").toString("utf8")); } catch { doc = {}; }
  } else if (r.status !== 404) {
    throw new Error("store load failed: " + r.status);
  }
  const entry = { doc, sha, name };
  ghCache.set(name, entry);
  return entry;
}

async function ghSave(entry, message) {
  const path = `/repos/${GH_REPO}/contents/store-${entry.name}.json`;
  const body = {
    message,
    content: Buffer.from(JSON.stringify(entry.doc)).toString("base64"),
    branch: GH_BRANCH,
    ...(entry.sha ? { sha: entry.sha } : {})
  };
  const r = await ghFetch(path, { method: "PUT", body: JSON.stringify(body) });
  if (r.status === 409 || r.status === 422) {
    const fresh = await ghFetch(path);
    if (fresh.status === 200) {
      const j = await fresh.json();
      entry.sha = j.sha;
      const body2 = { ...body, sha: entry.sha };
      delete body2.branch;
      const r2 = await ghFetch(path, { method: "PUT", body: JSON.stringify(body2) });
      if (!r2.ok) throw new Error("store save failed: " + r2.status);
      const j2 = await r2.json();
      entry.sha = j2.content && j2.content.sha;
      return;
    }
    throw new Error("store save conflict");
  }
  if (!r.ok) throw new Error("store save failed: " + r.status);
  const j = await r.json();
  entry.sha = j.content && j.content.sha;
}

function githubStore(name) {
  return {
    async get(k, opts) {
      const { doc } = await ghLoad(name);
      const v = doc[k];
      if (v === undefined || v === null) return null;
      const type = opts && opts.type;
      if (v && typeof v === "object" && typeof v.__b64 === "string") {
        const buf = Buffer.from(v.__b64, "base64");
        return type === "arrayBuffer" ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf.toString("utf8");
      }
      return typeof v === "string" ? v : JSON.stringify(v);
    },
    async set(k, v) {
      const entry = await ghLoad(name);
      if (typeof v === "string") entry.doc[k] = v;
      else {
        const buf = Buffer.from(v);
        entry.doc[k] = { __b64: buf.toString("base64") };
      }
      await ghSave(entry, `admin: set ${k}`);
    },
    async delete(k) {
      const entry = await ghLoad(name);
      if (k in entry.doc) { delete entry.doc[k]; await ghSave(entry, `admin: delete ${k}`); }
    }
  };
}

const _stores = new Map();
function storeFor(context, host) {
  const info = deployInfo(context, host);
  const name = info.isProduction ? "site" : `draft-${info.id}`;
  if (!_stores.has(name)) {
    _stores.set(name, LOCAL_DIR ? localStore(name) : (GH_TOKEN ? githubStore(name) : getStore({ name, consistency: "strong" })));
  }
  return { st: _stores.get(name), name, ...info };
}

/* ---------------- helpers ---------------- */
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const now = () => new Date().toISOString();
const PBKDF2_ITER = 120000;
const RECOVERY_COUNT = 4;
/* One-time setup tokens. Production and draft use different tokens, and each is
   only accepted by its own kind of deploy, so a draft test can never claim the
   production panel and a leaked draft token cannot initialize production. */
const SETUP_HASH_PROD = "6c942db610ecaff947c17e2dfd49091e0d69e49a30eead88ad1243453fd35287";
const SETUP_HASH_DRAFT = "2e0295c987db956cf631a6f9ed44c0028e8b1c6b09fd5d5a3ceb99ebbf8ad1bf";

function hashPass(pass, salt) {
  return crypto.pbkdf2Sync(String(pass), Buffer.from(salt, "hex"), PBKDF2_ITER, 32, "sha256").toString("hex");
}
function jsonResponse(status, obj, extra) {
  const h = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  for (const [k, v] of Object.entries(extra || {})) h.append(k, v);
  return new Response(JSON.stringify(obj), { status, headers: h });
}
function readCookie(req, name) {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}
/* Session signing key. It is never written to the store, because the store lives in a
   public repo. It is derived from a secret that only exists in the function environment,
   so anyone reading the repo cannot mint a session cookie. Rotating that environment
   secret rotates every session. */
function sessionKey() {
  const src = process.env.SESSION_SECRET || process.env.GITHUB_STORE_TOKEN || "";
  if (!src || src.length < 16) throw new Error("session key unavailable");
  return crypto.createHash("sha256").update("panel-session-v1|" + src).digest("hex");
}
async function getSecret() { return sessionKey(); }
/* One-time cleanup: drop the old public signing key from the store and make sure the
   session epoch is non-zero so every cookie minted before the rotation is rejected. */
let cleaned = false;
async function cleanupStore(st) {
  if (cleaned) return;
  try {
    if (await st.get("secret")) await st.delete("secret");
    const e = await st.get("epoch");
    if (e === null || e === undefined || e === "") await st.set("epoch", "1");
    cleaned = true;
  } catch (err) { /* leave the flag unset so it retries on the next request */ }
}
function sign(payload, secret) { return crypto.createHmac("sha256", secret).update(payload).digest("hex"); }
async function makeCookie(st, epoch) {
  const secret = await getSecret();
  const payload = Buffer.from(JSON.stringify({ e: epoch, exp: Date.now() + 30 * 864e5 })).toString("base64url");
  return `adm=${payload}.${sign(payload, secret)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
}
async function isAuthed(st, req) {
  const raw = readCookie(req, "adm");
  if (!raw) return false;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return false;
  const secret = await getSecret();
  const expect = sign(payload, secret);
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  let d; try { d = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return false; }
  if (!d || d.exp < Date.now()) return false;
  const epoch = Number(await st.get("epoch")) || 0;
  return Number(d.e) === epoch;
}
async function rateLimit(st, ip, bucket = "login") {
  const key = `rl/${bucket}/${sha(ip).slice(0, 32)}`;
  const raw = await st.get(key);
  const rec = raw ? JSON.parse(raw) : { n: 0, until: 0 };
  const t = Date.now();
  if (rec.until && t < rec.until) return { blocked: true, mins: Math.ceil((rec.until - t) / 60000) };
  if (rec.until && t >= rec.until) { rec.n = 0; rec.until = 0; }
  return { blocked: false, rec, key };
}
async function bumpLimit(st, ip, bucket = "login") {
  const r = await rateLimit(st, ip, bucket);
  if (r.blocked) return r;
  const rec = r.rec; rec.n += 1;
  if (rec.n >= 8) { rec.until = Date.now() + 15 * 60000; rec.n = 0; }
  await st.set(r.key, JSON.stringify(rec));
  return r;
}
async function clearLimit(st, ip, bucket = "login") {
  await st.delete(`rl/${bucket}/${sha(ip).slice(0, 32)}`);
}
async function mintRecovery(st) {
  const codes = [], recs = [];
  for (let i = 0; i < RECOVERY_COUNT; i++) {
    const c = "rec-" + crypto.randomBytes(9).toString("base64url");
    codes.push(c);
    recs.push({ h: sha(c), used: false });
  }
  await st.set("rec", JSON.stringify(recs));
  return codes;
}

/* ---------------- content validation ---------------- */
const TEXT_KEYS = ["title", "tagline", "heroLead", "servicesTitle", "servicesLead", "reviewsTitle", "reviewsLead", "contactLead", "address", "footerNote", "addressLabel", "hoursLabel"];
const MAX = { reviews: 40, services: 20, photos: 24, text: 600 };
function cleanContent(input) {
  const src = input && typeof input === "object" ? input : {};
  const ar = src.ar && typeof src.ar === "object" ? src.ar : {};
  const out = { ar: {} };
  for (const k of TEXT_KEYS) if (typeof ar[k] === "string") out.ar[k] = ar[k].slice(0, MAX.text).trim();
  if (Array.isArray(ar.hours)) {
    out.ar.hours = ar.hours.slice(0, 14)
      .map(h => (Array.isArray(h) ? [String(h[0] || "").slice(0, 30).trim(), String(h[1] || "").slice(0, 40).trim()] : null))
      .filter(h => h && h[0] && h[1]);
  }
  if (typeof ar.rating === "string" && /^[0-9.]+$/.test(ar.rating)) out.ar.rating = ar.rating.slice(0, 4);
  if (Number.isFinite(Number(src.reviewCount))) out.reviewCount = Math.max(0, Math.min(100000, Math.floor(Number(src.reviewCount))));
  const rvSrc = Array.isArray(ar.reviews) ? ar.reviews : (Array.isArray(src.reviews) ? src.reviews : null);
  if (rvSrc) out.reviews = rvSrc.slice(0, MAX.reviews).map(r => ({ quote: String(r && r.quote || "").slice(0, 1200).trim(), name: String(r && r.name || "").slice(0, 80).trim() })).filter(r => r.quote && r.name);
  const svcSrc = Array.isArray(ar.services) ? ar.services : (Array.isArray(src.services) ? src.services : null);
  if (svcSrc) out.services = svcSrc.slice(0, MAX.services).map(s => (typeof s === "string" ? s : String(s && s.title || "")).slice(0, 120).trim()).filter(Boolean);
  if (Array.isArray(src.photos)) out.photos = src.photos.slice(0, MAX.photos).map(p => ({ url: String(p && p.url || "").slice(0, 200), caption: String(p && p.caption || "").slice(0, 200) })).filter(p => /^\/api\/img\/[a-zA-Z0-9_-]+$/.test(p.url));
  if (src.phones && typeof src.phones === "object") {
    const wa = String(src.phones.whatsapp || "").replace(/[^0-9]/g, "").slice(0, 15);
    const land = String(src.phones.landline || "").slice(0, 24).trim();
    const mob = String(src.phones.mobileDisplay || "").slice(0, 24).trim();
    out.phones = {};
    if (wa) out.phones.whatsapp = wa;
    if (land) out.phones.landline = land;
    if (mob) out.phones.mobileDisplay = mob;
  }
  return out;
}
async function readHead(st) {
  const head = Number(await st.get("head")) || 0;
  if (!head) return { head: 0, content: null, versions: [] };
  const raw = await st.get(`v/${head}`);
  const parsed = raw ? JSON.parse(raw) : null;
  const idx = JSON.parse((await st.get("index")) || "[]");
  return { head, content: parsed ? parsed.content : null, versions: idx };
}
async function writeVersion(st, content, note) {
  const { head, versions } = await readHead(st);
  const n = head + 1;
  await st.set(`v/${n}`, JSON.stringify({ content, note: note || "", at: now() }));
  const idx = [{ n, at: now(), note: note || "" }, ...versions].slice(0, 20);
  await st.set("index", JSON.stringify(idx));
  await st.set("head", String(n));
  for (const v of versions.slice(19)) { if (v && v.n) await st.delete(`v/${v.n}`); }
  return n;
}

/* ---------------- handler (modern Netlify Functions API) ---------------- */
const handlerModern = async (req, context) => {
  const method = (req.method || "GET").toUpperCase();
  const url = new URL(req.url);
  const { st, name: storeName, id: deployId, published, context: deployContext } = storeFor(context, url.hostname);
  const sub = url.pathname.replace(/^\/api\/?/, "").replace(/^\/?\.netlify\/functions\/api\/?/, "");
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  let body = {};
  if (method !== "GET" && method !== "HEAD") {
    const raw = await req.text();
    if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
  }

  try {
    await getSecret();
    await cleanupStore(st);

    if (sub === "env" && method === "GET") {
      return jsonResponse(200, {
        store: storeName, deployId, published, deployContext, host: url.hostname,
        hasBlobsCtx: !!process.env.NETLIFY_BLOBS_CONTEXT,
        storeRepo: GH_REPO, storeBranch: GH_BRANCH, hasStoreToken: !!GH_TOKEN, hasSessionSecret: !!process.env.SESSION_SECRET,
        node: process.version
      });
    }

    if (sub === "content" && method === "GET") {
      const { head, content } = await readHead(st);
      return jsonResponse(200, { version: head, content: content || null, store: storeName });
    }

    if (sub.startsWith("img/") && method === "GET") {
      const id = sub.slice(4).replace(/[^a-zA-Z0-9_-]/g, "");
      const buf = await st.get(`img/${id}`, { type: "arrayBuffer" });
      if (!buf) return jsonResponse(404, { error: "not found" });
      const type = (await st.get(`imgtype/${id}`)) || "image/jpeg";
      return new Response(Buffer.from(buf), { status: 200, headers: { "content-type": type, "cache-control": "public, max-age=31536000, immutable" } });
    }

    if (sub === "state" && method === "GET") {
      const authed = await isAuthed(st, req);
      const passExists = !!(await st.get("pass"));
      const { head, content, versions } = await readHead(st);
      return jsonResponse(200, { authed, passExists, version: head, content: content || null, versions: authed ? versions : [], store: storeName });
    }

    if (sub === "setup" && method === "POST") {
      const rl = await rateLimit(st, ip, "setup");
      if (rl.blocked) return jsonResponse(429, { error: "locked", mins: rl.mins });
      if (await st.get("pass")) return jsonResponse(409, { error: "already_set" });
      const expected = published ? SETUP_HASH_PROD : SETUP_HASH_DRAFT;
      const token = String(body.token || "");
      if (!expected || expected.startsWith("__") || sha(token) !== expected) { await bumpLimit(st, ip, "setup"); return jsonResponse(403, { error: "bad_token" }); }
      const pass = String(body.passcode || "");
      if (pass.length < 6) return jsonResponse(400, { error: "weak", message: "الرمز قصير" });
      const salt = crypto.randomBytes(16).toString("hex");
      await st.set("pass", JSON.stringify({ salt, hash: hashPass(pass, salt), iter: PBKDF2_ITER, at: now() }));
      await st.set("used/setup", "1");
      await clearLimit(st, ip, "setup");
      const recovery = await mintRecovery(st);
      return jsonResponse(200, { ok: true, recovery }, { "set-cookie": await makeCookie(st, Number(await st.get("epoch")) || 0) });
    }

    if (sub === "reset" && method === "POST") {
      const rl = await rateLimit(st, ip, "reset");
      if (rl.blocked) return jsonResponse(429, { error: "locked", mins: rl.mins });
      const h = sha(String(body.code || "").trim());
      let recs = [];
      try { recs = JSON.parse((await st.get("rec")) || "[]"); } catch { recs = []; }
      const hit = recs.find(r => r && r.h === h);
      if (!hit) { await bumpLimit(st, ip, "reset"); return jsonResponse(403, { error: "bad_code" }); }
      if (hit.used) return jsonResponse(409, { error: "used_code" });
      const pass = String(body.passcode || "");
      if (pass.length < 6) return jsonResponse(400, { error: "weak", message: "الرمز قصير" });
      const salt = crypto.randomBytes(16).toString("hex");
      await st.set("pass", JSON.stringify({ salt, hash: hashPass(pass, salt), iter: PBKDF2_ITER, at: now() }));
      hit.used = true;
      await st.set("rec", JSON.stringify(recs));
      await st.set("epoch", String((Number(await st.get("epoch")) || 0) + 1));
      await clearLimit(st, ip, "reset");
      const recovery = await mintRecovery(st);
      return jsonResponse(200, { ok: true, recovery }, { "set-cookie": await makeCookie(st, Number(await st.get("epoch")) || 0) });
    }

    if (sub === "login" && method === "POST") {
      const rl = await rateLimit(st, ip);
      if (rl.blocked) return jsonResponse(429, { error: "locked", mins: rl.mins });
      const rec = JSON.parse((await st.get("pass")) || "null");
      if (!rec) return jsonResponse(409, { error: "no_pass" });
      const ok = crypto.timingSafeEqual(Buffer.from(hashPass(String(body.passcode || ""), rec.salt), "hex"), Buffer.from(rec.hash, "hex"));
      if (!ok) { await bumpLimit(st, ip); return jsonResponse(401, { error: "bad_pass" }); }
      await clearLimit(st, ip);
      return jsonResponse(200, { ok: true }, { "set-cookie": await makeCookie(st, Number(await st.get("epoch")) || 0) });
    }

    if (sub === "logout" && method === "POST") {
      return jsonResponse(200, { ok: true }, { "set-cookie": "adm=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
    }

    if (sub === "save" && method === "POST") {
      if (!(await isAuthed(st, req))) return jsonResponse(401, { error: "auth" });
      const clean = cleanContent(body.content);
      const n = await writeVersion(st, clean, String(body.note || "").slice(0, 80));
      return jsonResponse(200, { ok: true, version: n, store: storeName });
    }

    if (sub === "undo" && method === "POST") {
      if (!(await isAuthed(st, req))) return jsonResponse(401, { error: "auth" });
      const target = Number(body.version);
      if (!target) return jsonResponse(400, { error: "bad_version" });
      const raw = await st.get(`v/${target}`);
      if (!raw) return jsonResponse(404, { error: "no_version" });
      const prev = JSON.parse(raw);
      const n = await writeVersion(st, prev.content, `undo to ${target}`);
      return jsonResponse(200, { ok: true, version: n, content: prev.content });
    }

    if (sub === "upload" && method === "POST") {
      if (!(await isAuthed(st, req))) return jsonResponse(401, { error: "auth" });
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(body.data || ""));
      if (!m) return jsonResponse(400, { error: "bad_image" });
      const buf = Buffer.from(m[2], "base64");
      if (buf.length > 6 * 1024 * 1024) return jsonResponse(413, { error: "too_big" });
      const id = crypto.randomBytes(9).toString("hex");
      await st.set(`img/${id}`, buf);
      await st.set(`imgtype/${id}`, m[1]);
      return jsonResponse(200, { ok: true, url: `/api/img/${id}` });
    }

    return jsonResponse(404, { error: "no_route", sub });
  } catch (e) {
    return jsonResponse(500, { error: "server", message: String((e && e.message) || e) });
  }
};

export const config = { path: "/api/*" };

/* ---------------- legacy Lambda-compat entry (zip uploads) ---------------- */
export const handler = async (event) => {
  const h = event.headers || {};
  const host = h.host || h.Host || "localhost";
  const proto = h["x-forwarded-proto"] || "https";
  const qs = event.rawQuery ? "?" + event.rawQuery : (event.rawQueryString ? "?" + event.rawQueryString : "");
  const pth = event.path || event.rawPath || "/";
  const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, "base64") : event.body) : undefined;
  const method = (event.httpMethod || event.requestContext?.http?.method || "GET").toUpperCase();
  const req = new Request(`${proto}://${host}${pth}${qs}`, { method, headers: h, body: ["GET", "HEAD"].includes(method) ? undefined : body });
  const m = /^([0-9a-f]{24})--/.exec(host);
  const deploy = m ? { id: m[1], published: false, context: "deploy-preview" } : { id: "prod", published: true, context: "production" };
  const res = await handlerModern(req, { ip: h["x-nf-client-connection-ip"], deploy });
  const headers = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const out = { statusCode: res.status, headers, body: await res.text() };
  if (setCookies.length) out.multiValueHeaders = { "set-cookie": setCookies };
  return out;
};
export default handlerModern;
