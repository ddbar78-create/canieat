// Egna varor: ingredienslistor som användarna själva lagt in för varor som saknas i databasen.
// Sparas i samma Cloudflare KV som feedbacken (bindning FEEDBACK), med prefixet "prod:".
//
// Skydd:
// - Bara anrop från appens egen webbplats (Origin/Sec-Fetch-Site)
// - Giltig streckkod (kontrollsiffra), storleksgränser på alla fält
// - Högst 20 sparningar per IP-adress och dygn, och högst 300 per dygn totalt
// - De tre senaste versionerna sparas, så att en felaktig ändring går att se och rätta
// - Lista och borttagning kräver FEEDBACK_KEY (sidan /feedback-admin)
// - Appen visar alltid att uppgiften kommer från en användare och ger aldrig helt grönt besked på den
const PER_IP = 20, DAILY_MAX = 300, AUTH_FAILS = 10, AUTH_WINDOW = 900;

const json = (d, status = 200) => new Response(JSON.stringify(d), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
});
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F<>]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const ip = request => request.headers.get("cf-connecting-ip") || "okänd";

function sameSite(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return false;
  return true;
}
function eanOk(code) {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
  const d = [...code].map(Number), check = d.pop();
  const sum = d.reverse().reduce((s, x, i) => s + x * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - sum % 10) % 10 === check;
}
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
async function bump(env, key, ttl) {
  const n = Number(await env.FEEDBACK.get(key)) || 0;
  await env.FEEDBACK.put(key, String(n + 1), { expirationTtl: Math.max(60, ttl) });
  return n + 1;
}
async function count(env, key) { return Number(await env.FEEDBACK.get(key)) || 0; }
async function authorized(request, env) {
  if (!env.FEEDBACK_KEY || String(env.FEEDBACK_KEY).length < 8) return { ok: false, status: 503, error: "no_key" };
  const lockKey = "rl:auth:" + ip(request);
  if (await count(env, lockKey) >= AUTH_FAILS) return { ok: false, status: 429, error: "too_many_attempts" };
  const given = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (given && safeEqual(given, env.FEEDBACK_KEY)) return { ok: true };
  await bump(env, lockKey, AUTH_WINDOW);
  return { ok: false, status: 401, error: "unauthorized" };
}
async function load(env, code) {
  try { return JSON.parse(await env.FEEDBACK.get("prod:" + code) || "null"); } catch { return null; }
}

export async function onRequestGet({ request, env }) {
  if (!env.FEEDBACK) return json({ ok: false, error: "no_storage" }, 503);
  if (!sameSite(request)) return json({ ok: false, error: "forbidden" }, 403);
  const url = new URL(request.url);
  // Ägaren: lista alla egna varor
  if (url.searchParams.get("list")) {
    const a = await authorized(request, env);
    if (!a.ok) return json({ ok: false, error: a.error }, a.status);
    const list = await env.FEEDBACK.list({ prefix: "prod:", limit: 1000 });
    const items = await Promise.all(list.keys.map(async k => ({ code: k.name.slice(5), ...(await load(env, k.name.slice(5)) || {}) })));
    items.sort((x, y) => String(y.at || "").localeCompare(String(x.at || "")));
    return json({ ok: true, items });
  }
  const code = String(url.searchParams.get("code") || "");
  if (!eanOk(code)) return json({ ok: false, error: "bad_code" }, 400);
  const d = await load(env, code);
  if (!d) return json({ ok: false, error: "not_found" }, 404);
  const { prev, ...cur } = d;
  return json({ ok: true, product: { code, ...cur } });
}

export async function onRequestPost({ request, env }) {
  if (!env.FEEDBACK) return json({ ok: false, error: "no_storage" }, 503);
  if (!sameSite(request)) return json({ ok: false, error: "forbidden" }, 403);
  if (!(request.headers.get("content-type") || "").includes("application/json")) return json({ ok: false, error: "bad_type" }, 415);
  let raw;
  try { raw = await request.text(); } catch { return json({ ok: false, error: "bad_body" }, 400); }
  if (raw.length > 8000) return json({ ok: false, error: "too_large" }, 413);
  let b;
  try { b = JSON.parse(raw); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  if (!b || typeof b !== "object") return json({ ok: false, error: "bad_json" }, 400);
  if (b.website) return json({ ok: true });  // honungsfälla

  const code = String(b.code || "").replace(/\D/g, "");
  if (!eanOk(code)) return json({ ok: false, error: "bad_code" }, 400);
  const rec = {
    name: str(b.name, 120), brand: str(b.brand, 80), ingredients: str(b.ingredients, 3000),
    lang: /^[a-z]{2}$/.test(String(b.lang || "")) ? b.lang : "sv",
    source: ["foto", "text"].includes(b.source) ? b.source : "text",
    at: new Date().toISOString()
  };
  if (rec.ingredients.length < 8) return json({ ok: false, error: "too_short" }, 400);

  const day = rec.at.slice(0, 10);
  if (await count(env, "rl:pday:" + day) >= DAILY_MAX) return json({ ok: false, error: "daily_limit" }, 429);
  if (await bump(env, "rl:pip:" + ip(request) + ":" + day, 86400) > PER_IP) return json({ ok: false, error: "rate_limited" }, 429);
  await bump(env, "rl:pday:" + day, 86400 * 2);

  const old = await load(env, code);
  if (old) {
    const { prev, ...cur } = old;
    rec.prev = [cur, ...(prev || [])].slice(0, 3);
    if (!rec.name) rec.name = cur.name || "";
    if (!rec.brand) rec.brand = cur.brand || "";
  }
  await env.FEEDBACK.put("prod:" + code, JSON.stringify(rec));
  const { prev, ...cur } = rec;
  return json({ ok: true, product: { code, ...cur } });
}

export async function onRequestDelete({ request, env }) {
  if (!env.FEEDBACK) return json({ ok: false, error: "no_storage" }, 503);
  if (!sameSite(request)) return json({ ok: false, error: "forbidden" }, 403);
  const a = await authorized(request, env);
  if (!a.ok) return json({ ok: false, error: a.error }, a.status);
  const code = String(new URL(request.url).searchParams.get("code") || "");
  if (!eanOk(code)) return json({ ok: false, error: "bad_code" }, 400);
  await env.FEEDBACK.delete("prod:" + code);
  return json({ ok: true });
}

export async function onRequest() {
  return json({ ok: false, error: "method_not_allowed" }, 405);
}
