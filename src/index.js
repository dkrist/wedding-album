// Wedding Photo Album — Cloudflare Worker
// Guests get a personal link (/u/<token>) to upload photos.
// Photos go to R2 (full + thumbnail); metadata lives in D1.
// Admin (/admin) imports the guest list, sends links, approves photos, downloads everything.

const MAX_BYTES = 40 * 1024 * 1024; // per photo
const MAX_PER_GUEST = 500;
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
    return json({ name: g.name, couple: env.COUPLE_NAMES, myCount: n });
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
    if (!admin && !(await getGuest(env, token))) return json({ error: "Invalid link" }, 404);
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.width, p.height, p.taken_at, p.caption, g.name AS guest
         FROM photos p JOIN guests g ON g.token = p.guest_token
        WHERE p.status = 'approved'
        ORDER BY COALESCE(p.taken_at, p.uploaded_at)`
    ).all();
    return json({ couple: env.COUPLE_NAMES, photos: results });
  }

  return json({ error: "Not found" }, 404);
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
    return json({ siteUrl: env.SITE_URL, couple: env.COUPLE_NAMES, guests: results });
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
      await env.DB.prepare("DELETE FROM guests WHERE token = ?").bind(m[1]).run();
    }
    return json({ ok: true });
  }

  // Photos -------------------------------------------------------
  if (path === "/api/admin/photos" && request.method === "GET") {
    const status = url.searchParams.get("status") || "pending";
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.status, p.width, p.height, p.bytes, p.taken_at, p.uploaded_at, p.caption,
              p.r2_key, g.name AS guest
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

  if (path === "/api/admin/stats") {
    const r = await env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM guests) AS guests,
         (SELECT COUNT(*) FROM guests WHERE sent_at IS NOT NULL) AS sent,
         (SELECT COUNT(DISTINCT guest_token) FROM photos) AS contributors,
         (SELECT COUNT(*) FROM photos WHERE status='pending') AS pending,
         (SELECT COUNT(*) FROM photos WHERE status='approved') AS approved,
         (SELECT COUNT(*) FROM photos WHERE status='rejected') AS rejected`
    ).first();
    return json(r);
  }

  return json({ error: "Not found" }, 404);
}
