# FINOPS ERP — GATE 2A : TEST PLAN FOR GATE 2B

**Date :** 2026-12-14  
**Note :** Aucun de ces tests/commandes n'a été exécuté durant le Gate 2A (interdiction stricte respectée). Ils constituent le plan d'exécution exact du **Gate 2B**.

---

## 1. TESTS UNITAIRES CIBLÉS (NOUVEAUX + LOTS A–F)

1. **G1-02 — Vérification Email (`EmailVerificationGateG102.test.ts`) :**
   - `npx vitest run src/tests/unit/security/EmailVerificationGateG102.test.ts`
   - Vérifie : fail-closed si `emailVerified !== true`, cooldown 60s et limite 5 tentatives, `reload()` + `getIdToken(true)` uniquement si vérifié.
2. **G1-04 — Distinction Transfert Interne 1910 vs Écarts 1910/2910 (`TillStatementVarianceVsTransferG104.test.ts`) :**
   - `npx vitest run src/tests/unit/cash/TillStatementVarianceVsTransferG104.test.ts`
   - Vérifie : transfert interne sur `1910` → `TRANSFER` (`STT`), excédent → `VARIANCE_OVERAGE_1910`, manquant → `VARIANCE_SHORTAGE_2910`.
3. **Non-régression Lots A à F :**
   - `npx vitest run src/tests/unit/security/PayrollLockQuotaAndSecurityOptimization.test.ts src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts src/tests/unit/security/IdentityRoleInvitationLifecycleP0.test.ts src/tests/unit/security/InvitationAcceptanceP0.test.ts src/tests/unit/security/ManualAttendanceOverrideP0.test.ts src/tests/unit/security/ManualAttendanceOverrideFinalGate.test.ts src/tests/unit/security/FirebaseAdminWifApiAvailability.test.ts src/tests/unit/cash/TillManagementV2Comprehensive.test.ts src/tests/unit/cash/UnifiedOperationalCashierWorkspace.test.tsx src/tests/unit/security/KycWorkflow.test.ts`

---

## 2. TYPECHECK, BUILD & CONTRÔLE `G1-01` / `G1-05`

1. `npm run lint` (`tsc --noEmit`) → code de sortie `0`.
2. `npm run build` (`vite build` + `dist/server.cjs` + `api/_server.cjs`) → code de sortie `0`.
3. Vérifier que `dist/assets/aistudio/` n'existe **pas** après `npm run build` (`G1-01`).
4. Si un binding optionnel Windows manque lors du build (`G1-05`), exécuter sur autorisation `npm install --package-lock-only` pour restaurer les entrées multi-OS.

---

## 3. VALIDATION EMULATOR (`G1-03` — AVANT TOUT DÉPLOIEMENT RULES/INDEXES)

- Démarrer uniquement Auth + Firestore Emulator sur `demo-finopsht-emulator` (ports `9099` / `8088`, JDK 21) :
  - Vérifier le blocage client (`permission-denied`) sur `cash_movements` (create/update/delete), `cash_closures` (create/update/delete) et `till_assignment_locks` (read/write).
  - Vérifier le fonctionnement des requêtes `PayrollLockService` (`business_id + status` et `businessId + status`) avec `firestore.indexes.json`.
