// The Krivian Bakery Worker. Everything else is the plain site files.
//   /auth/google          -> sends the visitor to Google
//   /auth/callback        -> Google sends them back; we sign them in
//   /auth/me              -> who's signed in ({ user: null } if nobody)
//   /auth/logout          -> signs them out
//   /__krivian/ownerlink  -> the owner types OWNER_PASSWORD to see the site during maintenance
// No database: the sign-in is a cookie signed with a key made from GOOGLE_CLIENT_SECRET,
// so nobody can fake one. It holds only their name, email and picture, for 30 days.

// ---------- Maintenance mode ----------
// While MAINTENANCE is true, visitors see maintenance.html with a "503 Service Unavailable"
// and Retry-After, which tells Google the site is only down for a while: it keeps the pages
// listed and checks back later. robots.txt and the sitemap stay open.
// The owner opens /__krivian/ownerlink, types the OWNER_PASSWORD secret, and sees the whole
// site for one day. To open the site to everyone again, set MAINTENANCE to false and push.
const MAINTENANCE = true;
const OWNER_SECONDS = 24 * 3600; // how long the owner link unlocks the site
const ALWAYS_OPEN = /^\/(?:robots\.txt|sitemap\.xml|logo\.svg|img\/[\w.-]+)$/; // the maintenance page's own files, and what crawlers read

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
const cookie = (req, name) => ((req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)")) || [])[1] || "";
const setCookie = (name, value, seconds) => `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

async function key(env) {
  return crypto.subtle.importKey("raw", enc.encode("krivian-session:" + env.GOOGLE_CLIENT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function sign(env, data) {
  const body = b64u(enc.encode(JSON.stringify(data)));
  return body + "." + b64u(await crypto.subtle.sign("HMAC", await key(env), enc.encode(body)));
}
async function read(env, token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig || !env.GOOGLE_CLIENT_SECRET) return null;
  const raw = Uint8Array.from(fromB64u(sig), (c) => c.charCodeAt(0));
  if (!(await crypto.subtle.verify("HMAC", await key(env), raw, enc.encode(body)))) return null;
  const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(fromB64u(body), (c) => c.charCodeAt(0))));
  return data.exp > Date.now() ? data : null;
}

// ---------- The owner link ----------
const OWNER_COOKIE = "kb_owner_pass";
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
  "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};
const OWNER_HEADERS = {
  ...PAGE_HEADERS, "x-robots-tag": "noindex, nofollow", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function ownerKey(env) {
  return crypto.subtle.importKey("raw", enc.encode("krivian-owner-link:" + env.OWNER_PASSWORD), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
// The owner's pass is "<expiry>.<signature>". Changing OWNER_PASSWORD cancels every pass.
async function ownerPassUntil(env, req) {
  const [exp, sig] = cookie(req, OWNER_COOKIE).split(".");
  if (!env.OWNER_PASSWORD || !/^\d+$/.test(exp || "") || !sig || Number(exp) < Date.now()) return 0;
  try {
    const raw = Uint8Array.from(fromB64u(sig), (c) => c.charCodeAt(0));
    return (await crypto.subtle.verify("HMAC", await ownerKey(env), raw, enc.encode("owner:" + exp))) ? Number(exp) : 0;
  } catch { return 0; }
}
async function samePassword(a, b) {
  // compare fixed-length signatures so the time taken doesn't hint at the password
  const k = await crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.sign("HMAC", k, enc.encode(String(s)))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}
// Wrong passwords per connection, kept 15 minutes in Cloudflare's cache (no database needed).
async function wrongTries(ip, add) {
  if (typeof caches === "undefined" || !caches.default) return 0;
  const k = new Request("https://krivianbakery.com/__krivian/tries/" + encodeURIComponent(ip));
  const hit = await caches.default.match(k).catch(() => null);
  let n = hit ? Number(await hit.text()) || 0 : 0;
  if (add) { n++; await caches.default.put(k, new Response(String(n), { headers: { "cache-control": "max-age=900" } })).catch(() => {}); }
  return n;
}
// A form from our own pages: the browser says so with Origin (or Sec-Fetch-Site when Origin is "null").
const fromThisSite = (req, origin) => {
  const o = req.headers.get("origin");
  return o === origin || ((!o || o === "null") && req.headers.get("sec-fetch-site") === "same-origin");
};

function ownerHTML(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="theme-color" content="#752336"><title>${esc(title)} · Krivian Bakery</title><link rel="icon" href="/logo.svg">
<link href="https://fonts.googleapis.com/css2?family=Pinyon+Script&family=Urbanist:wght@400;700&display=swap" rel="stylesheet">
<style>
  * { box-sizing:border-box; } body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px 16px; font:15px/1.55 "Century Gothic","Urbanist",system-ui,sans-serif; color:#343b4c; background:#f7f2ee; }
  .card { width:100%; max-width:400px; background:#fffdfb; border:1px solid #e8ded7; border-radius:20px; padding:30px 26px; text-align:center; box-shadow:0 20px 50px -30px rgba(117,35,54,.45); }
  .brand { font:400 2.6rem/1 "Pinyon Script",cursive; color:#752336; margin:6px 0 4px; }
  h1 { font-size:1.05rem; text-transform:uppercase; letter-spacing:.06em; color:#555; margin:0 0 10px; }
  p { margin:0 0 14px; } .muted { color:#7a7a7a; font-size:.9rem; }
  input { width:100%; font:inherit; font-size:16px; padding:12px 14px; border-radius:12px; border:1px solid #d9cfc8; margin:4px 0 14px; }
  input:focus { outline:2px solid #752336; outline-offset:1px; border-color:#752336; }
  .btn { display:block; width:100%; font:700 .95rem "Century Gothic","Urbanist",sans-serif; text-transform:uppercase; letter-spacing:.04em; border-radius:999px; border:1.5px solid #752336; padding:12px 18px; cursor:pointer; text-decoration:none; background:transparent; color:#752336; margin-top:10px; }
  .btn.solid { background:#752336; color:#fff; }
  .err { color:#b00020; font-weight:700; } .ok { color:#1d6b3a; font-weight:700; }
  code { background:#f7f2ee; padding:3px 7px; border-radius:6px; font-size:.88rem; }
  form { margin:0; }
</style></head><body><main class="card"><img src="/logo.svg" alt="" width="64" height="64"><div class="brand">Krivian</div>${body}</main></body></html>`;
}

