/**
 * Simix — Plesk startup entry point
 *
 * Plesk Passenger calls this file when the application starts.
 * Build artifacts must be generated before startup; this file never installs
 * dependencies or compiles code.
 *
 * Plesk config:
 *   Application startup file: startup.js
 *   (or) npm start  →  package.json "start" script calls this file
 */
"use strict";

const path = require("path");
const fs = require("fs");
const http = require("http");
const { getUnsupportedNodeMessage } = require("./scripts/check-node-version.cjs");

const root = __dirname;
const PORT = Number(process.env.PORT || 3000);

/* The merchant's FeexPay card KYB approval was confirmed; allow the Plesk
 * runtime to seed card routes by default. Set FEEXPAY_CARD_ENABLED=false to
 * disable checkout without changing source. Replit preview has its own startup.
 */
if (process.env.FEEXPAY_CARD_ENABLED === undefined) {
  process.env.FEEXPAY_CARD_ENABLED = "true";
}

/* ── Variables d'environnement requises ────────────────────────── */
const REQUIRED_ENV = [
  { key: "SUPABASE_DATABASE_URL or DATABASE_URL", label: "URL PostgreSQL Supabase utilisée par l’application", example: "postgresql://<user>:<password>@<host>:5432/<database>" },
  { key: "SESSION_SECRET",   label: "Clé secrète pour les sessions",          example: "une-longue-chaine-aleatoire-de-32-caracteres" },
  { key: "ADMIN_JWT_SECRET", label: "Clé secrète JWT pour l'admin",           example: "une-autre-longue-chaine-aleatoire" },
  { key: "ENCRYPTION_KEY",    label: "Clé stable de chiffrement des identifiants fournisseurs", example: "une-clé aléatoire stable configurée dans Plesk" },
];

/* SUPABASE_DATABASE_URL est accepté comme alternative à DATABASE_URL */
function checkEnv() {
  const missing = [];
  for (const { key, label, example } of REQUIRED_ENV) {
    if (key === "SUPABASE_DATABASE_URL or DATABASE_URL") {
      if (!process.env.DATABASE_URL && !process.env.SUPABASE_DATABASE_URL) {
        missing.push({ key, label, example });
      }
    } else if (!process.env[key]) {
      missing.push({ key, label, example });
    }
  }
  return missing;
}

