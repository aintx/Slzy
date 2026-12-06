const L = require("./_lib");
const { redis, pairs, parse, clean, fail, SONGS } = L;

const MAX_AUDIO = 12000000;
const MAX_RAW_CHUNK = 375000;
const MAX_CHUNK_B64 = 500000;
const MAX_CHUNKS = 40;
const MAX_SONGS = 200;
const RESP_CAP = 1500000;
const PENDING_TTL = 10 * 60 * 1000;
const AUDIO_MIME = ["audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/wav", "audio/webm"];
const ID_RE = /^[a-f0-9]{16}$/;
const B64_RE = /^[A-Za-z0-9+/=]+$/;
const chunkKey = (id, i) => `slzy:songs:a:${id}:${i}`;

function audioLink(raw) {
  const h = L.httpsLink(raw, 500);
  if (!h) return "";
  return /\.(mp3|m4a|aac|ogg|oga|wav|webm)$/i.test(new URL(h).pathname) ? h : "";
}
async function dropAudio(id, rec) {
  const keys = [];
  for (let i = 0; i < (rec && rec.n ? rec.n : 0); i++) keys.push(chunkKey(id, i));
  if (keys.length) await redis(["DEL", ...keys]);
}
function list(raw, now) {
  const out = [];
  for (const id of Object.keys(raw)) {
    const r = parse(raw[id]);
    if (!r || !ID_RE.test(id)) continue;
    if (r.st !== "ready" && !(r.st === "pending" && now - (r.ts || 0) < PENDING_TTL)) continue;
    out.push({ id, title: r.title || "Untitled", artist: r.artist || "", d: r.d || 0, kind: r.kind, url: r.kind === "link" ? r.url : "", ord: r.ord || 0, pending: r.st === "pending" });
  }
  return out.sort((a, b) => a.ord - b.ord);
}

