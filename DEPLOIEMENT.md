# Déploiement Plesk — Simix

## Workflow quotidien (après configuration initiale)

```
Replit → ./deploy.sh "message"  →  GitHub  →  Plesk : Pull + npm run build + restart  →  ✅ Live
```

Le build complet est exécuté pendant le déploiement avec `npm run build`. Le hook `prebuild`
installe le workspace pnpm épinglé avec Corepack (ou `npm exec` si Corepack manque), puis génère
`dist/` et `public/`. `startup.js` ne compile et n'installe rien : il vérifie les fichiers produits
et démarre le serveur.

---

## Configuration initiale dans Plesk (une seule fois)

### 1. Node.js App Settings

| Paramètre | Valeur |
|---|---|
| **Application root** | `/` (racine du repo) |
| **Application startup file** | `startup.js` |
| **Node.js version** | `22.18+` recommandé; `20.19+` en secours — pas la branche 21.x |
| **Application mode** | `production` |

> **Node 21.x est incompatible avec Vite 7.** Choisir Node 22.18+ dans Plesk
> (Node 20.19+ est également pris en charge).
> Le build doit s'exécuter après chaque mise à jour du code et avant le redémarrage :
> `npm run build`. Le point d'entrée Passenger ne lance aucune installation ni compilation.
> La sortie frontend est `public/index.html` à la racine du dépôt.

---

### 2. Variables d'environnement Plesk

Définir dans **Plesk → Node.js → Environment Variables**.

#### Obligatoires

```
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://user:password@host:5432/simix
SESSION_SECRET=<64 octets aléatoires en base64>
ADMIN_ACCESS_TOKEN=<48 octets hex — clé d'accès à l'URL admin>
ADMIN_JWT_SECRET=<64 octets hex — signature des sessions admin>
ENCRYPTION_KEY=<clé stable identique à celle de Replit pour chiffrer les identifiants fournisseurs>
```

#### Fournisseur de numéros

```
FIVESIM_API_KEY=<votre clé API 5sim.net>
```

#### Paiements mobile money

```
FEEXPAY_API_KEY=<clé API FeexPay>
FEEXPAY_SHOP_ID=<identifiant de boutique FeexPay>
FEEXPAY_WEBHOOK_SECRET=<secret webhook FeexPay>
FEEXPAY_CARD_ENABLED=true
FEEXPAY_PI_SPI_ENABLED=false
CLAPAY_API_TOKEN=<jeton Clapay>
BANFFPAY_CLIENT_ID=<identifiant client BanffPay>
BANFFPAY_WALLET_ID=<identifiant portefeuille BanffPay>
BANFFPAY_BANFF_ID=<identifiant marchand BanffPay>
BANFFPAY_BANFF_SECRET=<secret marchand BanffPay>
```

> Configurez les identifiants côté serveur dans les variables d'environnement Plesk. Les tests depuis Replit doivent utiliser des requêtes simulées.
> L’approbation KYB de la boutique pour la carte a été confirmée. PI SPI reste désactivé jusqu’à son activation explicite par FeexPay.

#### Emails transactionnels

```
RESEND_API_KEY=<votre clé Resend>
EMAIL_FROM=noreply@votredomaine.com
```

#### Agent Amoin

Amoin est désactivé par défaut. Après déploiement de la migration, configurez son
token Groq et son modèle indépendamment de SIMIA dans
**Administration → Campagnes Email → Agent Amoin**, activez un fournisseur e-mail,
puis réglez l’agent et sa limite quotidienne dans ce même panneau.
`ENCRYPTION_KEY` doit être identique dans les environnements qui partagent la base.
Le worker Amoin tourne uniquement sur le processus Node.js Plesk élu comme leader et
appelle Groq directement en Node.js. Aucun interpréteur Python ni commande manuelle
n’est nécessaire sur Plesk. L’aperçu Replit ne démarre jamais ce worker et n’envoie
aucun e-mail automatique.

Les campagnes mensuelles reprennent leur file chaque jour selon la limite définie.
Le worker peut envoyer à toute heure (24 h/24) et synchronise périodiquement les
nouveaux comptes du mois dans la campagne. Le plafond quotidien configuré reste
strict; le panneau admin affiche si la capacité estimée est insuffisante.
Les liens de désabonnement sont signés avec `SESSION_SECRET`; les adresses désabonnées
sont exclues des prochains lots.

> La base Supabase est la source de vérité pour les identifiants, l'activation et
> la priorité des fournisseurs email. `RESEND_API_KEY`/`BREVO_API_KEY` dans Plesk
> servent uniquement d'amorçage si la ligne correspondante n'a pas encore de clé
> en base. Tous les environnements qui partagent la base doivent utiliser la même
> `ENCRYPTION_KEY`.

