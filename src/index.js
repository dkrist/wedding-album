// Wedding Photo Album — Cloudflare Worker
// Guests get a personal link (/u/<token>) to upload photos.
// Photos go to R2 (full + thumbnail); metadata lives in D1.
// Admin (/admin) imports the guest list, sends links, approves photos, downloads everything.

const MAX_BYTES = 40 * 1024 * 1024; // per photo
const MAX_PER_GUEST = 500;
const MAX_COMMENTS_PER_GUEST = 300;
const ALLOWED = ["image/jpeg", "image/png", "image/heic", "image/heif", "image/webp"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      // Personal upload link -> upload page (token is read client-side from the path)
      if (path.startsWith("/u/")) {
        return env.ASSETS.fetch(new Request(new URL("/upload", url), request));
      }
      if (path === "/cover.jpg") return serveCover(env);
      if (path === "/api/site") {
        const st = await getSettings(env);
        return json({ couple: st.couple, coverV: st.cover_v || null, welcome: st.welcome || "" });
      }
      if (path.startsWith("/photo/")) return servePhoto(request, env, url);
      if (path.startsWith("/api/admin/")) return adminApi(request, env, url);
      if (path.startsWith("/api/")) return guestApi(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err);
      return json({ error: "Server error" }, 500);
    }
  },
};

// ---------- helpers ----------
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

function newToken(len = 10) {
  // Unambiguous lowercase alphabet (no 0/o/1/l)
  const abc = "23456789abcdefghjkmnpqrstuvwxyz";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => abc[b % abc.length]).join("");
}

async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all().catch(() => ({ results: [] }));
  const o = Object.fromEntries(results.map((r) => [r.key, r.value]));
  return { ...o, couple: o.couple || env.COUPLE_NAMES || "the happy couple" };
}

async function approvedPhoto(env, id) {
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return false;
  return !!(await env.DB.prepare("SELECT 1 FROM photos WHERE id = ? AND status = 'approved'").bind(id).first());
}

async function getGuest(env, token) {
  if (!token || !/^[a-z0-9]{6,20}$/.test(token)) return null;
  return env.DB.prepare("SELECT token, name FROM guests WHERE token = ?").bind(token).first();
}

