# FINOPS ERP — GATE 2C : LOCKFILE COMPATIBILITY REPORT (G1-05)

**Date :** 2026-12-14  
**Mode :** Analyse strictement en lecture seule (aucun `npm install`/`ci`, aucune régénération ni suppression de lockfile).

## 1. Gestionnaire de référence
- **`npm`** est confirmé comme gestionnaire de référence (`vercel.json` : `"buildCommand": "npm run build"`).

## 2. Vérification des bindings natifs optionnels dans `package-lock.json`
Inspection directe de `package-lock.json` :
- `@rolldown/binding-win32-x64-msvc` : **Présent (`True`)**
- `@rolldown/binding-linux-x64-gnu` : **Présent (`True`)**
- `@rolldown/binding-darwin-arm64` : **Présent (`True`)**
- `@rollup/rollup-win32-x64-msvc` : **Présent (`True`)**
- `@rollup/rollup-linux-x64-gnu` : **Présent (`True`)**
- `@esbuild/win32-x64` : **Présent (`True`)**
- `@esbuild/linux-x64` : **Présent (`True`)**

## 3. Évaluation du risque
- **Risque Vercel Production (Linux) :** **FAIBLE / NUL** — `package-lock.json` contient les bindings Linux x64 et `vercel.json` utilise `npm`.
- **Risque postes Windows / macOS :** **FAIBLE** — les entrées optionnelles principales Windows, macOS et Linux sont présentes (le diff observé au Gate 1 provenait uniquement de sous-nœuds imbriqués).
- **Coexistence `bun.lock` / `package-lock.json` :** les deux sont alignés sur `firebase: ^12.19.0` (`package.json` identique). Risque opérationnel faible car Vercel exécute `npm`, mais la coexistence reste un risque mineur de dérive documentaire.
- **Recommandation :** aucune modification urgente de lockfile requise avant Gate 3 ; optionnellement retirer `bun.lock` dans un lot ultérieur si Bun n'est plus utilisé.