#### Application

```
APP_URL=https://votredomaine.com
LOG_LEVEL=info
```

#### Optionnels (Google OAuth)

```
GOOGLE_CLIENT_ID=<votre client ID Google>
GOOGLE_CLIENT_SECRET=<votre client secret Google>
GOOGLE_REDIRECT_URI=https://votredomaine.com/api/auth/google/callback
```

---

#### Générer les secrets sécurisés

```bash
# SESSION_SECRET (64 octets base64)
node -e "console.log(require('crypto').randomBytes(64).toString('base64'))"

# ADMIN_ACCESS_TOKEN (48 octets hex)
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# ADMIN_JWT_SECRET (64 octets hex)
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

> **Note :** Les clés des passerelles de paiement supplémentaires (Clapay, etc.) et les clés IA (OpenAI, Gemini) se configurent depuis le panneau d’administration. Le token et le modèle Groq d’Amoin se règlent séparément dans **Campagnes Email → Agent Amoin**; ils ne partagent pas la configuration IA de SIMIA.

---

### 3. Git déploiement dans Plesk

Dans **Plesk → Domaine → Git** :
1. Coller l'URL du dépôt GitHub
2. Sélectionner la branche `main`
3. Après le pull, exécuter `npm run build`, puis redémarrer l'application Node.js.
   Le build installe pnpm via Corepack (ou `npm exec`) et régénère `dist/` + `public/`.

### 4. Reverse Proxy

Configurer un proxy dans Plesk depuis votre domaine → `localhost:3000`.

### 5. En-têtes de sécurité nginx (obligatoire pour le score A)

> **Pourquoi ?** Plesk/nginx sert le fichier `index.html` statique directement, sans passer par l'app Node.js. Les en-têtes helmet configurés dans Express ne s'appliquent donc pas à cette réponse. Il faut les ajouter au niveau nginx.

Dans **Plesk → Domains → simix.site → Apache & nginx Settings → Additional nginx directives**, coller :

```nginx
# HSTS — force HTTPS 1 an
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;

# Anti-clickjacking
add_header X-Frame-Options "SAMEORIGIN" always;

# Anti-MIME-sniffing
add_header X-Content-Type-Options "nosniff" always;

# Politique de référent
add_header Referrer-Policy "strict-origin-when-cross-origin" always;

# Content Security Policy
add_header Content-Security-Policy "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; script-src-elem 'self' https://challenges.cloudflare.com; script-src-attr 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; connect-src 'self' wss: ws: https:; font-src 'self' data: https://fonts.gstatic.com; media-src 'self' blob:; worker-src 'self' blob:; manifest-src 'self'; child-src 'self' blob: https://challenges.cloudflare.com; frame-src 'self' https://challenges.cloudflare.com; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'" always;

# Permissions Policy
add_header Permissions-Policy "accelerometer=(), ambient-light-sensor=(), autoplay=(), battery=(), camera=(), display-capture=(), document-domain=(), encrypted-media=(), fullscreen=(), geolocation=(), gyroscope=(), interest-cohort=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), publickey-credentials-get=(), screen-wake-lock=(), sync-xhr=(), usb=(), web-share=(), xr-spatial-tracking=()" always;

# Masquer la version nginx
server_tokens off;
```

> Le même bloc se trouve dans `nginx-security-headers.conf` à la racine du dépôt.
> Après avoir collé ces directives, cliquer sur **OK** puis redémarrer nginx dans Plesk.

---

## Workflow de mise à jour (depuis Replit)

### Option A — Script automatique (recommandé)

```bash
./deploy.sh "description de vos changements"
```

Ce script fait en une seule commande :
1. Build complet (API + frontend) → `dist/`
2. `git add dist/` + `git add -A`
3. `git commit`
4. `git push`

Ensuite dans Plesk : **Git → Deploy Now** → le serveur redémarre automatiquement. ✅

### Option B — Manuel

```bash
# 1. Build
pnpm run build