function cookie(request, name) {
  const c = request.headers.get("cookie") || "";
  const m = c.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The cookie holds a hash of the admin key, never the key itself
// Ignore invisible characters (byte-order marks, zero-width spaces, non-breaking spaces) and outer spaces
function cleanPw(s) {
  return (s || "").toString().normalize("NFC").replace(/[\uFEFF\u200B-\u200D\u2060\u00A0]/g, "").trim();
}

async function isAdmin(request, env) {
  if (!env.ADMIN_KEY) return false;
  const c = cookie(request, "wa_admin");
  return !!c && c === (await sha256("wedding-admin:" + env.ADMIN_KEY));
}

// ---------- guest API ----------
async function guestApi(request, env, url) {
  const path = url.pathname;
  const token = url.searchParams.get("t");

  if (path === "/api/me" && request.method === "GET") {
    const g = await getGuest(env, token);
    if (!g) return json({ error: "This link isn't valid. Please check the link you were sent." }, 404);
    const { n } = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM photos WHERE guest_token = ? AND status != 'rejected'"
    ).bind(token).first();
    const st = await getSettings(env);
    return json({ name: g.name, couple: st.couple, coverV: st.cover_v || null, welcome: st.welcome || "", myCount: n });
  }

  if (path === "/api/upload" && request.method === "POST") {
    const g = await getGuest(env, token);
    if (!g) return json({ error: "Invalid link" }, 404);

    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE guest_token = ?")
      .bind(token).first();
    if (n >= MAX_PER_GUEST) return json({ error: "Upload limit reached — thank you!" }, 429);

    const form = await request.formData();
    const full = form.get("full");
    const thumb = form.get("thumb");
    if (!full || typeof full === "string") return json({ error: "No photo received" }, 400);
    const type = (full.type || "").toLowerCase();
    if (!ALLOWED.includes(type)) return json({ error: "That file type isn't supported" }, 415);
    if (full.size > MAX_BYTES) return json({ error: "Photo is too large" }, 413);

    const id = crypto.randomUUID();
    const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[type] || "heic";
    const fullKey = `full/${id}.${ext}`;
    await env.PHOTOS.put(fullKey, full.stream(), { httpMetadata: { contentType: type } });
    if (thumb && typeof thumb !== "string" && thumb.size < 2 * 1024 * 1024) {
      await env.PHOTOS.put(`thumb/${id}.jpg`, thumb.stream(), { httpMetadata: { contentType: "image/jpeg" } });
    }

    const num = (v) => (v && /^\d+$/.test(v) ? parseInt(v, 10) : null);
    const takenAt = form.get("takenAt");
    const caption = (form.get("caption") || "").toString().slice(0, 300) || null;
    await env.DB.prepare(
      `INSERT INTO photos (id, guest_token, r2_key, content_type, bytes, width, height, taken_at, caption)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, token, fullKey, type, full.size,
      num(form.get("width")), num(form.get("height")),
      takenAt && /^[\d\-T:. ]{10,25}$/.test(takenAt) ? takenAt : null,
      caption
    ).run();

    return json({ ok: true, id });
  }

  if (path === "/api/gallery" && request.method === "GET") {
    const admin = await isAdmin(request, env);
    const g = await getGuest(env, token);
    if (!admin && !g) return json({ error: "Invalid link" }, 404);
    const me = g ? token : "";
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.width, p.height, p.taken_at, p.caption, g.name AS guest,
              (SELECT COUNT(*) FROM hearts h WHERE h.photo_id = p.id) AS hearts,
              EXISTS(SELECT 1 FROM hearts h WHERE h.photo_id = p.id AND h.guest_token = ?) AS my_heart,
              (SELECT COUNT(*) FROM comments c WHERE c.photo_id = p.id AND c.status = 'visible') AS comments
         FROM photos p JOIN guests g ON g.token = p.guest_token
        WHERE p.status = 'approved'
        ORDER BY COALESCE(p.taken_at, p.uploaded_at)`
    ).bind(me).all();
    let myPending = 0;
    if (g) {
      ({ n: myPending } = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM photos WHERE guest_token = ? AND status = 'pending'"
      ).bind(token).first());
    }
    const st = await getSettings(env);
    return json({ couple: st.couple, coverV: st.cover_v || null, canInteract: !!g, me: g ? g.name : null, myPending, photos: results });
  }

  // ❤️ toggle: { id }
  if (path === "/api/heart" && request.method === "POST") {
    const g = await getGuest(env, token);
    if (!g) return json({ error: "Invalid link" }, 404);
    const { id } = await request.json().catch(() => ({}));
    if (!(await approvedPhoto(env, id))) return json({ error: "Photo not found" }, 404);
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO hearts (photo_id, guest_token) VALUES (?, ?)")
      .bind(id, token).run();
    let hearted = true;
    if (!ins.meta.changes) {
      await env.DB.prepare("DELETE FROM hearts WHERE photo_id = ? AND guest_token = ?").bind(id, token).run();
      hearted = false;
    }
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM hearts WHERE photo_id = ?").bind(id).first();
    return json({ hearted, count: n });
  }

  // 💬 list comments for a photo: ?id=
  if (path === "/api/comments" && request.method === "GET") {
    const admin = await isAdmin(request, env);
    if (!admin && !(await getGuest(env, token))) return json({ error: "Invalid link" }, 404);
    const id = url.searchParams.get("id");
    if (!(await approvedPhoto(env, id))) return json({ error: "Photo not found" }, 404);
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.body, c.created_at, g.name AS guest, (c.guest_token = ?) AS mine
         FROM comments c JOIN guests g ON g.token = c.guest_token
        WHERE c.photo_id = ? AND c.status = 'visible'
        ORDER BY c.created_at`
    ).bind(token || "", id).all();
    return json({ comments: results });
  }

  // 💬 add a comment: { id, body }
  if (path === "/api/comments" && request.method === "POST") {
    const g = await getGuest(env, token);
    if (!g) return json({ error: "Invalid link" }, 404);
    const { id, body } = await request.json().catch(() => ({}));
    const text = (body || "").toString().replace(/\s+/g, " ").trim().slice(0, 500);
    if (!text) return json({ error: "Comment is empty" }, 400);
    if (!(await approvedPhoto(env, id))) return json({ error: "Photo not found" }, 404);
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE guest_token = ?").bind(token).first();
    if (n >= MAX_COMMENTS_PER_GUEST) return json({ error: "Comment limit reached — thank you!" }, 429);
    const cid = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO comments (id, photo_id, guest_token, body) VALUES (?, ?, ?, ?)")
      .bind(cid, id, token, text).run();
    return json({ ok: true, comment: { id: cid, body: text, guest: g.name, mine: 1, created_at: new Date().toISOString() } });
  }

  // 💬 delete your own comment: { cid }
  if (path === "/api/comments/delete" && request.method === "POST") {
    const g = await getGuest(env, token);
    if (!g) return json({ error: "Invalid link" }, 404);
    const { cid } = await request.json().catch(() => ({}));
    await env.DB.prepare("DELETE FROM comments WHERE id = ? AND guest_token = ?").bind(cid || "", token).run();
    return json({ ok: true });
  }

  // ✍️ set a caption on one of your own photos: { id, caption }
  if (path === "/api/caption" && request.method === "POST") {
    const g = await getGuest(env, token);
    if (!g) return json({ error: "Invalid link" }, 404);
    const { id, caption } = await request.json().catch(() => ({}));
    const text = (caption || "").toString().replace(/\s+/g, " ").trim().slice(0, 200) || null;
    const r = await env.DB.prepare("UPDATE photos SET caption = ? WHERE id = ? AND guest_token = ?")
      .bind(text, id || "", token).run();
    if (!r.meta.changes) return json({ error: "Photo not found" }, 404);
    return json({ ok: true, caption: text });
  }

  return json({ error: "Not found" }, 404);
}

// ---------- cover photo (public: it's the picture shown in link previews) ----------
async function serveCover(env) {
  const obj = await env.PHOTOS.get("site/cover.jpg");
  if (!obj) return new Response("No cover photo yet", { status: 404 });
  const headers = new Headers({ "content-type": "image/jpeg", "cache-control": "public, max-age=300" });
  return new Response(obj.body, { headers });
}

// ---------- photos ----------
async function servePhoto(request, env, url) {
  // /photo/<id>?size=thumb|full&t=<token>
  const id = url.pathname.split("/")[2] || "";
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("Not found", { status: 404 });
  const admin = await isAdmin(request, env);
  const row = await env.DB.prepare("SELECT r2_key, status, content_type FROM photos WHERE id = ?").bind(id).first();
  if (!row) return new Response("Not found", { status: 404 });

  if (!admin) {
    const token = url.searchParams.get("t");
    const g = await getGuest(env, token);
    if (!g || row.status !== "approved") return new Response("Not found", { status: 404 });
  }

  const wantThumb = url.searchParams.get("size") === "thumb";
  let obj = wantThumb ? await env.PHOTOS.get(`thumb/${id}.jpg`) : null;
  if (!obj) obj = await env.PHOTOS.get(row.r2_key);
  if (!obj) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("cache-control", "private, max-age=86400");
  if (url.searchParams.get("dl")) {
    headers.set("content-disposition", `attachment; filename="wedding-${id.slice(0, 8)}.${row.r2_key.split(".").pop()}"`);
  }
  return new Response(obj.body, { headers });
}

// ---------- admin API ----------
async function adminApi(request, env, url) {
  const path = url.pathname;

  if (path === "/api/admin/login" && request.method === "POST") {
    const { key } = await request.json().catch(() => ({}));
    const expected = cleanPw(env.ADMIN_KEY);
    const given = cleanPw(key);
    if (!expected) return json({ error: "The admin password (ADMIN_KEY) isn't set on this Worker." }, 500);
    if (given !== expected) {
      const caseOnly = given.toLowerCase() === expected.toLowerCase();
      // Visible only to you via `npx wrangler tail` — lengths, never the password itself
      console.log(`Admin login mismatch: typed ${given.length} chars, saved password is ${expected.length} chars` +
        `${caseOnly ? " (same letters, different capitals)" : ""}; raw secret length ${(env.ADMIN_KEY || "").length}`);
      return json({ error: caseOnly ? "Wrong password — check Caps Lock (the capitals don't match)." : "Wrong password" }, 401);
    }
    const v = await sha256("wedding-admin:" + env.ADMIN_KEY);
    return json({ ok: true }, 200, {
      "set-cookie": `wa_admin=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`,
    });
  }
  if (path === "/api/admin/logout") {
    return json({ ok: true }, 200, { "set-cookie": "wa_admin=; Path=/; Max-Age=0" });
  }

  if (!(await isAdmin(request, env))) return json({ error: "Not signed in" }, 401);

  // Guests -------------------------------------------------------
  if (path === "/api/admin/guests" && request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM photos p WHERE p.guest_token = g.token AND p.status != 'rejected') AS photos
         FROM guests g ORDER BY g.name COLLATE NOCASE`
    ).all();
    return json({ siteUrl: env.SITE_URL, guests: results });
  }

  if (path === "/api/admin/guests" && request.method === "POST") {
    // Body: { guests: [{name, email, phone, contactBy, notes}] }
    const { guests = [] } = await request.json();
    const existing = await env.DB.prepare("SELECT name, email, phone FROM guests").all();
    const key = (g) => [g.name, g.email, g.phone].map((x) => (x || "").toString().trim().toLowerCase()).join("|");
    const seen = new Set(existing.results.map(key));
    const stmts = [];
    let added = 0, skipped = 0;
    for (const g of guests.slice(0, 2000)) {
      const name = (g.name || "").toString().trim();
      if (!name) { skipped++; continue; }
      const rec = {
        name: name.slice(0, 120),
        email: (g.email || "").toString().trim().slice(0, 200) || null,
        phone: (g.phone || "").toString().trim().slice(0, 40) || null,
      };
      if (seen.has(key(rec))) { skipped++; continue; }
      seen.add(key(rec));
      stmts.push(
        env.DB.prepare(
          "INSERT INTO guests (token, name, email, phone, contact_by, notes) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(newToken(), rec.name, rec.email, rec.phone,
          (g.contactBy || "").toString().slice(0, 10) || null,
          (g.notes || "").toString().slice(0, 300) || null)
      );
      added++;
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ added, skipped });
  }

  let m = path.match(/^\/api\/admin\/guests\/([a-z0-9]+)\/(sent|delete)$/);
  if (m && request.method === "POST") {
    if (m[2] === "sent") {
      await env.DB.prepare("UPDATE guests SET sent_at = datetime('now') WHERE token = ?").bind(m[1]).run();
    } else {
      const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE guest_token = ?").bind(m[1]).first();
      if (n > 0) return json({ error: "This guest has uploaded photos, so they can't be removed." }, 409);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM hearts WHERE guest_token = ?").bind(m[1]),
        env.DB.prepare("DELETE FROM comments WHERE guest_token = ?").bind(m[1]),
        env.DB.prepare("DELETE FROM guests WHERE token = ?").bind(m[1]),
      ]);
    }
    return json({ ok: true });
  }

  // Photos -------------------------------------------------------
  if (path === "/api/admin/photos" && request.method === "GET") {
    const status = url.searchParams.get("status") || "pending";
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.status, p.width, p.height, p.bytes, p.taken_at, p.uploaded_at, p.caption,
              p.r2_key, g.name AS guest,
              (SELECT COUNT(*) FROM hearts h WHERE h.photo_id = p.id) AS hearts
         FROM photos p JOIN guests g ON g.token = p.guest_token
        WHERE (? = 'all' OR p.status = ?)
        ORDER BY COALESCE(p.taken_at, p.uploaded_at)`
    ).bind(status, status).all();
    return json({ photos: results });
  }

  if (path === "/api/admin/photos/status" && request.method === "POST") {
    // Body: { ids: [...], status: 'approved'|'rejected'|'pending' }
    const { ids = [], status } = await request.json();
    if (!["approved", "rejected", "pending"].includes(status)) return json({ error: "Bad status" }, 400);
    const stmts = ids.filter((id) => /^[0-9a-f-]{36}$/.test(id)).slice(0, 1000)
      .map((id) => env.DB.prepare("UPDATE photos SET status = ? WHERE id = ?").bind(status, id));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, updated: stmts.length });
  }

  if (path === "/api/admin/settings" && request.method === "GET") {
    return json(await getSettings(env));
  }
  if (path === "/api/admin/settings" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const allowed = { couple: 80, welcome: 400, invite_subject: 150, invite_msg: 1500 };
    const stmts = Object.entries(body).filter(([k]) => k in allowed).map(([k, v]) =>
      env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(k, (v ?? "").toString().slice(0, allowed[k])));
    if (stmts.length) await env.DB.batch(stmts);
    return json(await getSettings(env));
  }
  if (path === "/api/admin/cover" && request.method === "POST") {
    const type = request.headers.get("content-type") || "";
    if (type !== "image/jpeg") return json({ error: "Expected a JPEG" }, 415);
    const buf = await request.arrayBuffer();
    if (buf.byteLength > 8 * 1024 * 1024) return json({ error: "Image too large" }, 413);
    await env.PHOTOS.put("site/cover.jpg", buf, { httpMetadata: { contentType: "image/jpeg" } });
    const v = Date.now().toString(36);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('cover_v', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(v).run();
    return json({ ok: true, coverV: v });
  }
  if (path === "/api/admin/cover" && request.method === "DELETE") {
    await env.PHOTOS.delete("site/cover.jpg");
    await env.DB.prepare("DELETE FROM settings WHERE key = 'cover_v'").run();
    return json({ ok: true });
  }

  if (path === "/api/admin/comments" && request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.photo_id, c.body, c.status, c.created_at, g.name AS guest
         FROM comments c JOIN guests g ON g.token = c.guest_token
        ORDER BY c.created_at DESC LIMIT 500`
    ).all();
    return json({ comments: results });
  }

  if (path === "/api/admin/comments/status" && request.method === "POST") {
    const { ids = [], status } = await request.json();
    if (!["visible", "hidden"].includes(status)) return json({ error: "Bad status" }, 400);
    const stmts = ids.filter((id) => /^[0-9a-f-]{36}$/.test(id)).slice(0, 500)
      .map((id) => env.DB.prepare("UPDATE comments SET status = ? WHERE id = ?").bind(status, id));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true });
  }

  if (path === "/api/admin/stats") {
    const r = await env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM guests) AS guests,
         (SELECT COUNT(*) FROM guests WHERE sent_at IS NOT NULL) AS sent,
         (SELECT COUNT(DISTINCT guest_token) FROM photos) AS contributors,
         (SELECT COUNT(*) FROM photos WHERE status='pending') AS pending,
         (SELECT COUNT(*) FROM photos WHERE status='approved') AS approved,
         (SELECT COUNT(*) FROM photos WHERE status='rejected') AS rejected,
         (SELECT COUNT(*) FROM hearts) AS hearts,
         (SELECT COUNT(*) FROM comments WHERE status='visible') AS comments`
    ).first();
    return json(r);
  }

  return json({ error: "Not found" }, 404);
}
