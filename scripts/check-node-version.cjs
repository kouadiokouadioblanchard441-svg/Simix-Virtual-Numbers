"use strict";

function getUnsupportedNodeMessage(version = process.versions.node) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    return `Impossible de déterminer la version Node.js (${version}). Utilisez Node.js 22.18+ (recommandé) ou 20.19+.`;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const supported =
    (major === 20 && minor >= 19) ||
    (major >= 22 && (major > 22 || minor >= 12));

  if (supported) return null;
  return `Node.js ${version} n'est pas pris en charge par Vite 7. Utilisez Node.js 22.18+ (recommandé) ou 20.19+; la branche 21.x n'est pas compatible.`;
}

module.exports = { getUnsupportedNodeMessage };
