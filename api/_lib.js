// Shared helpers for every /api route. Files starting with "_" are not exposed as routes by Vercel.
const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "1358624297538814044";
const DAPI = process.env.DISCORD_API || "https://discord.com/api";
const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
// Always owners, set more with the OWNER_IDS env var (comma separated Discord IDs).
const OWNERS = (process.env.OWNER_IDS || "1524068719297429586").split(",").map((s) => s.trim()).filter(Boolean);

const PROFILES = "slzy:profiles";
const ROLES = "slzy:roles";
const SITE = "slzy:site";
const SONGS = "slzy:songs";
const SRV = "slzy:servers";
const ROLE_KEYS = ["owner", "above", "respected", "slzy"];

async function redis(cmd) {
  const r = await fetch(RURL, {
    method: "POST",
    headers: { Authorization: "Bearer " + RTOK, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

const pairs = (flat) => {
  const o = {};
  for (let i = 0; i + 1 < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
  return o;
};
const parse = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };
const clean = (s, max, multiline) => {
  s = typeof s === "string" ? s : "";
  s = multiline ? s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "") : s.replace(/[\u0000-\u001f\u007f]/g, "");
  return s.trim().slice(0, max);
};
const fail = (res, code, error) => res.status(code).json({ error });
const httpsLink = (raw, max = 300) => {
  let u; try { u = new URL(String(raw || "").trim()); } catch (e) { return ""; }
  if (u.protocol !== "https:" || u.username || u.password || u.href.length > max) return "";
  return u.href;
};

// Checks the Discord login token with Discord itself and that it was issued to THIS app.
async function discordUser(token) {
  const h = { Authorization: "Bearer " + token };
  const a = await fetch(DAPI + "/oauth2/@me", { headers: h });
  if (!a.ok) return null;
  const j = await a.json();
  if (!j || !j.user || !j.user.id || !j.application || j.application.id !== CLIENT_ID) return null;
  let u = j.user;
  try {
    const b = await fetch(DAPI + "/users/@me", { headers: h });
    if (b.ok) { const bj = await b.json(); if (bj && bj.id === u.id) u = { ...u, ...bj }; }
  } catch (e) {}
  return u;
}

// Who is calling, and what they are allowed to do. Decided here on the server, never by the browser.
async function who(token) {
  const u = await discordUser(token);
  if (!u) return null;
  const roles = pairs(await redis(["HGETALL", ROLES]));
  const isOwnerId = OWNERS.includes(u.id);
  const role = roles[u.id] || (isOwnerId ? "above" : "");
  const boss = isOwnerId || role === "owner";
  return { u, role, boss, admin: boss || role === "above", roles };
}

async function body(req) {
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b.token === "string" && b.token ? b : null;
}

module.exports = { RURL, RTOK, OWNERS, PROFILES, ROLES, SITE, SONGS, SRV, ROLE_KEYS, redis, pairs, parse, clean, fail, httpsLink, discordUser, who, body };
