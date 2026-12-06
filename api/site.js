const L = require("./_lib");
const profile = require("./profile");
const songs = require("./songs");
const servers = require("./servers");
const dashboard = require("./dashboard");
const archive = require("./archive");

module.exports = async (req, res) => {
  if (!L.RURL || !L.RTOK) return L.fail(res, 503, "storage_not_configured");
  try {
    if (req.method !== "GET") return L.fail(res, 405, "method_not_allowed");
    const [profiles, songList, srv, settings, items] = await Promise.all([profile.read(), songs.read(), servers.read(), dashboard.read(), archive.read()]);
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=10, stale-while-revalidate=60");
    return res.status(200).json({ profiles, songs: songList, servers: srv.servers, configured: srv.configured, settings, archive: items });
  } catch (e) {
    console.error("site api:", e && e.message);
    return res.status(500).json({ error: "server_error", detail: String((e && e.message) || e).slice(0, 160) });
  }
};
