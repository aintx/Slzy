const crypto = require("crypto");
const L = require("./_lib");
const { redis, pairs, parse, clean, fail } = L;

const ARCH = "slzy:arch";
const LIMIT = 2;
const MAX_IMG = 600000;
const MAX_VID = 4000000;
const MAX_CHUNK_B64 = 500000;
const MAX_CHUNKS = 12;
const MAX_ITEMS = 1500;
const PENDING_TTL = 10 * 60 * 1000;
const IMG_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const B64_RE = /^[A-Za-z0-9+/=]+$/;
const VID_MIME = ["video/mp4", "video/webm", "video/quicktime"];
const ID_RE = /^[a-f0-9]{16}$/;
const chunkKey = (id, i) => `slzy:arch:v:${id}:${i}`;

function parseLink(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch (e) { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  const h = u.hostname.replace(/^www\./, "").replace(/^m\./, "");
  let yt = "";
  if (h === "youtu.be") yt = u.pathname.slice(1).split("/")[0];
  else if (h === "youtube.com" || h === "youtube-nocookie.com") {
    if (u.pathname === "/watch") yt = u.searchParams.get("v") || "";
    else { const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/); if (m) yt = m[1]; }
  }
  if (/^[\w-]{11}$/.test(yt)) return { kind: "yt", yt };
  if (/\.(mp4|webm|mov|m4v)$/i.test(u.pathname) && u.href.length <= 500) return { kind: "link", url: u.href };
  return null;
}

async function dropMedia(id, rec) {
  const keys = [`slzy:arch:m:${id}`];
  for (let i = 0; i < (rec && rec.n ? rec.n : 0); i++) keys.push(chunkKey(id, i));
  await redis(["DEL", ...keys]);
}

const isLive = (r, now) => r && (r.st === "ready" || (r.st === "pending" && now - (r.ts || 0) < PENDING_TTL));

