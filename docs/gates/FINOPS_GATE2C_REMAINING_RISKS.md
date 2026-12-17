# FINOPS ERP — GATE 2C : REMAINING RISKS

**Date :** 2026-12-14  
**SHA :** `0cb4cb84b97e24ee565101918abfa4f18e93eb4a`

## RISQUES RÉSIDUELS NON BLOQUANTS POUR GATE 3 REVIEW

1. **Déploiement Production différé (`G1-03`) :** `firestore.indexes.json` (2 index `payroll_cycles`) et `firestore.rules` (`cash_movements`, `cash_closures`, `till_assignment_locks`) sont validés sur Emulator (`demo-finopsht-emulator`) mais non encore déployés vers `--project finopsht` (autorisation dédiée requise en Gate 3).
2. **Apple Sign-In OAuth natif (`G1-02`) :** non activé (prérequis Apple Developer externes) ; le flux Email/Password `@icloud.com` avec vérification email obligatoire est en place et validé.
3. **Coexistence `bun.lock` (`G1-05`) :** risque mineur de dérive entre `bun.lock` et `package-lock.json` (Vercel utilise `npm` ; bindings Win32/macOS/Linux vérifiés présents dans `package-lock.json`).
4. **Validation live Production & Browser E2E (`G1-06`) :** WIF live Production sur les nouveaux commits, COA Production `1910`/`2910` et parcours navigateur E2E restent `NOT_VERIFIED` jusqu'au déploiement contrôlé.
