const L = require("./_lib");
const { redis, pairs, clean, fail, SITE } = L;

async function readSite() {
  const s = pairs(await redis(["HGETALL", SITE]));
  return { tagline: s.tagline || "", announcement: s.announcement || "", ts: Number(s.ts) || 0 };
}

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return fail(res, 503, "storage_not_configured");
  try {

    if (req.method === "GET") {
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      return res.status(200).json(await readSite());
    }
    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    const b = await L.body(req);
    if (!b) return fail(res, 400, "bad_request");
    const me = await L.who(b.token);
    if (!me) return fail(res, 401, "invalid_or_expired_login");
    if (!me.admin) return fail(res, 403, "admins_only");

    if (b.action === "settings_save") {
      const tagline = clean(b.tagline, 60), announcement = clean(b.announcement, 160);
      if (tagline) await redis(["HSET", SITE, "tagline", tagline]); else await redis(["HDEL", SITE, "tagline"]);
      if (announcement) await redis(["HSET", SITE, "announcement", announcement, "ts", String(Date.now())]);
      else await redis(["HDEL", SITE, "announcement"]);
      return res.status(200).json({ ok: true, ...(await readSite()) });
    }
    return fail(res, 400, "bad_action");
  } catch (e) {
    console.error("dashboard api:", e && e.message);
    return res.status(500).json({ error: "server_error", detail: String((e && e.message) || e).slice(0, 160) });
  }
};

module.exports.read = readSite;
