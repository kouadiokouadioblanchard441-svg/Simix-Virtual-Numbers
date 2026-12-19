# Simix — Déploiement Plesk

Guide pour déployer Simix sur un serveur Plesk avec Node.js.

## Prérequis

- Node.js **≥ 20** (paramétré dans Plesk → Node.js)
- PostgreSQL accessible (URL de connexion)
- Variables d'environnement configurées dans Plesk

## Étapes

### 1. Cloner le dépôt

```bash
git clone https://github.com/VOTRE_REPO/simix.git /var/www/simix
```

### 2. Configurer l'application Node.js dans Plesk

| Paramètre              | Valeur                  |
|------------------------|-------------------------|
| Document Root          | `/var/www/simix` (l'application sert `public/`) |
| Application Root       | `/var/www/simix`        |
| Application Startup File | `startup.js`          |
| Application Mode       | `production`            |
| Node.js version        | `22.18+` recommandé; `20.19+` compatible (pas 21.x) |

### 3. Variables d'environnement (Plesk → Node.js → Environment Variables)

```
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://user:password@host:5432/simix
SESSION_SECRET=<64 octets aléatoires>
ADMIN_ACCESS_TOKEN=<48 octets hex>
ADMIN_JWT_SECRET=<64 octets hex>
FIVESIM_API_KEY=<votre clé 5sim>
FEEXPAY_API_KEY=<clé API FeexPay>
FEEXPAY_SHOP_ID=<identifiant de boutique FeexPay>
FEEXPAY_WEBHOOK_SECRET=<secret webhook FeexPay>
CLAPAY_API_TOKEN=<jeton Clapay>
BANFFPAY_CLIENT_ID=<identifiant client BanffPay>
BANFFPAY_WALLET_ID=<identifiant portefeuille BanffPay>
BANFFPAY_BANFF_ID=<identifiant marchand BanffPay>
BANFFPAY_BANFF_SECRET=<secret marchand BanffPay>
APP_URL=https://votredomaine.com
```

Générer les secrets :
```bash
node -e "console.log(require('crypto').randomBytes(64).toString('base64'))"   # SESSION_SECRET
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"      # ADMIN_ACCESS_TOKEN
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"      # ADMIN_JWT_SECRET
```

### 4. Premier démarrage

Avant le redémarrage Plesk, le déploiement doit exécuter `npm run build`. Le hook `prebuild`
installe le workspace pnpm épinglé avec Corepack (ou `npm exec` si Corepack est absent), puis
génère le backend et `public/index.html`. `startup.js` vérifie les fichiers précompilés puis
charge `dist/index.cjs` sans tenter d'installation ni de compilation.

Au premier démarrage, le serveur :
- Exécute les migrations de la base de données automatiquement
- Synchronise les pays et services depuis l'API 5sim
- Crée les méthodes de paiement (Orange Money, MTN, Wave, etc.)
- Configure le provider 5sim depuis `FIVESIM_API_KEY`
- Configure les routes de dépôt depuis les identifiants des passerelles activées

Si les artefacts de build sont absents, la page de diagnostic demande de lancer `npm run build`;
le serveur ne relance pas automatiquement une compilation à chaque redémarrage Passenger.

### 5. Mise à jour (déploiement continu)

```bash
cd /var/www/simix && git pull
npm run build
# Puis redémarrer l'application depuis Plesk
```

Après chaque mise à jour du code, exécuter `npm run build` sur le serveur ou dans l'action de
déploiement avant le redémarrage. La sortie frontend est servie depuis le dossier racine `public/`.

## Panneau d'administration

URL : `https://votredomaine.com/admin?token=ADMIN_ACCESS_TOKEN`

Depuis l'admin :
- Configurer les passerelles de paiement depuis les variables d'environnement
- Gérer les utilisateurs, recharges, litiges
- Activer/désactiver les méthodes de paiement

## Dépannage

| Erreur                          | Solution                                         |
|---------------------------------|--------------------------------------------------|
| `relation "users" already exists` | Normal — les migrations ignorent les tables existantes |
| `ECONNREFUSED` au démarrage     | Vérifier `DATABASE_URL`                         |
| Page blanche                    | Vérifier que `public/index.html` existe         |
| API 401 sur `/api/...`          | Cookie de session expiré — se reconnecter      |