/* ── Page d'erreur de diagnostic ──────────────────────────────── */
function startDiagnosticServer(missing, buildError) {
  const rows = missing.map(({ key, label, example }) => `
    <tr>
      <td><code>${key}</code></td>
      <td>${label}</td>
      <td><small style="color:#aaa">${example}</small></td>
    </tr>`).join("");

  const buildSection = buildError ? `
    <div class="section error">
      <h2>⚠️ Serveur indisponible</h2>
      <pre>${buildError.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
    </div>` : "";

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SIMIX — Configuration requise</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #09090B; color: #fff; padding: 2rem; }
    h1 { color: #A855F7; margin-bottom: 0.5rem; }
    .subtitle { color: #aaa; margin-bottom: 2rem; }
    .section { background: #18181B; border: 1px solid #27272A; border-radius: 12px; padding: 1.5rem; margin-bottom: 1.5rem; }
    .section.error { border-color: #EF4444; }
    h2 { margin-bottom: 1rem; font-size: 1rem; color: #E4E4E7; }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; color: #71717A; font-size: 0.75rem; padding: 0.5rem; border-bottom: 1px solid #27272A; }
    td { padding: 0.75rem 0.5rem; border-bottom: 1px solid #27272A; font-size: 0.875rem; vertical-align: top; }
    code { background: #27272A; padding: 2px 6px; border-radius: 4px; color: #A855F7; font-size: 0.8rem; }
    pre { background: #000; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 0.75rem; color: #EF4444; }
    .steps { list-style: none; counter-reset: steps; }
    .steps li { counter-increment: steps; padding: 0.75rem 0.5rem 0.75rem 3rem; position: relative; border-bottom: 1px solid #27272A; }
    .steps li:last-child { border-bottom: none; }
    .steps li::before { content: counter(steps); position: absolute; left: 0; top: 0.75rem; background: #A855F7; color: #fff; width: 1.5rem; height: 1.5rem; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: 700; }
    .ok { color: #22C55E; }
    .badge { display: inline-block; background: #EF4444; color: white; padding: 2px 8px; border-radius: 4px; font-size: 0.7rem; font-weight: 700; }
  </style>
</head>
<body>
  <h1>SIMIX</h1>
  <p class="subtitle">Configuration du serveur requise avant de démarrer</p>

  ${buildSection}

  ${missing.length > 0 ? `
  <div class="section">
    <h2>🔴 Variables d'environnement manquantes <span class="badge">${missing.length} manquante(s)</span></h2>
    <table>
      <thead><tr><th>Variable</th><th>Description</th><th>Exemple de valeur</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>` : '<div class="section"><h2 class="ok">✅ Variables d\'environnement — OK</h2></div>'}

  <div class="section">
    <h2>📋 Comment configurer dans Plesk</h2>
    <ol class="steps">
      <li>Allez dans <strong>Plesk → Domaines → simix.site → Node.js</strong></li>
      <li>Cliquez sur <strong>"Variables d'environnement"</strong> (ou "Environment Variables")</li>
      <li>Ajoutez chaque variable listée ci-dessus avec sa valeur</li>
      <li>Cliquez sur <strong>"Redémarrer l'application"</strong></li>
    </ol>
  </div>

  <div class="section">
    <h2>📝 Toutes les variables à configurer</h2>
    <table>
      <thead><tr><th>Variable</th><th>Valeur</th></tr></thead>
      <tbody>
        <tr><td><code>SUPABASE_DATABASE_URL</code></td><td>URL Supabase utilisée par l’application et les migrations</td></tr>
        <tr><td><code>DATABASE_URL</code></td><td>Alternative si <code>SUPABASE_DATABASE_URL</code> n’est pas défini</td></tr>
        <tr><td><code>SESSION_SECRET</code></td><td>Chaine aléatoire longue (ex: générez avec <code>openssl rand -hex 32</code>)</td></tr>
        <tr><td><code>ADMIN_JWT_SECRET</code></td><td>Autre chaine aléatoire longue pour le panneau admin</td></tr>
        <tr><td><code>APP_URL</code></td><td><code>https://simix.site</code></td></tr>
        <tr><td><code>NODE_ENV</code></td><td><code>production</code></td></tr>
        <tr><td><code>GEMINI_API_KEY</code></td><td>Votre clé API Google Gemini (pour le support IA)</td></tr>
        <tr><td><code>TELEGRAM_BOT_TOKEN</code></td><td>Token secret créé avec BotFather (facultatif, active le bot avec le chat ID)</td></tr>
        <tr><td><code>TELEGRAM_CHAT_ID</code></td><td>ID du groupe Telegram destinataire, souvent négatif (facultatif)</td></tr>
        <tr><td><code>TELEGRAM_ALERTS_ENABLED</code></td><td><code>true</code> ou <code>false</code> (facultatif; activé par défaut si les deux identifiants sont présents)</td></tr>
      </tbody>
    </table>
  </div>

  <p style="color:#52525B; font-size:0.75rem; margin-top:1rem">
    Cette page s'affiche uniquement quand la configuration est incomplète. 
    Elle disparaît automatiquement après avoir configuré les variables et redémarré l'application.
  </p>
</body>
</html>`;

  const server = http.createServer((_req, res) => {
    /* This diagnostic server runs before the Express/Helmet bundle when
     * Plesk is misconfigured. It must not become a security-header gap. */
    res.writeHead(503, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    res.end(html);
  });

  server.listen(PORT, () => {
    console.error("\n╔══════════════════════════════════════════════════════╗");
    console.error("║   SIMIX — CONFIGURATION INCOMPLÈTE                  ║");
    console.error("╚══════════════════════════════════════════════════════╝\n");
    if (missing.length > 0) {
      console.error("Variables d'environnement manquantes :");
      missing.forEach(({ key, label }) => console.error(`  ✘ ${key}  —  ${label}`));
    }
    if (buildError) {
      console.error("\nErreur de compilation :");
      console.error(buildError);
    }
    console.error(`\n→ Page de diagnostic disponible sur le port ${PORT}`);
    console.error("→ Configurez les variables dans Plesk puis redémarrez l'application.\n");
  });
}

/* Build at deployment time, never from a Passenger request/restart path. */
const REQUIRED_BUILD_FILES = [
  "dist/index.cjs",
  "dist/migrations/meta/_journal.json",
  "public/index.html",
  "public/spa-shell.html",
  "public/sitemap.xml",
  "public/seo-pages/numero-virtuel-whatsapp.html",
  "public/seo-pages/numero-virtuel-telegram.html",
  "public/seo-pages/numero-virtuel-cote-divoire.html",
  "public/seo-pages/numero-virtuel-senegal.html",
  "public/seo-pages/faq.html",
  "public/icons/icon-192x192.png",
  "public/icons/icon-512x512.png",
  "public/sw.js",
  "public/manifest.webmanifest",
];

function getMissingBuildFiles() {
  return REQUIRED_BUILD_FILES.filter((file) => !fs.existsSync(path.join(root, file)));
}

/* ── VÉRIFICATION ENVIRONNEMENT ────────────────────────────────── */
const unsupportedNodeMessage = getUnsupportedNodeMessage();
if (unsupportedNodeMessage) {
  console.error(`[startup] ${unsupportedNodeMessage}`);
  startDiagnosticServer([], unsupportedNodeMessage);
  return;
}

const missingVars = checkEnv();
if (missingVars.length > 0) {
  startDiagnosticServer(missingVars, null);
  return; // Arrêt — ne pas tenter de builder/démarrer sans les variables
}

/* ── VALIDATION DU BUILD PRÉGÉNÉRÉ ─────────────────────────────── */
const missingBuildFiles = getMissingBuildFiles();
if (missingBuildFiles.length > 0) {
  const buildError = [
    `Fichiers de build absents: ${missingBuildFiles.join(", ")}`,
    "Exécutez « npm run build » pendant le déploiement, puis redémarrez l'application.",
    "Le démarrage Passenger ne compile et n'installe jamais de dépendances.",
  ].join("\n");
  console.error(`[startup] ${buildError}`);
  startDiagnosticServer([], buildError);
  return;
}

/* ── DÉMARRAGE ─────────────────────────────────────────────────── */
try {
  require("./dist/index.cjs");
} catch (err) {
  console.error("[startup] Erreur fatale au démarrage :", err.message);
  startDiagnosticServer([], err.message);
}
