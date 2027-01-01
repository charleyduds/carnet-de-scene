const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });

const fail = (message, status = 400) =>
  json({ error: message }, status);

const newId = () => crypto.randomUUID();

async function readBody(request) {
  const length = Number(request.headers.get("content-length") || 0);

  if (length > 1_000_000) {
    throw new Error("BODY_TOO_LARGE");
  }

  const raw = await request.text();

  if (raw.length > 1_000_000) {
    throw new Error("BODY_TOO_LARGE");
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("INVALID_JSON");
  }
}


const SESSION_COOKIE = "carnet_session";
const SESSION_TTL_SECONDS = 12 * 60 * 60;

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value) {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

async function getSessionKey(env) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function createSession(env) {
  const payload = toBase64Url(
    new TextEncoder().encode(JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
    }))
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    await getSessionKey(env),
    new TextEncoder().encode(payload)
  );

  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

async function validSession(request, env) {
  if (!env.SESSION_SECRET) return false;

  try {
    const cookies = request.headers.get("Cookie") || "";
    const match = cookies.match(/(?:^|;\s*)carnet_session=([^;]+)/);
    if (!match) return false;

    const parts = match[1].split(".");
    if (parts.length !== 2) return false;

    const valid = await crypto.subtle.verify(
      "HMAC",
      await getSessionKey(env),
      fromBase64Url(parts[1]),
      new TextEncoder().encode(parts[0])
    );

    if (!valid) return false;

    const data = JSON.parse(
      new TextDecoder().decode(fromBase64Url(parts[0]))
    );

    return Number.isInteger(data.exp) &&
      data.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function authorized(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7).trim()
    : "";

  if (env.ADMIN_TOKEN && token && token === env.ADMIN_TOKEN) {
    return true;
  }

  return validSession(request, env);
}


async function activeConcert(db) {
  return db.prepare(`
    SELECT id, name, suggestions_open, voting_open
    FROM concerts
    WHERE is_active = 1
    ORDER BY created_at DESC
    LIMIT 1
  `).first();
}
// Sessions publiques du mode scène

function newStageToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return toBase64Url(bytes);
}

async function hashStageToken(token) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );

  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}


async function getStageEncryptionKey(env) {
  const secret = new TextEncoder().encode(env.SESSION_SECRET);
  const keyMaterial = await crypto.subtle.digest("SHA-256", secret);

  return crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptStageToken(token, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await getStageEncryptionKey(env),
    new TextEncoder().encode(token)
  );

  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(encrypted), iv.length);

  return toBase64Url(combined);
}

async function decryptStageToken(value, env) {
  try {
    const combined = fromBase64Url(value);
    const iv = combined.slice(0, 12);
    const encrypted = combined.slice(12);

    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      await getStageEncryptionKey(env),
      encrypted
    );

    return new TextDecoder().decode(decrypted);
  } catch {
    return null;
  }
}

async function getActiveStageSession(db, token) {
  if (!token) return null;

  const tokenHash = await hashStageToken(token);

  const session = await db.prepare(`
    SELECT
      ss.id,
      ss.concert_id,
      ss.started_at,
      ss.expires_at,
      ss.current_song_id,
      ss.scroll_position,
      ss.is_playing,
      ss.updated_at,
      c.name AS concert_name
    FROM stage_sessions ss
    JOIN concerts c ON c.id = ss.concert_id
    WHERE ss.token_hash = ?
      AND ss.ended_at IS NULL
        LIMIT 1
 `).bind(tokenHash).first();

  return session;
}

// Conserve les champs supplémentaires du carnet,
// par exemple semis, sans modifier les paroles ou accords.

function songExtra(song) {
  const {
    id,
    title,
    artist,
    cat,
    text,
    speed,
    ...extra
  } = song;

  return JSON.stringify(extra);
}

function setExtra(set) {
  const { id, name, ids, ...extra } = set;
  return JSON.stringify(extra);
}