# 2. Commiter le dist/ buildé
git add dist/
git add -A
git commit -m "deploy: mise à jour"
git push
```

Puis dans Plesk : **Deploy Now**.

---

## Structure du dossier `dist/` (commité dans git)

```
dist/
├── index.cjs                          ← Serveur Express + toute l'API (bundle auto-contenu)
├── pino-worker.cjs                    ← Worker de logs asynchrones
├── pino-pretty.cjs                    ← Formateur de logs lisibles
├── pino-file.cjs                      ← Logs vers fichier
├── thread-stream-worker.cjs           ← Worker de threads pour Pino
├── migrations/                        ← Migrations SQL (appliquées au démarrage)
│   ├── 0000_panoramic_ares.sql        ← Schéma initial (toutes les tables de base)
│   ├── 0001_payment_routing.sql       ← Routage des paiements
│   ├── 0002_services_logo_url.sql     ← Logo URL des services
│   ├── 0003_missing_tables.sql        ← Tables manquantes (notifications, etc.)
│   ├── 0004_missing_tables_2.sql      ← Tables manquantes (bannières, campagnes)
│   ├── 0005_users_missing_columns.sql ← Colonnes manquantes sur users
│   ├── 0006_service_country_availability.sql ← Disponibilité service/pays
│   ├── 0007_country_enabled_flags.sql ← Flags d'activation des pays
│   ├── 0008_referral_columns.sql      ← Système de parrainage
│   ├── 0009_transactions_gateway_meta.sql ← Métadonnées des transactions
│   └── meta/                          ← Métadonnées Drizzle (ne pas modifier)
```

Le frontend React est généré séparément dans `public/` à la racine du projet.

---

## Ce qui se passe au démarrage du serveur

Après `npm run build`, `node startup.js` vérifie les fichiers précompilés, puis
`dist/index.cjs` démarre automatiquement les services dans cet ordre :

1. Connexion à la base de données via `DATABASE_URL`
2. Migrations SQL appliquées (nouvelles tables uniquement, idempotent)
3. Serveur HTTP lancé sur `PORT` (défaut : `3000`)
4. Seeding des méthodes de paiement (Orange Money, MTN, Wave…)
5. Seeding du routage de paiement
6. Synchronisation des pays 5sim (si clé configurée)
7. Démarrage du poller SMS 5sim (intervalle : 15s)
8. Démarrage de la réconciliation Clapay (intervalle : 5min)
9. Frontend React servi depuis `public/`

Si `dist/index.cjs` ou `public/index.html` manque, le démarrage affiche un diagnostic
et ne relance pas le build. Exécuter `npm run build`, puis redémarrer.

---

## Accès au panel d'administration

```
https://votredomaine.com/admin
```

L'accès admin requiert **deux étapes** de sécurité :
1. Saisie du `ADMIN_ACCESS_TOKEN` (clé URL secrète)
2. Connexion avec identifiants admin (email + mot de passe)
3. Une session JWT valide 24h est alors créée

> Le compte admin par défaut est créé via : `pnpm --filter @workspace/scripts run seed`

---

## Commandes utiles

| Commande | Usage |
|---|---|
| `./deploy.sh "msg"` | Build + commit + push en une commande |
| `npm run build` | Build Plesk : installe le workspace pnpm et génère API + frontend |
| `pnpm run build` | Build complet (API + frontend) |
| `pnpm --filter @workspace/db run push` | Appliquer les changements de schéma DB |
| `pnpm --filter @workspace/scripts run seed` | Remettre les données de démonstration |
| `pnpm --filter @workspace/api-spec run codegen` | Regénérer les hooks API après modification de openapi.yaml |
| `node dist/index.cjs` | Démarrer le serveur (production) |
| `npm start` | Lance `startup.js`, qui vérifie les artefacts et charge `dist/index.cjs` |

---

## Dépannage

| Symptôme | Cause probable | Solution |
|---|---|---|
| `pnpm: command not found` pendant le build | Plesk n'expose pas pnpm globalement | Utiliser `npm run build` : le hook `prebuild` utilise Corepack ou `npm exec` avec la version épinglée |
| HTTP 503 avec fichiers de build absents | Le build de déploiement n'a pas été exécuté | Exécuter `npm run build`, vérifier `public/index.html`, puis redémarrer l'application |
| Page blanche | `NODE_ENV` non défini ou frontend non buildé | Vérifier `NODE_ENV=production` + que `public/index.html` existe |
| Erreur base de données | `DATABASE_URL` incorrect | Vérifier la chaîne de connexion PostgreSQL |
| Port déjà utilisé | Un autre processus utilise le port | Changer `PORT=3001` et mettre à jour le reverse proxy |
| `Admin JWT signing failed` | `ADMIN_JWT_SECRET` non défini | Ajouter `ADMIN_JWT_SECRET` dans les variables Plesk |
| Impossible d'accéder à /admin | `ADMIN_ACCESS_TOKEN` non défini | Ajouter `ADMIN_ACCESS_TOKEN` dans les variables Plesk |
| Pas de numéros disponibles | Clé 5sim non configurée ou solde insuffisant | Vérifier `FIVESIM_API_KEY` + solde sur 5sim.net |
| Paiements ne fonctionnent pas | Passerelle non configurée ou route inactive | Vérifier les identifiants serveur et l'état du routage |
| Emails OTP non reçus | Clé Resend manquante | Vérifier `RESEND_API_KEY` et `EMAIL_FROM` |
| Logs du serveur | Accès aux logs | Plesk → Node.js → Logs |
