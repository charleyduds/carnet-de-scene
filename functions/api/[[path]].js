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

function authorized(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7).trim()
    : "";

  return Boolean(
    env.ADMIN_TOKEN &&
    token &&
    token === env.ADMIN_TOKEN
  );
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

  try {
    // =================================
    // ROUTES PUBLIQUES
    // =================================

    if (path === "public/concert" && method === "GET") {
      const concert = await activeConcert(env.DB);

      if (!concert) {
        return json({
          concert: null,
          songs: [],
          suggestions: []
        });
      }

      // Ne pas exposer les paroles ni les métadonnées
      // privées dans la réponse destinée au public.

      const songs = await env.DB.prepare(`
        SELECT
          s.id,
          s.title,
          s.artist,
          s.category,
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
      `).bind(concert.id).all();

      const suggestions = await env.DB.prepare(`
        SELECT id, title, artist
        FROM suggestions
        WHERE concert_id = ?
          AND status = 'approved'
        ORDER BY created_at DESC
      `).bind(concert.id).all();

      return json({
        concert,
        songs: songs.results,
        suggestions: suggestions.results
      });
    }

    if (path === "public/suggest" && method === "POST") {
      const data = await readBody(request);
      const concert = await activeConcert(env.DB);

      if (!concert) {
        return fail("Aucun concert en cours.", 409);
      }

      if (!concert.suggestions_open) {
        return fail("Les suggestions sont fermées.", 403);
      }

      const title = String(data?.title || "").trim().slice(0, 100);
      const artist = String(data?.artist || "").trim().slice(0, 100);
      const note = String(data?.note || "").trim().slice(0, 240);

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
      const concert = await activeConcert(env.DB);

      if (!concert) {
        return fail("Aucun concert en cours.", 409);
      }

      if (!concert.voting_open) {
        return fail("Les votes sont fermés.", 403);
      }

      const songId = String(data?.song_id || "");
      const voterKey = String(data?.voter_key || "").slice(0, 100);

      if (!songId || voterKey.length < 12) {
        return fail("Vote invalide.");
      }

      const exists = await env.DB.prepare(`
        SELECT 1
        FROM concert_songs
        WHERE concert_id = ? AND song_id = ?
      `).bind(concert.id, songId).first();

      if (!exists) {
        return fail(
          "Cette chanson ne fait pas partie du concert.",
          404
        );
      }

      // La contrainte UNIQUE de D1 protège aussi
      // contre deux votes simultanés identiques.

      const result = await env.DB.prepare(`
        INSERT INTO votes
          (id, concert_id, song_id, voter_key)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(concert_id, song_id, voter_key) DO NOTHING
      `).bind(
        newId(),
        concert.id,
        songId,
        voterKey
      ).run();

      if (!result.meta?.changes) {
        return fail(
          "Tu as déjà voté pour cette chanson.",
          409
        );
      }

      return json({ ok: true });
    }

    // =================================
    // ROUTES PRIVÉES
    // =================================

    if (!authorized(request, env)) {
      return fail("Accès privé.", 401);
    }

    // Récupérer toutes les chansons.

    if (path === "artist/songs" && method === "GET") {
      const result = await env.DB.prepare(`
        SELECT
          id, title, artist, category, body, speed, extra_json
        FROM songs
        ORDER BY sort_title
      `).all();

      return json({
        songs: (result.results || []).map(restoreSong)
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

      const statements = [];

      for (const song of data.songs) {
        if (!song || !song.id || !song.title) {
          return fail(
            "Une chanson ne possède pas d'identifiant ou de titre."
          );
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
      return json({
        sets: await getSets(env.DB)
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

      const statements = [];

      for (const set of data.sets) {
        if (
          !set ||
          !set.id ||
          !set.name ||
          !Array.isArray(set.ids)
        ) {
          return fail("Une liste possède des données invalides.");
        }

        const songIds = [...new Set(set.ids.map(String))];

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

      const songIds = Array.isArray(data.song_ids)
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
      const concert = await activeConcert(env.DB);

      if (!concert) {
        return fail("Aucun concert actif.", 404);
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
