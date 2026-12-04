const L = require("./_lib");
const { redis, pairs, clean, fail, OWNERS, PROFILES, ROLES, ROLE_KEYS } = L;

const MAX_IMG = 260000;
const MAX_PROFILES = 3000;
const SOCIALS = ["discord", "instagram", "tiktok", "facebook", "x", "youtube", "spotify", "website"];
const IMG_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

const roleOf = (id, roles) => roles[id] || (OWNERS.includes(id) ? "above" : "");
const pub = (r, role) => ({
  id: r.id, username: r.username || "", global_name: r.global_name || "",
  avatar: r.avatar || "", banner: r.banner || "",
  name: r.name || "", bio: r.bio || "", song: r.song || "",
  av: r.av || 0, bn: r.bn || 0, joined: r.joined || 0, ts: r.ts || 0, soc: r.soc || {},
  role: role || "",
});
const cleanSocials = (o) => {
  const soc = {};
  for (const k of SOCIALS) { const v = L.httpsLink(o && o[k], 200); if (v) soc[k] = v; }
  return soc;
};

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return fail(res, 503, "storage_not_configured");
  try {
    if (req.method === "GET") {
      const q = req.query || {};
      if (q.img) {
        const id = String(q.img), k = q.k === "banner" ? "banner" : "avatar";
        if (!/^\d{5,25}$/.test(id)) return fail(res, 400, "bad_id");
        const v = await redis(["GET", `slzy:img:${k}:${id}`]);
        const m = typeof v === "string" && v.match(IMG_RE);
        if (!m) return fail(res, 404, "no_image");
        res.setHeader("Content-Type", m[1]);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.status(200).end(Buffer.from(m[2], "base64"));
      }
      const [pf, rf] = await Promise.all([redis(["HGETALL", PROFILES]), redis(["HGETALL", ROLES])]);
      const roles = pairs(rf), raw = pairs(pf), profiles = [];
      for (const id of Object.keys(raw)) { try { profiles.push(pub(JSON.parse(raw[id]), roleOf(id, roles))); } catch (e) {} }
      profiles.sort((a, b) => a.joined - b.joined);
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      // everyone is listed: members with their role, and signed-in guests with an empty role
      return res.status(200).json({ profiles });
    }

    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    const b = await L.body(req);
    if (!b) return fail(res, 400, "bad_request");
    const me = await L.who(b.token);
    if (!me) return fail(res, 401, "invalid_or_expired_login");
    const id = me.u.id, now = Date.now();

    // ---- admin actions (admins only, checked here) ----
    if (b.action === "admin_set" || b.action === "admin_remove") {
      if (!me.admin) return fail(res, 403, "admins_only");
      const target = String(b.id || "").trim();
      if (!/^\d{5,25}$/.test(target)) return fail(res, 400, "bad_id");
      if (OWNERS.includes(target) && target !== id) return fail(res, 400, "is_owner");
      const targetRole = me.roles[target] || "";
      if (targetRole === "owner" && !me.boss) return fail(res, 403, "owners_only");
      if (b.action === "admin_remove") {
        await redis(["HDEL", PROFILES, target]);
        await redis(["HDEL", ROLES, target]);
        await redis(["DEL", "slzy:img:avatar:" + target, "slzy:img:banner:" + target]);
        return res.status(200).json({ ok: true });
      }
      const role = String(b.role || "");
      if (role && !ROLE_KEYS.includes(role)) return fail(res, 400, "bad_role");
      if (role === "owner" && !me.boss) return fail(res, 403, "owners_only");
      const raw = await redis(["HGET", PROFILES, target]);
      let rec = null; try { rec = raw ? JSON.parse(raw) : null; } catch (e) {}
      if (!rec) {
        if ((await redis(["HLEN", PROFILES])) >= MAX_PROFILES) return fail(res, 507, "member_list_full");
        rec = { id: target, joined: now, name: clean(b.name, 32) };
      }
      rec.ts = now;
      await redis(["HSET", PROFILES, target, JSON.stringify(rec)]);
      if (role) await redis(["HSET", ROLES, target, role]); else await redis(["HDEL", ROLES, target]);
      return res.status(200).json({ ok: true, profile: pub(rec, role) });
    }

    // ---- actions on your own profile ----
    if (b.action === "delete") {
      await redis(["HDEL", PROFILES, id]);
      await redis(["HDEL", ROLES, id]);
      await redis(["DEL", "slzy:img:avatar:" + id, "slzy:img:banner:" + id]);
      return res.status(200).json({ ok: true });
    }

    const raw = await redis(["HGET", PROFILES, id]);
    let rec = null; try { rec = raw ? JSON.parse(raw) : null; } catch (e) {}
    if (!rec) {
      if ((await redis(["HLEN", PROFILES])) >= MAX_PROFILES) return fail(res, 507, "member_list_full");
      rec = { joined: now };
    }
    // always refresh the Discord side from Discord itself
    rec.id = id; rec.username = me.u.username || ""; rec.global_name = me.u.global_name || "";
    rec.avatar = me.u.avatar || ""; rec.banner = me.u.banner || "";

    if (b.action === "save") {
      rec.name = clean(b.name, 32);
      rec.bio = clean(b.bio, 200, true);
      rec.song = L.httpsLink(b.song, 300);
      rec.soc = cleanSocials(b.socials);
      for (const [field, key, ver] of [["avatarImg", "avatar", "av"], ["bannerImg", "banner", "bn"]]) {
        const v = b[field];
        if (v === undefined || v === null) continue;
        if (v === "") { await redis(["DEL", `slzy:img:${key}:${id}`]); rec[ver] = 0; continue; }
        if (typeof v !== "string" || v.length > MAX_IMG || !IMG_RE.test(v)) return fail(res, 400, "bad_image");
        await redis(["SET", `slzy:img:${key}:${id}`, v]);
        rec[ver] = now;
      }
    } else if (b.action !== "sync") {
      return fail(res, 400, "bad_action");
    }

    rec.ts = now;
    await redis(["HSET", PROFILES, id, JSON.stringify(rec)]);
    return res.status(200).json({ ok: true, profile: pub(rec, roleOf(id, me.roles)) });
  } catch (e) {
    console.error("profile api:", e && e.message);
    return fail(res, 500, "server_error");
  }
};
