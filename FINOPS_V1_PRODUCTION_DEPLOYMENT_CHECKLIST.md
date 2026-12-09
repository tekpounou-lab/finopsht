# FINOPS V1 — PRODUCTION DEPLOYMENT CHECKLIST

**Statut actuel :** `PARTIAL / CONDITIONAL` (en attente d'autorisation commit/push puis exécution manuelle contrôlée)  
**Cible :** FINOPS ERP V1 (Core ERP + Clôture périodique GL + KYC documentaire privé + Exports gouvernance serveur)

---

## PHASE 1 — PRÉ-DÉPLOIEMENT (AVANT TOUT PUSH / DEPLOY)

- [ ] **Autorisation explicite obtenue** pour `git commit` et `git push` sur `main`.
- [ ] **Vérification du commit :** seuls les fichiers listés dans [`FINOPS_V1_COMMIT_MANIFEST.md`](./FINOPS_V1_COMMIT_MANIFEST.md) sont stagés ; aucune inclusion de `.env*`, `*.log`, `dist/`, `api/_server.cjs`, credentials ou données de test.
- [ ] **Re-vérification locale finale (si du code a changé après le gate) :**
  - `npm run lint` (`tsc --noEmit`) → code de sortie `0`
  - `npm run build` → code de sortie `0`
  - Suite Vitest ciblée → `0` échec.

---

## PHASE 2 — VARIABLES D'ENVIRONNEMENT & SÉCURITÉ SERVEUR (VERCEL / PRODUCTION)

- [ ] Confirmer que `FINOPS_EMULATOR_ONLY` est **absent** (ou non défini à `"true"`) en Production.
- [ ] Confirmer que `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST` et `FIREBASE_STORAGE_EMULATOR_HOST` sont **absents** en Production.
- [ ] Vérifier la configuration Firebase Admin SDK / Workload Identity Federation (WIF) sur le projet Production.
- [ ] Vérifier que le bucket Firebase Storage Production (`FIREBASE_STORAGE_BUCKET` / `VITE_FIREBASE_STORAGE_BUCKET`) est correctement configuré pour `getAdminStorageBucket()` et que le compte de service serveur dispose des permissions d'écriture/lecture Storage nécessaires.

---

## PHASE 3 — DÉPLOIEMENT DES RÈGLES FIREBASE

Déployer uniquement les règles de sécurité après revue du diff Production :

1. **Firestore Rules :**
   - Vérifier que `accounting_periods` bloque toute écriture client (`allow write: if false;`).
   - Vérifier que `kyc_submissions` autorise uniquement `get` pour `isBusinessOwner()` / `isSuperAdmin()` et bloque `list` et `write`.
   - Exécuter : `firebase deploy --only firestore:rules`
2. **Storage Rules :**
   - Vérifier que `storage.rules` bloque tout accès direct client (`allow read, write: if false;`) sur `kyc/{businessId}/{allPaths=**}` et `{allPaths=**}`.
   - Exécuter : `firebase deploy --only storage`

---

## PHASE 4 — DÉPLOIEMENT APPLICATIF

- [ ] Déclencher le déploiement applicatif (Vercel / cible Production) à partir du commit validé sur `main`.
- [ ] Vérifier que la fonction serverless (`api/_server.cjs` / Express) démarre sans erreur d'initialisation Firebase Admin.

---

## PHASE 5 — SMOKE CHECKS POST-DÉPLOIEMENT (LECTURE SEULE / CONTRÔLES NON DESTRUCTIFS)

- [ ] `GET /api/health` → HTTP `200`.
- [ ] Appel non authentifié sur `POST /api/governance/export` → HTTP `401`.
- [ ] Appel non authentifié sur les routes protégées KYC / clôture GL → HTTP `401`.
- [ ] Vérification manuelle navigateur (desktop et mobile) sur les écrans clés (Lot 5 `NOT_VERIFIED` en local) :
  - `/dashboard?tab=dashboard` (6 onglets BI + exports selon rôle)
  - `/dashboard?tab=settings` (sections DATA, INTEGRATIONS, AI, SECURITY/POLICIES, KYC)
  - `/dashboard?tab=personnel` (génération/affichage/scan badge)
  - Grand Livre / Clôture périodique & Caisses / Tills.
- [ ] Vérifier l'absence d'erreurs critiques dans les logs serveur et dans `forensic_logs`.
