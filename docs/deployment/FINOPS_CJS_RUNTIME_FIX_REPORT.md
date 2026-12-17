# FINOPS — RAPPORT DE CORRECTION RUNTIME DU BUNDLE CJS (`dist/server.cjs`)

**Défaut initial :** `TypeError: Cannot read properties of undefined (reading 'env')` au démarrage de `node dist/server.cjs` (causé par `--define:import.meta=undefined` dans `package.json` face à des accès non gardés à `import.meta.env`).  
**Verdict :** **`PASS`** — Le bundle CommonJS `dist/server.cjs` démarre réellement en local, charge `process.env` et répond en HTTP (`200` sur `/api/health`, `401` / `503` sur `/api/governance/export`), sans régression sur `vite build` ni `npx tsx server.ts`.

---

## 1. Cause racine et fichiers modifiés

Dans le script `build` de `package.json` (`esbuild server.ts --bundle --platform=node --format=cjs --define:import.meta=undefined`), tout accès non gardé à `import.meta.env` était compilé en `undefined.env`.

| Fichier | Modification |
|---|---|
| `src/lib/firebase.ts` (`L49-52`) | Garde `if (typeof import.meta !== "undefined" && import.meta.env)` dans `readClientEnvValue`, tout en conservant la priorité à `process.env` côté serveur et `import.meta.env` côté Vite client. |
| `src/services/observability/Logger.ts` (`L31-45`) | Garde `typeof import.meta !== "undefined"` avant lecture de `import.meta.env?.VITE_LOG_LEVEL` et `import.meta.env?.PROD`, en préservant `process.env.LOG_LEVEL` / `process.env.NODE_ENV` côté serveur. |

Aucune modification globale fictive de `import.meta` n'a été ajoutée dans `package.json`.

---

## 2. Preuves de validation exécutées

| Vérification | Commande / Requête | Résultat exact observé | Statut |
|---|---|---|---|
| Compilation TypeScript | `npm run lint` (`tsc --noEmit`) | Code de sortie **0** | `PASS` |
| Build client + serveur | `npm run build` (`vite build` + `esbuild` -> `dist/server.cjs` + `api/_server.cjs`) | Code de sortie **0** | `PASS` |
| Démarrage réel `node dist/server.cjs` + `GET /api/health` | `http://127.0.0.1:3000/api/health` | `200` (`{"status":"ok","timestamp":"...","offlineReady":true,"service":"FinOps Enterprise ERP Engine"}`) | `PASS` |
| Endpoint protégé sur `dist/server.cjs` | `POST /api/governance/export` (sans token) | `401` | `PASS` |
| Endpoint protégé sur `dist/server.cjs` | `POST /api/governance/export` (`Bearer invalid-token`, sans clé privée Admin SDK locale) | `503` (*fail-closed*) | `PASS` |
| Non-régression `npx tsx server.ts` | `GET http://127.0.0.1:3000/api/health` | `200` (code de sortie 0) | `PASS` |