async function readArchive() {
  const raw = pairs(await redis(["HGETALL", ARCH]));
  const items = [];
  for (const id of Object.keys(raw)) {
    const r = parse(raw[id]);
    if (!r || r.st !== "ready") continue;
    items.push({ id, uid: r.uid, type: r.type, kind: r.kind, yt: r.yt || "", url: r.url || "", title: r.title || "", ts: r.ts || 0 });
  }
  return items.sort((a, b) => b.ts - a.ts);
}

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return fail(res, 503, "storage_not_configured");
  try {
    if (req.method === "GET") {
      const q = req.query || {};
      if (q.media) {
        const id = String(q.media);
        if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
        const rec = parse(await redis(["HGET", ARCH, id]));
        if (!rec || rec.st !== "ready") return fail(res, 404, "not_found");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        if (rec.type === "image") {
          const v = await redis(["GET", `slzy:arch:m:${id}`]);
          const m = typeof v === "string" && v.match(IMG_RE);
          if (!m) return fail(res, 404, "no_media");
          res.setHeader("Content-Type", m[1]);
          return res.status(200).end(Buffer.from(m[2], "base64"));
        }
        if (rec.kind !== "file" || !VID_MIME.includes(rec.mime)) return fail(res, 404, "no_media");
        const keys = [];
        for (let i = 0; i < rec.n; i++) keys.push(chunkKey(id, i));
        const parts = await redis(["MGET", ...keys]);
        if (!parts || parts.some((p) => typeof p !== "string")) return fail(res, 404, "no_media");
        const buf = Buffer.concat(parts.map((p) => Buffer.from(p, "base64")));
        const total = buf.length;
        res.setHeader("Content-Type", rec.mime);
        res.setHeader("Accept-Ranges", "bytes");
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
        if (m && (m[1] !== "" || m[2] !== "")) {
          let s, e;
          if (m[1] === "") { s = Math.max(0, total - parseInt(m[2], 10)); e = total - 1; }
          else { s = parseInt(m[1], 10); e = m[2] === "" ? total - 1 : Math.min(parseInt(m[2], 10), total - 1); }
          if (!(s >= 0 && s < total && e >= s)) { res.setHeader("Content-Range", "bytes */" + total); return res.status(416).end(); }
          res.setHeader("Content-Range", `bytes ${s}-${e}/${total}`);
          res.setHeader("Content-Length", String(e - s + 1));
          return res.status(206).end(buf.subarray(s, e + 1));
        }
        res.setHeader("Content-Length", String(total));
        return res.status(200).end(buf);
      }
      const items = await readArchive();
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      return res.status(200).json({ items, limit: LIMIT });
    }

    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    const b = await L.body(req);
    if (!b) return fail(res, 400, "bad_request");
    const me = await L.who(b.token);
    if (!me) return fail(res, 401, "invalid_or_expired_login");
    const uid = me.u.id, now = Date.now();
    const canUpload = me.admin || !!me.role;

    if (b.action === "arch_delete") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      const rec = parse(await redis(["HGET", ARCH, id]));
      if (!rec) return res.status(200).json({ ok: true });
      if (rec.uid !== uid && !me.admin) return fail(res, 403, "not_yours");
      await redis(["HDEL", ARCH, id]);
      await dropMedia(id, rec);
      return res.status(200).json({ ok: true });
    }

    if (b.action === "arch_create") {
      if (!canUpload) return fail(res, 403, "not_allowed");
      const all = pairs(await redis(["HGETALL", ARCH]));
      const ids = Object.keys(all);
      if (ids.length >= MAX_ITEMS) return fail(res, 507, "archive_full");
      if (!me.admin) {
        let mine = 0;
        for (const id of ids) { const r = parse(all[id]); if (r && r.uid === uid && isLive(r, now)) mine++; }
        if (mine >= LIMIT) return fail(res, 403, "limit_reached");
      }
      const type = b.type === "video" ? "video" : b.type === "image" ? "image" : "";
      if (!type) return fail(res, 400, "bad_type");
      const id = crypto.randomBytes(8).toString("hex");
      const rec = { uid, type, title: clean(b.title, 60), ts: now, st: "ready" };
      if (type === "image") {
        const v = b.data;
        if (typeof v !== "string" || v.length > MAX_IMG || !IMG_RE.test(v)) return fail(res, 400, "bad_image");
        rec.kind = "file";
        await redis(["SET", `slzy:arch:m:${id}`, v]);
      } else if (b.link) {
        const l = parseLink(b.link);
        if (!l) return fail(res, 400, "bad_link");
        Object.assign(rec, l);
      } else {
        const size = Number(b.size), n = Number(b.chunks), mime = String(b.mime || "");
        if (!(size > 0 && size <= MAX_VID) || !Number.isInteger(n) || n < 1 || n > MAX_CHUNKS || !VID_MIME.includes(mime)) return fail(res, 400, "bad_video");
        rec.kind = "file"; rec.mime = mime; rec.n = n; rec.size = size; rec.st = "pending";
      }
      await redis(["HSET", ARCH, id, JSON.stringify(rec)]);
      return res.status(200).json({ ok: true, id, st: rec.st });
    }

    if (b.action === "arch_chunk" || b.action === "arch_finish") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      const rec = parse(await redis(["HGET", ARCH, id]));
      if (!rec || rec.uid !== uid) return fail(res, 404, "not_found");
      if (rec.st !== "pending") return fail(res, 400, "not_pending");
      if (b.action === "arch_chunk") {
        const i = Number(b.i), d = b.data;
        if (!Number.isInteger(i) || i < 0 || i >= rec.n) return fail(res, 400, "bad_chunk");
        if (typeof d !== "string" || !d || d.length > MAX_CHUNK_B64 || !B64_RE.test(d)) return fail(res, 400, "bad_chunk");
        await redis(["SET", chunkKey(id, i), d]);
        return res.status(200).json({ ok: true });
      }
      const keys = [];
      for (let i = 0; i < rec.n; i++) keys.push(chunkKey(id, i));
      const parts = await redis(["MGET", ...keys]);
      if (!parts || parts.some((p) => typeof p !== "string")) return fail(res, 400, "missing_chunks");
      const bytes = parts.reduce((a, p) => a + Buffer.byteLength(p, "base64"), 0);
      if (bytes > MAX_VID || bytes < 1) { await redis(["HDEL", ARCH, id]); await dropMedia(id, rec); return fail(res, 400, "bad_video"); }
      rec.st = "ready"; rec.size = bytes; rec.ts = now;
      await redis(["HSET", ARCH, id, JSON.stringify(rec)]);
      return res.status(200).json({ ok: true });
    }
    return fail(res, 400, "bad_action");
  } catch (e) {
    console.error("archive api:", e && e.message);
    return res.status(500).json({ error: "server_error", detail: String((e && e.message) || e).slice(0, 160) });
  }
};

module.exports.read = readArchive;