function restoreSong(row) {
  let extra = {};

  try {
    extra = JSON.parse(row.extra_json || "{}");
  } catch {
    extra = {};
  }

  return {
    ...extra,
    id: row.id,
    title: row.title,
    artist: row.artist,
    cat: row.category,
    text: row.body,
    ...(row.speed === null ? {} : { speed: row.speed })
  };
}

async function getSets(db) {
  const result = await db.prepare(`
    SELECT id, name, extra_json
    FROM sets
    ORDER BY name COLLATE NOCASE
  `).all();

  const sets = [];

  for (const row of result.results || []) {
    const songs = await db.prepare(`
      SELECT song_id
      FROM set_songs
      WHERE set_id = ?
      ORDER BY position
    `).bind(row.id).all();

    let extra = {};

    try {
      extra = JSON.parse(row.extra_json || "{}");
    } catch {
      extra = {};
    }

    sets.push({
      ...extra,
      id: row.id,
      name: row.name,
      ids: (songs.results || []).map(song => song.song_id)
    });
  }

  return sets;
}
function isSameOrigin(request) {
  const origin = request.headers.get("Origin");
  return origin === new URL(request.url).origin;
}
async function hashIp(ip, env) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(ip)
  );

  return Array.from(new Uint8Array(signature))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}
function getClientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (!env.DB) {
    return fail("Base D1 non configurée.", 503);
  }

  const url = new URL(request.url);
  const path = url.pathname
    .replace(/^\/api\/?/, "")
    .replace(/\/+$/, "");

  const method = request.method.toUpperCase();

if (!["GET", "HEAD"].includes(method) && !isSameOrigin(request)) {
  return fail("Origine non autorisée.", 403);
}