async function readSongs() {
  return list(pairs(await redis(["HGETALL", SONGS])), Date.now()).filter((s) => !s.pending);
}

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return fail(res, 503, "storage_not_configured");
  try {
    if (req.method === "GET") {
      const q = req.query || {};
      if (q.audio) {
        const id = String(q.audio);
        if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
        const rec = parse(await redis(["HGET", SONGS, id]));
        if (!rec || rec.st !== "ready" || rec.kind !== "file" || !AUDIO_MIME.includes(rec.mime)) return fail(res, 404, "not_found");
        const total = rec.size, cs = rec.cs, n = rec.n;
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.setHeader("Content-Type", rec.mime);
        res.setHeader("Accept-Ranges", "bytes");
        let s = 0, e = total - 1, ranged = false;
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
        if (m && (m[1] !== "" || m[2] !== "")) {
          ranged = true;
          if (m[1] === "") { s = Math.max(0, total - parseInt(m[2], 10)); e = total - 1; }
          else { s = parseInt(m[1], 10); e = m[2] === "" ? total - 1 : Math.min(parseInt(m[2], 10), total - 1); }
          if (!(s >= 0 && s < total && e >= s)) { res.setHeader("Content-Range", "bytes */" + total); return res.status(416).end(); }
        }
        if (e - s + 1 > RESP_CAP) { e = s + RESP_CAP - 1; ranged = true; }
        const first = Math.floor(s / cs), last = Math.min(n - 1, Math.floor(e / cs));
        const keys = [];
        for (let i = first; i <= last; i++) keys.push(chunkKey(id, i));
        const parts = await redis(["MGET", ...keys]);
        if (!parts || parts.some((p) => typeof p !== "string")) return fail(res, 404, "no_media");
        const buf = Buffer.concat(parts.map((p) => Buffer.from(p, "base64")));
        const off = s - first * cs;
        const out = buf.subarray(off, off + (e - s + 1));
        res.setHeader("Content-Length", String(out.length));
        if (ranged) {
          res.setHeader("Content-Range", `bytes ${s}-${s + out.length - 1}/${total}`);
          return res.status(206).end(out);
        }
        return res.status(200).end(out);
      }
      const songs = await readSongs();
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=5, stale-while-revalidate=20");
      return res.status(200).json({ songs });
    }

    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");
    const b = await L.body(req);
    if (!b) return fail(res, 400, "bad_request");
    const me = await L.who(b.token);
    if (!me) return fail(res, 401, "invalid_or_expired_login");
    if (!me.admin) return fail(res, 403, "admins_only");
    const now = Date.now(), action = b.action;

    if (action === "song_create") {
      const raw = pairs(await redis(["HGETALL", SONGS]));
      const all = list(raw, now);
      if (all.length >= MAX_SONGS) return fail(res, 507, "songs_full");
      for (const id of Object.keys(raw)) {
        const r = parse(raw[id]);
        if (r && r.st === "pending" && now - (r.ts || 0) >= PENDING_TTL) { await redis(["HDEL", SONGS, id]); await dropAudio(id, r); }
      }
      const id = require("crypto").randomBytes(8).toString("hex");
      const d = Math.max(0, Math.min(36000, Math.round(Number(b.d) || 0)));
      const rec = { title: clean(b.title, 80) || "Untitled", artist: clean(b.artist, 80), d, ord: all.reduce((m, s) => Math.max(m, s.ord), 0) + 1, ts: now, st: "ready" };
      if (b.link) {
        const url = audioLink(b.link);
        if (!url) return fail(res, 400, "bad_link");
        rec.kind = "link"; rec.url = url;
      } else {
        const size = Number(b.size), cs = Number(b.cs), n = Number(b.chunks), mime = String(b.mime || "");
        if (!(size > 0 && size <= MAX_AUDIO) || !Number.isInteger(cs) || cs < 1 || cs > MAX_RAW_CHUNK
          || !Number.isInteger(n) || n < 1 || n > MAX_CHUNKS || n !== Math.ceil(size / cs) || !AUDIO_MIME.includes(mime)) return fail(res, 400, "bad_audio");
        rec.kind = "file"; rec.mime = mime; rec.size = size; rec.cs = cs; rec.n = n; rec.st = "pending";
      }
      await redis(["HSET", SONGS, id, JSON.stringify(rec)]);
      return res.status(200).json({ ok: true, id, st: rec.st });
    }

    if (action === "song_chunk" || action === "song_finish") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      const rec = parse(await redis(["HGET", SONGS, id]));
      if (!rec) return fail(res, 404, "not_found");
      if (rec.st !== "pending") return fail(res, 400, "not_pending");
      if (action === "song_chunk") {
        const i = Number(b.i), d = b.data;
        if (!Number.isInteger(i) || i < 0 || i >= rec.n) return fail(res, 400, "bad_chunk");
        if (typeof d !== "string" || !d || d.length > MAX_CHUNK_B64 || !B64_RE.test(d)) return fail(res, 400, "bad_chunk");
        const want = i < rec.n - 1 ? rec.cs : rec.size - (rec.n - 1) * rec.cs;
        if (Buffer.byteLength(d, "base64") !== want) return fail(res, 400, "bad_chunk");
        await redis(["SET", chunkKey(id, i), d]);
        return res.status(200).json({ ok: true });
      }
      const keys = [];
      for (let i = 0; i < rec.n; i++) keys.push(chunkKey(id, i));
      if ((await redis(["EXISTS", ...keys])) !== rec.n) return fail(res, 400, "missing_chunks");
      rec.st = "ready"; rec.ts = now;
      await redis(["HSET", SONGS, id, JSON.stringify(rec)]);
      return res.status(200).json({ ok: true });
    }

    if (action === "song_delete") {
      const id = String(b.id || "");
      if (!ID_RE.test(id)) return fail(res, 400, "bad_id");
      const rec = parse(await redis(["HGET", SONGS, id]));
      if (!rec) return res.status(200).json({ ok: true });
      await redis(["HDEL", SONGS, id]);
      await dropAudio(id, rec);
      return res.status(200).json({ ok: true });
    }
    return fail(res, 400, "bad_action");
  } catch (e) {
    console.error("songs api:", e && e.message);
    return res.status(500).json({ error: "server_error", detail: String((e && e.message) || e).slice(0, 160) });
  }
};

module.exports.read = readSongs;
