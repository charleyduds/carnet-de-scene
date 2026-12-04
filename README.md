# Carnet de scène : socle Cloudflare

Ce dossier est une première brique technique séparée de ton application actuelle.
Il ne remplace pas ton fichier HTML et ne modifie pas les données de ton navigateur.

## Ce qui est inclus

- Schéma D1 pour chansons, concerts, chansons d'un concert, suggestions et votes.
- API Cloudflare Pages Functions :
  - `GET /api/public/concert`
  - `POST /api/public/suggest`
  - `POST /api/public/vote`
  - `POST /api/artist/songs` (import/actualisation du répertoire)
  - `POST /api/artist/concert` (création et activation d'un concert)
  - `POST /api/artist/control` (ouvrir/fermer votes et suggestions)
  - `GET /api/artist/dashboard`
  - `POST /api/artist/suggestion` (approuver/refuser)
- Authentification simple par jeton secret pour les routes artiste.

## Installation Cloudflare

1. Créer une base D1, puis exécuter `schema.sql`.
2. Déployer ce dossier comme projet Cloudflare Pages.
3. Dans les paramètres Pages, ajouter une liaison D1 nommée `DB`.
4. Ajouter une variable secrète `ADMIN_TOKEN` avec un long jeton aléatoire.
5. Les routes de Functions seront alors disponibles sous `/api/...`.

## Important sur les votes

Le navigateur public doit générer un identifiant aléatoire persistant (`voter_key`) et l'envoyer avec chaque vote. La contrainte unique empêche ce même identifiant de voter plusieurs fois pour la même chanson pendant le même concert.

Cela limite les votes répétés, mais ne garantit pas « une personne = une voix » : un visiteur peut effacer ses données ou utiliser un autre appareil. Une protection plus forte nécessiterait une authentification ou un mécanisme externe.

## Import des chansons

`POST /api/artist/songs` attend un objet JSON de cette forme :

```json
{
  "songs": [
    {
      "id": "identifiant-existant",
      "title": "Titre",
      "artist": "Artiste",
      "cat": "Concert",
      "text": "Accords et paroles inchangés"
    }
  ]
}
```

Les champs `text` sont conservés tels quels. L'API ne modifie pas les paroles ni les accords.

## État de cette livraison

C'est le socle serveur, pas encore l'interface publique QR ni le tableau de bord visuel. La prochaine étape sera de raccorder l'interface actuelle à ces routes, puis de construire les écrans public et artiste. L'application existante reste intacte.
Dernière vérification de configuration Cloudflare : 1 décembre 2026.
