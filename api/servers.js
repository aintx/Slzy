const L = require("./_lib");
const { redis, pairs, parse, clean, fail, SRV } = L;

const CFG = "_cfg";
const MAX_SERVERS = 40;
const MAX_IMG = 250000;
const ID_RE = /^[a-f0-9]{16}$/;
const IMG_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const imgKey = (kind, id) => `slzy:servers:${kind}:${id}`;

function art(v) {
  if (typeof v !== "string" || !v) return null;
  if (v.startsWith("data:")) return v.length <= MAX_IMG && IMG_RE.test(v) ? { data: v } : { bad: true };
  const h = L.httpsLink(v, 500);
  return h ? { url: h } : { bad: true };
}

function list(raw) {
  const out = [];
  for (const id of Object.keys(raw)) {
    if (!ID_RE.test(id)) continue;
    const r = parse(raw[id]);
    if (!r || !r.name || !r.link) continue;
    out.push({
      id, name: r.name, link: r.link,
      icon: r.iu || (r.ic ? `/api/servers?img=icon&id=${id}&v=${r.ic}` : ""),
      banner: r.bu || (r.bn ? `/api/servers?img=banner&id=${id}&v=${r.bn}` : ""),
      ord: typeof r.ord === "number" ? r.ord : 1000, ts: r.ts || 0,
    });
  }
  return out.sort((a, b) => a.ord - b.ord || a.ts - b.ts);
}

async function applyArt(id, rec, body, now) {
  for (const [field, kind, urlKey, verKey, clearKey] of [["icon", "icon", "iu", "ic", "clearIcon"], ["banner", "banner", "bu", "bn", "clearBanner"]]) {
    if (body[clearKey] === true) {
      await redis(["DEL", imgKey(kind, id)]);
      delete rec[urlKey]; rec[verKey] = 0;
      continue;
    }
    const a = art(body[field]);
    if (!a) continue;
    if (a.bad) return "bad_image";
    if (a.data) { await redis(["SET", imgKey(kind, id), a.data]); rec[verKey] = now; delete rec[urlKey]; }
    else { await redis(["DEL", imgKey(kind, id)]); rec[urlKey] = a.url; rec[verKey] = 0; }
  }
  return "";
}

async function readServers() {
  const raw = pairs(await redis(["HGETALL", SRV]));
  return { configured: CFG in raw, servers: list(raw).map(({ id, name, link, icon, banner }) => ({ id, name, link, icon, banner })) };
}

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return fail(res, 503, "storage_not_configured");
  try {
    if (req.method === "GET") {
      const q = req.query || {};
      if (q.img) {
        const id = String(q.id || "");
        if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
        const v = await redis(["GET", imgKey(q.img === "banner" ? "banner" : "icon", id)]);
        const m = typeof v === "string" && v.match(IMG_RE);
        if (!m) return fail(res, 404, "no_image");
        res.setHeader("Content-Type", m[1]);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.status(200).end(Buffer.from(m[2], "base64"));
      }
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      return res.status(200).json(await readServers());
    }
    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    const b = await L.body(req);
    if (!b) return fail(res, 400, "bad_request");
    const me = await L.who(b.token);
    if (!me) return fail(res, 401, "invalid_or_expired_login");
    if (!me.admin) return fail(res, 403, "admins_only");
    const now = Date.now();

    if (b.action === "server_create") {
      const all = list(pairs(await redis(["HGETALL", SRV])));
      if (all.length >= MAX_SERVERS) return fail(res, 507, "servers_full");
      const name = clean(b.name, 40);
      if (!name) return fail(res, 400, "bad_name");
      const link = L.httpsLink(b.link, 300);
      if (!link) return fail(res, 400, "bad_invite");
      const id = require("crypto").randomBytes(8).toString("hex");
      const rec = { name, link, ord: all.reduce((m, s) => Math.max(m, s.ord), 0) + 1, ts: now };
      const bad = await applyArt(id, rec, b, now);
      if (bad) return fail(res, 400, bad);
      await redis(["HSET", SRV, id, JSON.stringify(rec), CFG, "1"]);
      return res.status(200).json({ ok: true, id });
    }

    if (b.action === "server_update") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      const rec = parse(await redis(["HGET", SRV, id]));
      if (!rec) return fail(res, 404, "not_found");
      if (typeof b.name === "string") { const name = clean(b.name, 40); if (!name) return fail(res, 400, "bad_name"); rec.name = name; }
      if (typeof b.link === "string") { const link = L.httpsLink(b.link, 300); if (!link) return fail(res, 400, "bad_invite"); rec.link = link; }
      const bad = await applyArt(id, rec, b, now);
      if (bad) return fail(res, 400, bad);
      rec.ts = now;
      await redis(["HSET", SRV, id, JSON.stringify(rec)]);
      return res.status(200).json({ ok: true });
    }

    if (b.action === "server_delete") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      await redis(["HDEL", SRV, id]);
      await redis(["DEL", imgKey("icon", id), imgKey("banner", id)]);
      await redis(["HSET", SRV, CFG, "1"]);
      return res.status(200).json({ ok: true });
    }
    return fail(res, 400, "bad_action");
  } catch (e) {
    console.error("servers api:", e && e.message);
    return res.status(500).json({ error: "server_error", detail: String((e && e.message) || e).slice(0, 160) });
  }
};

module.exports.read = readServers;
