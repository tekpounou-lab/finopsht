# 06 — Résultats des tests et vérifications P0-1.2

Toutes les vérifications ont été exécutées **séquentiellement** en local et sur les émulateurs Firebase (`demo-finopsht-emulator`), après la dernière modification de code et de tests.

---

## 1. Tests d'intégration Émulateur Firestore

- **Commande :** `npx tsx ".../scratch/e2e-p01-emulator.ts"` (`FINOPS_EMULATOR_ONLY=true`, `FIRESTORE_EMULATOR_HOST=127.0.0.1:8088`, `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`, `FIREBASE_ADMIN_PROJECT_ID=demo-finopsht-emulator`).
- **Résultat :** **PASS** (`P01_EMULATOR_INTEGRATION_PASSED`, code de sortie `0`).
- **Scénarios vérifiés sur Firestore Emulator réel :**
  - Double soumission concurrente (`Promise.all`) avec la même clé d'idempotence -> 1 exécution effective, 1 replay, `afterCommit` exécuté exactement 1 fois.
  - Liaison d'acteur (`C-P1`) : second acteur dans le même tenant avec la même clé -> rejet `IDEMPOTENCY_ACTOR_MISMATCH`.
  - Contrepassation non autorisée (`AUDITOR`) -> rejetée.
  - Contrepassation inter-tenant -> rejetée (`REVERSAL_TENANT_MISMATCH`).
  - Contrepassation concurrente (`Promise.allSettled` avec 2 clés distinctes) -> 1 succès (`originalTx.status === "REVERSED"`, écriture inverse `POSTED` avec comptes `4010`/`1010` inversés), 1 rejet (`INVALID_REVERSAL_STATUS`).
  - Audit `forensic_logs` sur l'émulateur -> présence d'une signature HMAC V2 de 64 caractères hexadécimaux.

---

## 2. Tests unitaires Vitest (`--maxWorkers=1`)

- **Commande :** `npx vitest run --maxWorkers=1 src/tests/unit/security/P01AccountingSecurityFoundations.test.ts src/tests/unit/security/RbacStep1PermissionMatrices.test.ts src/tests/unit/security/RbacStep3MasterHeadTellerSecurity.test.ts`
- **Résultat :** **3 fichiers / 71 tests PASS** (0 échec, 0 ignoré).
  - `P01AccountingSecurityFoundations.test.ts` : **18/18 PASS**
  - `RbacStep3MasterHeadTellerSecurity.test.ts` : **35/35 PASS**
  - `RbacStep1PermissionMatrices.test.ts` : **18/18 PASS**

---

## 3. Vérification TypeScript & Build

- **`npm run lint` (`tsc --noEmit`) :** **PASS** (code de sortie `0`, 0 erreur).
- **`npm run build` (`vite build` + `esbuild server.ts` -> `dist/server.cjs` & `api/_server.cjs`) :** **PASS** (code de sortie `0`, 4538 modules transformés).
- **`git diff --check` :** **PASS** (code de sortie `0`).