try {
    // =================================
    // ROUTES PUBLIQUES
    // =================================

   
    if (path === "public/suggest" && method === "POST") {
      const data = await readBody(request);
const session = await getActiveStageSession(env.DB, data?.token);
const concert = session
  ? await env.DB.prepare(`
      SELECT * FROM concerts WHERE id = ?
    `).bind(session.concert_id).first()
  : null;

      if (!concert) {
        return fail("Aucun concert en cours.", 409);
      }

      if (!concert.suggestions_open) {
        return fail("Les suggestions sont fermées.", 403);
      }

      const songId = String(data?.song_id || "");

const selectedSong = songId
  ? await env.DB.prepare(`
      SELECT s.id, s.title, s.artist
      FROM concert_songs cs
      JOIN songs s ON s.id = cs.song_id
      WHERE cs.concert_id = ?
        AND cs.song_id = ?
    `).bind(concert.id, songId).first()
  : null;

if (!selectedSong) {
  return fail("Choisis une chanson dans la liste du concert.");
}

const title = selectedSong.title;
const artist = selectedSong.artist || "";
const note = "";
      

      if (title.length < 2) {
        return fail("Indique un titre de chanson.");
      }

      await env.DB.prepare(`
        INSERT INTO suggestions
          (id, concert_id, title, artist, note)
        VALUES (?, ?, ?, ?, ?)
      `).bind(
        newId(),
        concert.id,
        title,
        artist,
        note
      ).run();

      return json({
        ok: true,
        message: "Suggestion envoyée."
      }, 201);
    }

   if (path === "public/vote" && method === "POST") {
  const data = await readBody(request);
  const session = await getActiveStageSession(env.DB, data?.token);

  if (!session) {
    return fail("Ce concert n'est plus accessible.", 404);
  }

  const concert = await env.DB.prepare(`
    SELECT * FROM concerts WHERE id = ?
  `).bind(session.concert_id).first();

  if (!concert) {
    return fail("Aucun concert en cours.", 409);
  }

  if (!concert.voting_open) {
    return fail("Les cœurs sont fermés.", 403);
  }

  const songId = String(data?.song_id || "");

  if (!songId || songId !== session.current_song_id) {
    return fail("Les cœurs sont réservés à la chanson en cours.", 403);
  }

  const result = await env.DB.prepare(`
    INSERT INTO votes (id, concert_id, song_id, voter_key)
    VALUES (?, ?, ?, ?)
  `).bind(
    newId(),
    concert.id,
    songId,
    newId()
  ).run();

  return json({ ok: true });
}
  
    // Lire les chansons d'une session publique
    if (path === "public/stage" && method === "GET") {
      const token = url.searchParams.get("token");
      const session = await getActiveStageSession(env.DB, token);

      if (!session) {
        return fail("Ce concert n'est plus accessible.", 404);
      }

    const songs = await env.DB.prepare(`
  SELECT
    s.id,
    s.title,
    s.artist,
    s.body,
    cs.position,
    (
      SELECT COUNT(*)
      FROM votes v
      WHERE v.concert_id = cs.concert_id
        AND v.song_id = cs.song_id
    ) AS heart_count
  FROM concert_songs cs
  JOIN songs s ON s.id = cs.song_id
  WHERE cs.concert_id = ?
  ORDER BY cs.position
`).bind(session.concert_id).all();

      return json({
        concert: {
          name: session.concert_name
        },
        session: {
          current_song_id: session.current_song_id,
          scroll_position: session.scroll_position,
          is_playing: session.is_playing,
          updated_at: session.updated_at,
          expires_at: session.expires_at
        },
        songs: songs.results || []
      });
    }
    // =================================
    // ROUTES PRIVÉES
    // =================================
 // Connexion de l'artiste
    if (path === "artist/login" && method === "POST") {
      if (!isSameOrigin(request)) {
        return fail("Origine non autorisée.", 403);
      }

      if (!env.ADMIN_TOKEN || !env.SESSION_SECRET) {
        return fail("Authentification non configurée.", 503);
      }

      const ip = getClientIp(request);
      const ipHash = await hashIp(ip, env);
      const now = Math.floor(Date.now() / 1000);

      const attempt = await env.DB.prepare(
        "SELECT attempts, window_start, blocked_until FROM login_attempts WHERE ip_hash = ?"
      ).bind(ipHash).first();

      if (attempt && attempt.blocked_until > now) {
        return fail("Trop de tentatives. Réessayez dans 15 minutes.", 429);
      }

      const data = await readBody(request);
      const password = String(data?.password || "");

      if (!password || password !== env.ADMIN_TOKEN) {
        await env.DB.prepare(`
          INSERT INTO login_attempts
            (ip_hash, attempts, window_start, blocked_until)
          VALUES (?, 1, ?, 0)
          ON CONFLICT(ip_hash) DO UPDATE SET
            attempts = CASE
              WHEN excluded.window_start - login_attempts.window_start >= 900
              THEN 1
              ELSE login_attempts.attempts + 1
            END,
            window_start = CASE
              WHEN excluded.window_start - login_attempts.window_start >= 900
              THEN excluded.window_start
              ELSE login_attempts.window_start
            END,
            blocked_until = CASE
              WHEN (CASE
                WHEN excluded.window_start - login_attempts.window_start >= 900
                THEN 1
                ELSE login_attempts.attempts + 1
              END) >= 5
              THEN ? + 900
              ELSE 0
            END
        `).bind(ipHash, now, now).run();

        return fail("Mot de passe incorrect.", 401);
      }

      await env.DB.prepare(
        "DELETE FROM login_attempts WHERE ip_hash = ?"
      ).bind(ipHash).run();

      const session = await createSession(env);

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie":
            `${SESSION_COOKIE}=${session}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SECONDS}`
        }
      });
    }

  // Déconnexion de l'artiste
    if (path === "artist/logout" && method === "POST") {
      if (!isSameOrigin(request)) {
        return fail("Origine non autorisée.", 403);
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie":
            `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`
        }
      });
    }

    if (!(await authorized(request, env))) {
      return fail("Accès privé.", 401);
    }
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && !isSameOrigin(request)) {
      return fail("Origine non autorisée.", 403);
    }
      // Démarrer une session publique
   // Retrouver le concert public actuellement actif
