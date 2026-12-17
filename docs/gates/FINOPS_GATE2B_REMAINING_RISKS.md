# FINOPS ERP — GATE 2B : REMAINING RISKS

**Date :** 2026-12-14  
**SHA :** `0cb4cb84b97e24ee565101918abfa4f18e93eb4a`

---

## BLOQUEURS À LEVER AVANT GATE 3 (COMMIT / PUSH / DÉPLOIEMENT)

1. **Erreur TypeScript préexistante (`npm run lint` → exit `2`) :**
   - Fichier : `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts` (ligne `204`, colonne `7`)
   - Erreur : `TS2353: Object literal may only specify known properties, and 'method_name' does not exist in type 'CallMetadataOptions'.`
   - Action recommandée (sur autorisation) : corriger le typage du test dans `VercelWifFirebaseAdmin.test.ts` puis re-valider `npm run lint` à exit `0`.

2. **Deux anciens fichiers paste AI Studio encore suivis dans `public/assets/aistudio/` (`G1-01`) :**
   - `public/assets/aistudio/Paste_November_06__2026_-_12_08PM_c566c16d`
   - `public/assets/aistudio/Paste_October_25__2026_-_8_09PM_fa18de73`
   - Impact : toujours copiés dans `dist/assets/aistudio/` par `vite build`.
   - Action recommandée (sur autorisation) : supprimer ces 2 fichiers résiduels et reconstruire pour confirmer l'absence totale de `dist/assets/aistudio/`.

3. **Lockfile `package-lock.json` Linux-only (`G1-05`) :**
   - `package-lock.json` manque les bindings optionnels Windows/macOS (`@rolldown/binding-win32-x64-msvc`).
   - Action recommandée (sur autorisation) : `npm install --package-lock-only` sur Windows ou alignement CI multi-OS.

4. **Déploiement Production différé (`G1-03` & WIF live) :**
   - `firestore.indexes.json` et `firestore.rules` validés sur Emulator (`demo-finopsht-emulator`), mais non encore déployés vers `--project finopsht`.
   - Parcours authentifié live Production et Browser E2E restent `NOT_VERIFIED`.
