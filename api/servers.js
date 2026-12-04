const L = require("./_lib");
const { redis, pairs, parse, clean, fail, SRV } = L;

const CFG = "_cfg"; // marker: once present, the site uses this list instead of the built-in card
const MAX_SERVERS = 40;
const ID_RE = /^[a-f0-9]{16}$/;

function list(raw) {
  const out = [];
  for (const id of Object.keys(raw)) {
    if (!ID_RE.test(id)) continue;
    const r = parse(raw[id]);
    if (!r || !r.name || !r.link) continue;
    out.push({ id, name: r.name, link: r.link, ord: typeof r.ord === "number" ? r.ord : 1000, ts: r.ts || 0 });
  }
  return out.sort((a, b) => a.ord - b.ord || a.ts - b.ts);
}

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return fail(res, 503, "storage_not_configured");
  try {
    if (req.method === "GET") {
      const raw = pairs(await redis(["HGETALL", SRV]));
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      return res.status(200).json({ configured: CFG in raw, servers: list(raw).map(({ id, name, link }) => ({ id, name, link })) });
    }
    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    const b = await L.body(req);
    if (!b) return fail(res, 400, "bad_request");
    const me = await L.who(b.token);
    if (!me) return fail(res, 401, "invalid_or_expired_login");
    if (!me.admin) return fail(res, 403, "admins_only");

    if (b.action === "server_create") {
      const all = list(pairs(await redis(["HGETALL", SRV])));
      if (all.length >= MAX_SERVERS) return fail(res, 507, "servers_full");
      const name = clean(b.name, 40);
      if (!name) return fail(res, 400, "bad_name");
      const link = L.httpsLink(b.link, 300);
      if (!link) return fail(res, 400, "bad_invite");
      const id = require("crypto").randomBytes(8).toString("hex");
      const rec = { name, link, ord: all.reduce((m, s) => Math.max(m, s.ord), 0) + 1, ts: Date.now() };
      await redis(["HSET", SRV, id, JSON.stringify(rec), CFG, "1"]);
      return res.status(200).json({ ok: true, id });
    }
    if (b.action === "server_delete") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      await redis(["HDEL", SRV, id]);
      await redis(["HSET", SRV, CFG, "1"]);
      return res.status(200).json({ ok: true });
    }
    return fail(res, 400, "bad_action");
  } catch (e) {
    console.error("servers api:", e && e.message);
    return fail(res, 500, "server_error");
  }
};
