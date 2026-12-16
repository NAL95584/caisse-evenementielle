# Caisse événementielle multi-vendeurs

Application web de caisse pour événements : plusieurs vendeurs prennent des
commandes sur leur téléphone, le modérateur voit toutes les ventes, le stock
et les statistiques. Interface en français, thème sombre et doré, adaptée
mobile / tablette / ordinateur.

**Stack** : React + TypeScript + Vite, hébergement GitHub Pages,
base de données et authentification Supabase (PostgreSQL + temps réel).

## Ce que fait l'application

- **Caisse** : grandes cartes produits avec photos, recherche, filtres par
  catégorie, panier toujours visible, numéro de table, commande en attente
  ou encaissement direct avec moyen de paiement déclaré.
- **Commandes en attente** : consultation, modification (table, quantités),
  annulation avec confirmation, finalisation sans double encaissement.
- **Rôles** : modérateur (tout) et vendeurs (leurs commandes uniquement,
  statistiques selon permission). Chaque commande est liée à son vendeur.
- **Stock** : décrément à la finalisation, alertes stock faible / rupture,
  réapprovisionnements et corrections motivées, historique des mouvements.
- **Remboursements et corrections** : partiels ou totaux, plafonnés,
  avec motif, réintégration stock optionnelle, trace avant/après et
  journal d'audit. Une vente finalisée n'est jamais supprimée.
- **Événement** : suspension, « Fin de l'événement » avec récapitulatif,
  et « Continuer l'événement » pour rouvrir sans perdre aucune donnée.
  Nouvel événement sans effacer les archives.
- **Statistiques** : CA brut, remboursements, CA net, panier moyen,
  meilleures ventes, par catégorie, par vendeur, par moyen de paiement.
  Exports CSV (ventes, remboursements, mouvements de stock).
- **Clôture de caisse** : théorique espèces, comptage réel, écart,
  rapport enregistrable et exportable.
- **Sauvegarde** : export / import JSON depuis les Réglages.

Les montants sont calculés en centimes pour éviter les erreurs d'arrondi.

## Deux modes de fonctionnement

**Mode partagé Supabase (actif par défaut)** : le projet Supabase
« caisse-evenementielle » (région Paris) est déjà créé et branché dans
`src/lib/config.ts`. Les vendeurs ouvrent simplement le lien, touchent leur
nom, et chaque vente est sauvegardée en ligne immédiatement, visible en
temps réel par le modérateur. Le modérateur entre avec un code simple
(1234 par défaut, modifiable dans Gérer → Réglages).
Si la configuration Supabase est retirée, l'application repasse en mode
démo local (données sur l'appareil uniquement).

> Honnêteté technique : en mode partagé, l'application synchronise un état
> JSON versionné (`caisse_state`) avec contrôle anti-écrasement et temps
> réel. Le fichier `supabase/schema.sql` crée aussi le modèle relationnel
> complet (tables, règles RLS, fonctions atomiques `finalize_order`,
> `refund_order`, `set_event_status`) qui verrouille le stock côté serveur ;
> brancher l'interface directement sur ces tables est l'étape de durcissement
> suivante si l'événement grossit. Les règles métier (anti-double
> finalisation, plafond de remboursement, stock jamais négatif) sont déjà
> appliquées et testées dans l'application.

## Lancer en local (développement)

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # version de production dans dist/
npm test         # tests de la logique métier
```

## Mettre en ligne sur GitHub Pages

Le dépôt contient déjà le workflow `.github/workflows/deploy.yml`.
Une seule fois : dans le dépôt GitHub, **Settings → Pages → Build and
deployment → Source : GitHub Actions**. Ensuite, chaque `push` sur `main`
publie automatiquement l'application à l'adresse
`https://<ton-pseudo>.github.io/<nom-du-depot>/`.

Partage simplement ce lien à tes vendeurs : ils l'ouvrent dans le navigateur
de leur téléphone (ils peuvent l'ajouter à l'écran d'accueil).

## Configurer Supabase (mode partagé, ~10 minutes)

1. Crée un compte gratuit sur [supabase.com](https://supabase.com) puis un
   nouveau projet (choisis une région européenne, ex. Paris / Francfort).
2. Dans le projet : **SQL Editor → New query**, colle tout le contenu de
   `supabase/schema.sql`, clique **Run**.
3. **Authentication → Users → Add user** : crée un compte pour le
   modérateur et un par vendeur (email + mot de passe que tu leur donnes).
4. Dans l'application, onglet **Réglages** (compte modérateur) : crée les
   profils vendeurs avec **exactement les mêmes emails** qu'à l'étape 3.
5. Toujours dans Réglages, colle l'**URL du projet** et la **clé publique
   « anon »** (Supabase : Project Settings → API). La clé anon est publique
   et prévue pour le navigateur ; ne colle **jamais** la clé secrète
   `service_role`.
6. Sur chaque téléphone : ouvre le lien de l'application, « Configurer
   Supabase sur cet appareil » (même URL + clé anon), puis connecte-toi
   avec l'email et le mot de passe du vendeur. Le badge en haut doit
   afficher « Synchronisé ».

## Sauvegardes et restauration

- Dans l'application : **Réglages → Télécharger une sauvegarde (JSON)**
  avant et après chaque événement. Restauration par le bouton voisin.
- Côté Supabase : sauvegardes automatiques de la base
  (Database → Backups selon ton plan).

## Structure du projet

```
src/
  App.tsx            Interface complète (caisse, rôles, stats, clôture…)
  styles.css         Thème sombre / doré, responsive
  lib/
    types.ts         Modèle de données
    logic.ts         Règles métier pures et testées (stock, remboursements…)
    seed.ts          Produits et comptes de démonstration
    supabase.ts      Connexion Supabase (clé anon uniquement)
supabase/schema.sql  Tables, sécurité RLS, fonctions atomiques
tests/               Tests automatiques de la logique métier
```