async function ownerLink(req, env, url, origin) {
  const path = url.pathname;
  const page = (title, body, status = 200, extra = {}) => new Response(ownerHTML(title, body), { status, headers: { ...OWNER_HEADERS, ...extra } });
  const go = (to, setCookieValue) => {
    const h = new Headers({ location: to, "cache-control": "no-store" });
    if (setCookieValue !== undefined) h.append("set-cookie", setCookieValue);
    return new Response(null, { status: 303, headers: h });
  };
  const passCookie = (value, seconds) => `${OWNER_COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;

  if (path !== "/__krivian/ownerlink" && path !== "/__krivian/logout") return page("Not found", `<h1>Nothing here</h1><a class="btn" href="/">Go to the website</a>`, 404);
  if (!env.OWNER_PASSWORD) {
    return page("Set a password", `<h1>Almost ready</h1><p>Set the owner password first. In a terminal, in the krivian-bakery folder, run:</p>
      <p><code>npx wrangler secret put OWNER_PASSWORD</code></p><p class="muted">Then type the password you want and press Enter.</p>`, 503);
  }
  if (req.method === "POST" && !fromThisSite(req, origin)) return new Response("Forbidden", { status: 403 });

  if (path === "/__krivian/logout") {
    if (req.method !== "POST") return go("/__krivian/ownerlink");
    return go("/__krivian/ownerlink?out=1", passCookie("", 0));
  }
  const ip = req.headers.get("cf-connecting-ip") || "?";
  if (req.method === "POST") {
    if ((await wrongTries(ip, false)) >= 8) return go("/__krivian/ownerlink?wait=1");
    const form = await req.formData().catch(() => null);
    if (form && (await samePassword(form.get("password") || "", env.OWNER_PASSWORD))) {
      const exp = String(Date.now() + OWNER_SECONDS * 1000);
      const sig = b64u(await crypto.subtle.sign("HMAC", await ownerKey(env), enc.encode("owner:" + exp)));
      return go("/", passCookie(exp + "." + sig, OWNER_SECONDS));
    }
    await wrongTries(ip, true);
    await new Promise((r) => setTimeout(r, 400));
    return go("/__krivian/ownerlink?wrong=1");
  }
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Use GET or POST", { status: 405 });

  const until = await ownerPassUntil(env, req);
  if (until) {
    const left = Math.max(1, Math.round((until - Date.now()) / 3600000));
    return page("Owner", `<h1>You're in</h1>
      <p>${MAINTENANCE ? "The website is in <b>maintenance mode</b>. Visitors see the &ldquo;getting better&rdquo; page, but you can see everything." : "Maintenance mode is <b>off</b>: the website is open to everyone."}</p>
      <p class="muted">Your access lasts about ${left} more hour${left === 1 ? "" : "s"} on this device.</p>
      <a class="btn solid" href="/">Open the website</a>
      <form method="post" action="/__krivian/logout"><button class="btn" type="submit">Log out</button></form>`);
  }
  const note = url.searchParams.has("wrong") ? `<p class="err">That password isn't right.</p>`
    : url.searchParams.has("wait") ? `<p class="err">Too many tries. Please wait 15 minutes.</p>`
    : url.searchParams.has("out") ? `<p class="ok">You're logged out.</p>`
    : `<p>Enter the owner password to see the whole website for one day.</p>`;
  return page("Owner login", `<h1>Owner login</h1>${note}
    <form method="post" action="/__krivian/ownerlink"><input type="password" name="password" aria-label="Password" placeholder="Owner password" autocomplete="current-password" autofocus required>
    <button class="btn solid" type="submit">Unlock the website</button></form>`, 401);
}

