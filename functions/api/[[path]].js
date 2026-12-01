const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,authorization"
    }
  });

const fail = (message, status = 400) => json({ error: message }, status);
const id = () => crypto.randomUUID();

async function body(request) {
  try { return await request.json(); } catch { return null; }
}

function authorized(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return Boolean(env.ADMIN_TOKEN && token && token === env.ADMIN_TOKEN);
}

async function activeConcert(db) {
  return db.prepare(
    "SELECT id, name, suggestions_open, voting_open FROM concerts WHERE is_active = 1 ORDER BY created_at DESC LIMIT 1"
  ).first();
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (!env.DB) return fail("Base D1 non configurée.", 503);

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const method = request.method.toUpperCase();

  try {
    if (path === "public/concert" && method === "GET") {
      const concert = await activeConcert(env.DB);
      if (!concert) return json({ concert: null, songs: [], suggestions: [] });

      const songs = await env.DB.prepare(`
        SELECT s.id, s.title, s.artist, s.category, cs.position,
          (SELECT COUNT(*) FROM votes v WHERE v.concert_id = cs.concert_id AND v.song_id = s.id) AS votes
        FROM concert_songs cs JOIN songs s ON s.id = cs.song_id
        WHERE cs.concert_id = ? ORDER BY cs.position, s.sort_title
      `).bind(concert.id).all();

      const suggestions = await env.DB.prepare(`
        SELECT id, title, artist FROM suggestions
        WHERE concert_id = ? AND status = 'approved'
        ORDER BY created_at DESC
      `).bind(concert.id).all();

      return json({ concert, songs: songs.results, suggestions: suggestions.results });
    }

    if (path === "public/suggest" && method === "POST") {
      const data = await body(request);
      const concert = await activeConcert(env.DB);
      if (!concert) return fail("Aucun concert en cours.", 409);
      if (!concert.suggestions_open) return fail("Les suggestions sont fermées.", 403);
      const title = String(data?.title || "").trim().slice(0, 100);
      const artist = String(data?.artist || "").trim().slice(0, 100);
      const note = String(data?.note || "").trim().slice(0, 240);
      if (title.length < 2) return fail("Indique un titre de chanson.");
      await env.DB.prepare(
        "INSERT INTO suggestions (id, concert_id, title, artist, note) VALUES (?, ?, ?, ?, ?)"
      ).bind(id(), concert.id, title, artist, note).run();
      return json({ ok: true, message: "Suggestion envoyée." }, 201);
    }

    if (path === "public/vote" && method === "POST") {
      const data = await body(request);
      const concert = await activeConcert(env.DB);
      if (!concert) return fail("Aucun concert en cours.", 409);
      if (!concert.voting_open) return fail("Les votes sont fermés.", 403);
      const songId = String(data?.song_id || "");
      const voterKey = String(data?.voter_key || "").slice(0, 100);
      if (!songId || voterKey.length < 12) return fail("Vote invalide.");
      const exists = await env.DB.prepare(
        "SELECT 1 FROM concert_songs WHERE concert_id = ? AND song_id = ?"
      ).bind(concert.id, songId).first();
      if (!exists) return fail("Cette chanson ne fait pas partie du concert.", 404);
      try {
        await env.DB.prepare(
          "INSERT INTO votes (id, concert_id, song_id, voter_key) VALUES (?, ?, ?, ?)"
        ).bind(id(), concert.id, songId, voterKey).run();
      } catch {
        return fail("Tu as déjà voté pour cette chanson.", 409);
      }
      return json({ ok: true });
    }

    if (!authorized(request, env)) return fail("Accès privé.", 401);

    if (path === "artist/songs" && method === "POST") {
      const data = await body(request);
      if (!Array.isArray(data?.songs)) return fail("Liste de chansons invalide.");
      const statements = data.songs.map(s => env.DB.prepare(`
        INSERT INTO songs (id, title, artist, category, body, sort_title)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, artist=excluded.artist, category=excluded.category,
          body=excluded.body, sort_title=excluded.sort_title
      `).bind(
        String(s.id), String(s.title || "").slice(0, 160),
        String(s.artist || "").slice(0, 160), String(s.cat || "").slice(0, 80),
        String(s.text || ""), String(s.title || "").toLocaleLowerCase("fr")
      ));
      if (statements.length) await env.DB.batch(statements);
      return json({ ok: true, imported: statements.length });
    }

    if (path === "artist/concert" && method === "POST") {
      const data = await body(request);
      const name = String(data?.name || "").trim().slice(0, 120);
      if (!name) return fail("Nom de concert manquant.");
      const concertId = id();
      await env.DB.prepare("UPDATE concerts SET is_active = 0").run();
      await env.DB.prepare(
        "INSERT INTO concerts (id, name, is_active) VALUES (?, ?, 1)"
      ).bind(concertId, name).run();

      const songIds = Array.isArray(data.song_ids) ? data.song_ids.map(String) : [];
      for (let i = 0; i < songIds.length; i += 1) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO concert_songs (concert_id, song_id, position) VALUES (?, ?, ?)"
        ).bind(concertId, songIds[i], i).run();
      }
      return json({ ok: true, concert_id: concertId }, 201);
    }

    if (path === "artist/control" && method === "POST") {
      const data = await body(request);
      const concert = await activeConcert(env.DB);
      if (!concert) return fail("Aucun concert actif.", 404);
      const allowed = ["suggestions_open", "voting_open"];
      const updates = allowed.filter(k => typeof data?.[k] === "boolean");
      if (!updates.length) return fail("Aucun réglage valide.");
      const sql = `UPDATE concerts SET ${updates.map(k => `${k} = ?`).join(", ")} WHERE id = ?`;
      await env.DB.prepare(sql).bind(...updates.map(k => data[k] ? 1 : 0), concert.id).run();
      return json({ ok: true });
    }

    if (path === "artist/dashboard" && method === "GET") {
      const concert = await activeConcert(env.DB);
      if (!concert) return json({ concert: null, songs: [], suggestions: [] });
      const [songs, suggestions] = await Promise.all([
        env.DB.prepare(`
          SELECT s.id, s.title, s.artist,
            (SELECT COUNT(*) FROM votes v WHERE v.concert_id = cs.concert_id AND v.song_id = s.id) AS votes
          FROM concert_songs cs JOIN songs s ON s.id = cs.song_id
          WHERE cs.concert_id = ? ORDER BY cs.position, s.sort_title
        `).bind(concert.id).all(),
        env.DB.prepare(`
          SELECT id, title, artist, note, status, created_at FROM suggestions
          WHERE concert_id = ? ORDER BY created_at DESC
        `).bind(concert.id).all()
      ]);
      return json({ concert, songs: songs.results, suggestions: suggestions.results });
    }

    if (path === "artist/suggestion" && method === "POST") {
      const data = await body(request);
      const status = data?.status;
      if (!["approved", "rejected"].includes(status)) return fail("Statut invalide.");
      await env.DB.prepare("UPDATE suggestions SET status = ? WHERE id = ?")
        .bind(status, String(data?.id || "")).run();
      return json({ ok: true });
    }

    return fail("Route inconnue.", 404);
  } catch (error) {
    return fail("Erreur serveur.", 500);
  }
}
