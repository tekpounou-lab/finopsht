# FINOPS ERP — GATE 2B : BUILD AND LINT REPORT

**Date :** 2026-12-14  
**Environnement :** Windows, Node `v24.11.1`, npm `11.6.2`

---

## 1. LINT (`npm run lint` / `tsc --noEmit`) — **FAIL (1 ERREUR PRÉEXISTANTE)**

- **Commande :** `npm run lint`
- **Code de sortie :** `2`
- **Erreur exacte (préexistante dans `0cb4cb8`, non masquée) :**
  ```text
  src/tests/unit/security/VercelWifFirebaseAdmin.test.ts(204,7): error TS2353: Object literal may only specify known properties, and 'method_name' does not exist in type 'CallMetadataOptions'.
  ```
- **Fichiers Gate 2A (`UnifiedAuthPortal.tsx`, `emailVerificationGate.ts`, `TillStatementService.ts`, `EmailVerificationGateG102.test.ts`, `TillStatementVarianceVsTransferG104.test.ts`) :** **`0` erreur TypeScript**.

---

## 2. BUILD (`npm run build`) — **PASS**

- **Commande :** `npm run build` (`vite build && esbuild server.ts ... dist/server.cjs && esbuild server.ts ... api/_server.cjs`)
- **Code de sortie :** `0`
- **Artefacts produits :**
  - Vite frontend : `4556 modules transformed`, built in `16.18s`
  - `dist\server.cjs` (`1.4mb`) + `dist\server.cjs.map` (`2.7mb`) in `66ms`
  - `api\_server.cjs` (`1.4mb`) + `api\_server.cjs.map` (`2.7mb`) in `63ms`
- **Warnings :** annotations `@__PURE__` de `zod`, chunks > 1200 kB, import dynamique + statique sur `TillStatementService.ts` et `firebase.ts` (non bloquants).

---

## 3. CONTRÔLE `G1-01` (`dist/assets/aistudio/`) — **PARTIAL**

- `Paste_December_11__2026_-_10_18AM_7c775411` : **absent** de `public/` et de `dist/`.
- **Constat résiduel important :** `dist/assets/aistudio/` existe toujours car **deux fichiers paste plus anciens** étaient déjà suivis dans `public/assets/aistudio/` avant `0cb4cb8` :
  - `public/assets/aistudio/Paste_November_06__2026_-_12_08PM_c566c16d`
  - `public/assets/aistudio/Paste_October_25__2026_-_8_09PM_fa18de73`
- Conformément à l'interdiction Gate 2B (« Ne pas supprimer d'autres ressources publiques »), ces 2 fichiers n'ont pas été supprimés automatiquement ; leur retrait est recommandé sur autorisation explicite avant Gate 3.

---

## 4. CONTRÔLE `G1-05` (LOCKFILES — SANS MODIFICATION NI INSTALL)

- Gestionnaire de référence : **npm** (`vercel.json` : `"buildCommand": "npm run build"`).
- `package.json` et `bun.lock` déclarent tous deux `firebase: ^12.19.0`.
- `package-lock.json` reste généré sous Linux x64 (bindings optionnels Windows/macOS absents), bien que `npm run build` réussisse avec le `node_modules` Windows déjà présent. Aucun `npm install`/`ci` ni suppression de lockfile effectué.