async function maintenancePage(req, env) {
  const page = await env.ASSETS.fetch(new Request(new URL("/maintenance", req.url)));
  return new Response(req.method === "HEAD" ? null : page.body, {
    status: 503,
    headers: {
      ...PAGE_HEADERS, "retry-after": "3600", "x-frame-options": "SAMEORIGIN",
      "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'",
    },
  });
}

// A small bar on every page the owner sees during maintenance, so it's clear the site is still closed.
function withOwnerBar(res) {
  if (typeof HTMLRewriter === "undefined" || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  const bar = `<a href="/__krivian/ownerlink" style="position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:9999;background:#1f1f1f;color:#fff;font:700 12px/1.2 system-ui,sans-serif;letter-spacing:.04em;padding:9px 16px;border-radius:999px;box-shadow:0 8px 24px rgba(0,0,0,.35);text-decoration:none;white-space:nowrap">&#128274; Maintenance mode: only you can see the site</a>`;
  return new HTMLRewriter().on("body", { element: (el) => el.append(bar, { html: true }) }).transform(res);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname, origin = url.origin;
    // The old workers.dev address (and www) permanently moves to krivianbakery.com, so search engines list the real one.
    if (url.hostname.endsWith(".workers.dev") || url.hostname === "www.krivianbakery.com") return Response.redirect("https://krivianbakery.com" + path + url.search, 301);
    if (path === "/__krivian" || path.startsWith("/__krivian/")) return ownerLink(req, env, url, origin);
    if (/^\/maintenance(?:\.html)?$/.test(path) && !MAINTENANCE) return Response.redirect(origin + "/", 302);
    if (MAINTENANCE && !ALWAYS_OPEN.test(path)) {
      if (!(await ownerPassUntil(env, req))) return maintenancePage(req, env);
      return withOwnerBar(await handle(req, env, url, path, origin));
    }
    return handle(req, env, url, path, origin);
  },
};

async function handle(req, env, url, path, origin) {
  {
    if (path === "/auth/google") {
      if (!env.GOOGLE_CLIENT_ID) return new Response("Google sign-in isn't set up yet.", { status: 503 });
      const state = b64u(crypto.getRandomValues(new Uint8Array(16)));
      const g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      g.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: origin + "/auth/callback", response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
      // where to come back to afterwards (only pages on this site)
      const next = url.searchParams.get("next") || "/";
      const h = new Headers({ location: g.toString() });
      h.append("set-cookie", setCookie("kb_state", state, 600));
      h.append("set-cookie", setCookie("kb_next", /^\/[A-Za-z0-9/_-]*$/.test(next) ? next : "/", 600));
      return new Response(null, { status: 302, headers: h });
    }
    if (path === "/auth/callback") {
      const back = (q) => Response.redirect(origin + "/" + q, 302);
      const code = url.searchParams.get("code"), state = url.searchParams.get("state");
      if (!code || !state || state !== cookie(req, "kb_state")) return back("?signin=failed");
      const tok = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: origin + "/auth/callback", grant_type: "authorization_code" }),
      }).then((r) => r.json()).catch(() => ({}));
      if (!tok.access_token) return back("?signin=failed");
      const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: "Bearer " + tok.access_token } }).then((r) => r.json()).catch(() => ({}));
      if (!info.email || !info.email_verified) return back("?signin=failed");
      const session = await sign(env, { n: String(info.name || info.email.split("@")[0]).slice(0, 80), e: String(info.email).toLowerCase(), p: String(info.picture || "").slice(0, 400), exp: Date.now() + 30 * 86400000 });
      const next = /^\/[A-Za-z0-9/_-]*$/.test(cookie(req, "kb_next")) ? cookie(req, "kb_next") : "/";
      const h = new Headers({ location: origin + next + (next.includes("?") ? "&" : "?") + "signin=ok" });
      h.append("set-cookie", setCookie("kb_next", "", 0));
      h.append("set-cookie", setCookie("kb_session", session, 30 * 86400));
      h.append("set-cookie", setCookie("kb_state", "", 0));
      return new Response(null, { status: 302, headers: h });
    }
    if (path === "/auth/me") {
      const s = await read(env, cookie(req, "kb_session")).catch(() => null);
      return json({ user: s ? { name: s.n, email: s.e, picture: s.p } : null, enabled: !!env.GOOGLE_CLIENT_ID });
    }
    if (path === "/auth/logout") {
      if (req.method !== "POST") return new Response("Use POST", { status: 405 });
      return json({ ok: true }, 200, { "set-cookie": setCookie("kb_session", "", 0) });
    }
    // Checkout needs a Google sign-in (browsing and the cart don't). Once sign-in is set up.
    if ((path === "/billing" || path === "/billing.html") && env.GOOGLE_CLIENT_ID) {
      const s = await read(env, cookie(req, "kb_session")).catch(() => null);
      if (!s) return Response.redirect(origin + "/signin?next=/billing", 302);
    }
    return env.ASSETS.fetch(req);
  }
}