if (path === "artist/stage/current" && method === "GET") {
  const active = await env.DB.prepare(`
    SELECT
      c.id AS concert_id,
      c.name,
      c.source_set_id,
      s.id AS session_id,
      s.token_encrypted,
      s.current_song_id
    FROM concerts c
    JOIN stage_sessions s ON s.concert_id = c.id
    WHERE c.is_active = 1
      AND s.ended_at IS NULL
    ORDER BY s.started_at DESC
    LIMIT 1
  `).first();

  if (!active) {
    return json({ active: false });
  }

  const token = await decryptStageToken(
    active.token_encrypted,
    env
  );

  if (!token) {
    return fail("Impossible de récupérer le QR code de ce concert.", 500);
  }

  const songs = await env.DB.prepare(`
    SELECT song_id
    FROM concert_songs
    WHERE concert_id = ?
    ORDER BY position
  `).bind(active.concert_id).all();

  return json({
    active: true,
    concert_id: active.concert_id,
    session_id: active.session_id,
    set_id: active.source_set_id,
    name: active.name,
    token,
    current_song_id: active.current_song_id,
    song_ids: (songs.results || []).map(song => song.song_id)
  });
}
if (path === "artist/stage/start" && method === "POST") {
  const now = Math.floor(Date.now() / 1000);
  const data = await readBody(request);

  const setId = String(data?.set_id || "").trim();
  const name = String(data?.name || "").trim().slice(0, 120);

  const songIds = Array.isArray(data?.song_ids)
    ? [...new Set(data.song_ids.map(String))]
    : [];

  if (!setId || !name || !songIds.length) {
    return fail("Concert, nom ou liste de chansons manquant.");
  }
  const deletedSet = await env.DB.prepare(`
    SELECT id FROM deleted_sets WHERE id = ?
  `).bind(setId).first();

  if (deletedSet) {
    return fail("Cette liste a été supprimée. Recharge le carnet avant de démarrer le concert.", 404);
  }
  if (songIds.length > 500) {
    return fail("Trop de chansons pour ce concert.");
  }

  const placeholders = songIds.map(() => "?").join(",");

  const existingSongs = await env.DB.prepare(`
    SELECT id FROM songs
    WHERE id IN (${placeholders})
  `).bind(...songIds).all();

  if ((existingSongs.results || []).length !== songIds.length) {
    return fail("Certaines chansons sont introuvables.");
  }

  // Rechercher une session active liée à cette liste de concerts.
  const active = await env.DB.prepare(`
    SELECT
      c.id AS concert_id,
      s.id AS session_id,
      s.token_encrypted
    FROM concerts c
    JOIN stage_sessions s ON s.concert_id = c.id
    WHERE c.source_set_id = ?
      AND c.is_active = 1
      AND s.ended_at IS NULL
    ORDER BY s.started_at DESC
    LIMIT 1
  `).bind(setId).first();

  // Si le concert existe déjà, retrouver son QR et actualiser ses chansons.
  if (active) {
    const token = await decryptStageToken(
      active.token_encrypted,
      env
    );

    if (!token) {
      return fail(
        "Le QR de cette ancienne session ne peut pas être récupéré. Termine-la puis démarre un nouveau concert."
      );
    }

    const statements = [
      env.DB.prepare(`
        UPDATE concerts
        SET name = ?
        WHERE id = ?
      `).bind(name, active.concert_id),

      env.DB.prepare(`
        DELETE FROM concert_songs
        WHERE concert_id = ?
      `).bind(active.concert_id)
    ];

    songIds.forEach((songId, index) => {
      statements.push(env.DB.prepare(`
        INSERT INTO concert_songs
          (concert_id, song_id, position)
        VALUES (?, ?, ?)
      `).bind(active.concert_id, songId, index));
    });

    statements.push(env.DB.prepare(`
      UPDATE stage_sessions
      SET current_song_id = CASE
        WHEN current_song_id IN (${placeholders})
        THEN current_song_id
        ELSE NULL
      END,
      updated_at = ?
      WHERE id = ?
    `).bind(...songIds, now, active.session_id));

    await env.DB.batch(statements);

    return json({
      ok: true,
      concert_id: active.concert_id,
      session_id: active.session_id,
      token,
      reused: true
    });
  }

  // Aucun concert actif correspondant : créer une nouvelle session.
  const concertId = newId();
  const sessionId = newId();
  const token = newStageToken();
  const tokenHash = await hashStageToken(token);
  const tokenEncrypted = await encryptStageToken(token, env);
  const expiresAt = 253402300799;

  const statements = [
    env.DB.prepare(`
      UPDATE stage_sessions
      SET ended_at = ?
      WHERE ended_at IS NULL
    `).bind(now),

    env.DB.prepare(`
      UPDATE concerts SET is_active = 0
    `),

    env.DB.prepare(`
      INSERT INTO concerts (
        id, name, is_active, suggestions_open,
        voting_open, source_set_id
      )
      VALUES (?, ?, 1, 0, 0, ?)
    `).bind(concertId, name, setId)
  ];

  songIds.forEach((songId, index) => {
    statements.push(env.DB.prepare(`
      INSERT INTO concert_songs
        (concert_id, song_id, position)
      VALUES (?, ?, ?)
    `).bind(concertId, songId, index));
  });

  statements.push(env.DB.prepare(`
    INSERT INTO stage_sessions (
      id, concert_id, token_hash, token_encrypted,
      started_at, expires_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    sessionId,
    concertId,
    tokenHash,
    tokenEncrypted,
    now,
    expiresAt,
    now
  ));

  await env.DB.batch(statements);

  return json({
    ok: true,
    concert_id: concertId,
    session_id: sessionId,
    token,
    expires_at: expiresAt,
    reused: false
  }, 201);
}
// Supprimer définitivement une chanson du carnet
if (path === "artist/song/delete" && method === "POST") {
  const data = await readBody(request);
  const songId = String(data?.id || "").trim();

  if (!songId) {
    return fail("Identifiant de chanson manquant.");
  }

  const now = Math.floor(Date.now() / 1000);

  await env.DB.batch([
    env.DB.prepare(`
      INSERT OR IGNORE INTO deleted_songs (id, deleted_at)
      VALUES (?, ?)
    `).bind(songId, now),

    env.DB.prepare(`
      DELETE FROM songs WHERE id = ?
    `).bind(songId)
  ]);

  return json({ ok: true, deleted: true });
}
// Supprimer une liste de concert et fermer son accès public
if (path === "artist/sets/delete" && method === "POST") {
  const data = await readBody(request);
  const setId = String(data?.set_id || "").trim();

  if (!setId) {
    return fail("Identifiant du concert manquant.");
  }
const now = Math.floor(Date.now() / 1000);

await env.DB.prepare(`
  INSERT OR IGNORE INTO deleted_sets (id, deleted_at)
  VALUES (?, ?)
`).bind(setId, now).run();
 
  await env.DB.batch([
    env.DB.prepare(`
      UPDATE stage_sessions
      SET ended_at = ?, is_playing = 0, updated_at = ?
      WHERE ended_at IS NULL
        AND concert_id IN (
          SELECT id FROM concerts
          WHERE source_set_id = ?
        )
    `).bind(now, now, setId),

    env.DB.prepare(`
      UPDATE concerts
      SET is_active = 0
      WHERE source_set_id = ?
    `).bind(setId),

    env.DB.prepare(`
      DELETE FROM set_songs
      WHERE set_id = ?
    `).bind(setId),

    env.DB.prepare(`
      DELETE FROM sets
      WHERE id = ?
    `).bind(setId)
  ]);

  return json({ ok: true, deleted: true });
}


    // Terminer une session publique
    if (path === "artist/stage/stop" && method === "POST"){
    const now = Math.floor(Date.now() / 1000);
    const activeSession = await env.DB.prepare(`
  SELECT id, concert_id
  FROM stage_sessions
  WHERE ended_at IS NULL
  ORDER BY started_at DESC
  LIMIT 1
`).first();
      if (!activeSession) {
  return json({ ok: true, ended: 0 });
}

      await env.DB.batch([
        env.DB.prepare(`
          UPDATE stage_sessions
          SET ended_at = ?, is_playing = 0, updated_at = ?
          WHERE id = ?
        `).bind(now, now, activeSession.id),

        env.DB.prepare(`
          UPDATE concerts
          SET is_active = 0
          WHERE id = ?
        `).bind(activeSession.concert_id)
      ]);

      return json({ ok: true, ended: 1 });
    }
      // Synchroniser la lecture avec le public
    if (path === "artist/stage/state" && method === "POST") {
      const data = await readBody(request);
      const now = Math.floor(Date.now() / 1000);

      const activeSession = await env.DB.prepare(`
        SELECT id, concert_id
        FROM stage_sessions
        WHERE ended_at IS NULL
        ORDER BY started_at DESC
        LIMIT 1
    `).first();

      if (!activeSession) {
        return fail("Aucun concert public actif.", 404);
      }

      const songId = String(data?.current_song_id || "");
      const scrollPosition = Number(data?.scroll_position);
      const isPlaying = data?.is_playing;

      if (
        !songId ||
        !Number.isFinite(scrollPosition) ||
        scrollPosition < 0 ||
        typeof isPlaying !== "boolean"
      ) {
        return fail("État de lecture invalide.");
      }

      const song = await env.DB.prepare(`
        SELECT song_id
        FROM concert_songs
        WHERE concert_id = ?
          AND song_id = ?
      `).bind(activeSession.concert_id, songId).first();

      if (!song) {
        return fail("Cette chanson ne fait pas partie du concert.");
      }

      await env.DB.prepare(`
        UPDATE stage_sessions
        SET current_song_id = ?,
            scroll_position = ?,
            is_playing = ?,
            updated_at = ?
        WHERE id = ?
      `).bind(
        songId,
        scrollPosition,
        isPlaying ? 1 : 0,
        now,
        activeSession.id
      ).run();

      return json({ ok: true });
    }
    // Récupérer toutes les chansons.

 if (path === "artist/songs" && method === "GET") {
  const [result, deleted] = await Promise.all([
    env.DB.prepare(`
      SELECT
        id, title, artist, category, body, speed, extra_json
      FROM songs
      WHERE id NOT IN (
        SELECT id FROM deleted_songs
      )
      ORDER BY sort_title
    `).all(),

    env.DB.prepare(`
      SELECT id FROM deleted_songs
    `).all()
  ]);

  return json({
    songs: (result.results || []).map(restoreSong),
    deleted_ids: (deleted.results || []).map(row => row.id)
  });
}

    // Importer les chansons en conservant
    // les champs supplémentaires du carnet.

 if (path === "artist/songs" && method === "POST") {
  const data = await readBody(request);

  if (!Array.isArray(data?.songs)) {
    return fail("Liste de chansons invalide.");
  }

  if (data.songs.length > 500) {
    return fail("Trop de chansons dans cet import.");
  }

  const deleted = await env.DB.prepare(`
    SELECT id FROM deleted_songs
  `).all();

  const deletedIds = new Set(
    (deleted.results || []).map(row => row.id)
  );

  const statements = [];
const deletedSongs = await env.DB.prepare(`
  SELECT id FROM deleted_songs
`).all();

const deletedSongIds = new Set(
  (deletedSongs.results || []).map(row => row.id)
);
  for (const song of data.songs) {
    if (!song || !song.id || !song.title) {
      return fail(
        "Une chanson ne possède pas d'identifiant ou de titre."
      );
    }

    // Ne jamais réintroduire une chanson supprimée.
    if (deletedIds.has(String(song.id))) {
      continue;
    }

    const speed = Number.isInteger(song.speed)
      ? song.speed
      : null;

    statements.push(env.DB.prepare(`
      INSERT INTO songs (
        id,
        title,
        artist,
        category,
        body,
        sort_title,
        speed,
        extra_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        artist = excluded.artist,
        category = excluded.category,
        body = excluded.body,
        sort_title = excluded.sort_title,
        speed = excluded.speed,
        extra_json = excluded.extra_json
    `).bind(
      String(song.id),
      String(song.title).slice(0, 160),
      String(song.artist || "").slice(0, 160),
      String(song.cat || "").slice(0, 80),
      String(song.text ?? ""),
      String(song.title).toLocaleLowerCase("fr"),
      speed,
      songExtra(song)
    ));
  }

  if (statements.length) {
    await env.DB.batch(statements);
  }

  return json({
    ok: true,
    imported: statements.length
  });
}
    // Récupérer les listes.

   if (path === "artist/sets" && method === "GET") {
  const [sets, deleted] = await Promise.all([
    getSets(env.DB),
    env.DB.prepare(`
      SELECT id FROM deleted_sets
    `).all()
  ]);

  return json({
    sets,
    deleted_ids: (deleted.results || []).map(row => row.id)
  });
}

    // Importer les listes et leurs chansons.

    if (path === "artist/sets" && method === "POST") {
      const data = await readBody(request);

      if (!Array.isArray(data?.sets)) {
        return fail("Liste de listes invalide.");
      }

      if (data.sets.length > 200) {
        return fail("Trop de listes dans cet import.");
      }
const deletedSongs = await env.DB.prepare(`
  SELECT id FROM deleted_songs
`).all();

const deletedSongIds = new Set(
  (deletedSongs.results || []).map(row => row.id)
);
      const statements = [];

      for (const set of data.sets) {
const deleted = await env.DB.prepare(`
  SELECT id FROM deleted_sets WHERE id = ?
`).bind(String(set?.id || "")).first();

if (deleted) {
  continue;
}
        if (
          !set ||
          !set.id ||
          !set.name ||
          !Array.isArray(set.ids)
        ) {
          return fail("Une liste possède des données invalides.");
        }

    

        const songIds = [...new Set(set.ids.map(String))]
          .filter(id => !deletedSongIds.has(id));

        if (songIds.length > 500) {
          return fail("Une liste contient trop de chansons.");
        }

        statements.push(env.DB.prepare(`
          INSERT INTO sets (id, name, extra_json)
          VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            extra_json = excluded.extra_json
        `).bind(
          String(set.id),
          String(set.name).slice(0, 160),
          setExtra(set)
        ));

        statements.push(env.DB.prepare(`
          DELETE FROM set_songs WHERE set_id = ?
        `).bind(String(set.id)));

        songIds.forEach((songId, index) => {
          statements.push(env.DB.prepare(`
            INSERT INTO set_songs (set_id, song_id, position)
            VALUES (?, ?, ?)
          `).bind(
            String(set.id),
            songId,
            index
          ));
        });
      }

      if (statements.length > 1000) {
        return fail("Import trop volumineux. Fractionne les listes.");
      }

      if (statements.length) {
        await env.DB.batch(statements);
      }

      return json({
        ok: true,
        imported: data.sets.length
      });
    }

    // Créer un concert et lui associer ses chansons.

    if (path === "artist/concert" && method === "POST") {
      const data = await readBody(request);
      const name = String(data?.name || "").trim().slice(0, 120);

      if (!name) {
        return fail("Nom de concert manquant.");
      }

      const songIds = Array.isArray(data?.song_ids)
        ? [...new Set(data.song_ids.map(String))]
        : [];

      if (songIds.length > 500) {
        return fail("Trop de chansons pour ce concert.");
      }

      const concertId = newId();

      const statements = [
        env.DB.prepare(`
          UPDATE concerts SET is_active = 0
        `),
        env.DB.prepare(`
          INSERT INTO concerts (id, name, is_active)
          VALUES (?, ?, 1)
        `).bind(concertId, name)
      ];

      songIds.forEach((songId, index) => {
        statements.push(env.DB.prepare(`
          INSERT INTO concert_songs
            (concert_id, song_id, position)
          VALUES (?, ?, ?)
        `).bind(concertId, songId, index));
      });

      await env.DB.batch(statements);

      return json({
        ok: true,
        concert_id: concertId
      }, 201);
    }

   // Ouvrir ou fermer les suggestions et les votes.

if (path === "artist/control" && method === "POST") {
  const data = await readBody(request);
  const concert = await activeConcert(env.DB);

  if (!concert) {
    return fail("Aucun concert actif.", 404);
  }

  const allowed = [
    "suggestions_open",
    "voting_open"
  ];

  const updates = allowed.filter(
    key => typeof data?.[key] === "boolean"
  );

  if (!updates.length) {
    return fail("Aucun réglage valide.");
  }

  const sql = `
    UPDATE concerts
    SET ${updates.map(key => `${key} = ?`).join(", ")}
    WHERE id = ?
  `;

  await env.DB.prepare(sql).bind(
    ...updates.map(key => data[key] ? 1 : 0),
    concert.id
  ).run();

  return json({ ok: true });
}

    // Tableau de bord de l'artiste.

    if (path === "artist/dashboard" && method === "GET") {
      const concert = await activeConcert(env.DB);

      if (!concert) {
        return json({
          concert: null,
          songs: [],
          suggestions: []
        });
      }

      const [songs, suggestions] = await Promise.all([
        env.DB.prepare(`
          SELECT
            s.id,
            s.title,
            s.artist,
            s.category,
            s.speed,
            cs.position,
            (
              SELECT COUNT(*)
              FROM votes v
              WHERE v.concert_id = cs.concert_id
                AND v.song_id = s.id
            ) AS votes
          FROM concert_songs cs
          JOIN songs s ON s.id = cs.song_id
          WHERE cs.concert_id = ?
          ORDER BY cs.position, s.sort_title
        `).bind(concert.id).all(),

        env.DB.prepare(`
          SELECT
            id, title, artist, note, status, created_at
          FROM suggestions
          WHERE concert_id = ?
          ORDER BY created_at DESC
        `).bind(concert.id).all()
      ]);

      return json({
        concert,
        songs: songs.results,
        suggestions: suggestions.results
      });
    }

    // Accepter ou refuser une suggestion.

    if (path === "artist/suggestion" && method === "POST") {
      const data = await readBody(request);
      const status = data?.status;
      const suggestionId = String(data?.id || "");
      const now = Math.floor(Date.now() / 1000);
const concert = await env.DB.prepare(`
  SELECT c.*
  FROM stage_sessions ss
  JOIN concerts c ON c.id = ss.concert_id
  WHERE ss.ended_at IS NULL
  ORDER BY ss.started_at DESC
  LIMIT 1
`).first();

      if (!concert) {
        return fail("Aucun concert actif.", 404);
      }

if (data?.action === "delete") {
  const title = String(data?.title || "").trim();
  const artist = String(data?.artist || "").trim();

  if (!title) {
    return fail("Titre invalide.");
  }

  await env.DB.prepare(`
    DELETE FROM suggestions
    WHERE concert_id = ?
      AND LOWER(TRIM(title)) = LOWER(?)
      AND LOWER(TRIM(COALESCE(artist, ''))) = LOWER(?)
  `).bind(
    concert.id,
    title,
    artist
  ).run();

  return json({ ok: true });
}

      if (!["approved", "rejected"].includes(status)) {
        return fail("Statut invalide.");
      }

      if (!suggestionId) {
        return fail("Suggestion invalide.");
      }

      const result = await env.DB.prepare(`
        UPDATE suggestions
        SET status = ?
        WHERE id = ? AND concert_id = ?
      `).bind(
        status,
        suggestionId,
        concert.id
      ).run();

      if (!result.meta?.changes) {
        return fail("Suggestion introuvable.", 404);
      }

      return json({ ok: true });
    }

    return fail("Route inconnue.", 404);

  } catch (error) {
    if (error.message === "BODY_TOO_LARGE") {
      return fail("Requête trop volumineuse.", 413);
    }

    if (error.message === "INVALID_JSON") {
      return fail("Le contenu JSON est invalide.");
    }

    console.error("API error:", error);
    return fail("Erreur serveur.", 500);
  }
}
