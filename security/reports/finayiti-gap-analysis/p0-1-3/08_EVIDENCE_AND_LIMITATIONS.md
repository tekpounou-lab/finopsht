# 08 — Preuves exécutées et limitations de l'audit P0-1.3

## 1. Distinction stricte des preuves

### A. Tests exécutés réellement pendant P0-1.3 (lecture seule, sans effet de bord)
- **Vitest (`npx vitest run --maxWorkers=1 src/tests/unit/security/P01AccountingSecurityFoundations.test.ts src/tests/unit/security/RbacStep1PermissionMatrices.test.ts src/tests/unit/security/RbacStep3MasterHeadTellerSecurity.test.ts`) :**
  - **Résultat :** 3 fichiers / **71 tests PASS** (0 échec, 0 ignoré) :
    - `P01AccountingSecurityFoundations.test.ts` : 18/18 PASS
    - `RbacStep3MasterHeadTellerSecurity.test.ts` : 35/35 PASS
    - `RbacStep1PermissionMatrices.test.ts` : 18/18 PASS
- **Vérification Git (`git branch --show-current`, `git rev-parse HEAD`, `git status --short`) :**
  - Branche : `main`
  - `HEAD` : `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
  - État : `M package.json`, `M package-lock.json`, `?? security/`, `?? src/domains/accounting/`, `?? src/tests/unit/security/P01AccountingSecurityFoundations.test.ts`

### B. Preuves observées pendant P0-1.2 (non ré-exécutées pendant P0-1.3 pour éviter des écritures sur l'émulateur)
- **`e2e-p01-emulator.ts` sur Firebase Emulator (`demo-finopsht-emulator`) :** `P01_EMULATOR_INTEGRATION_PASSED` (double soumission concurrente, `IDEMPOTENCY_ACTOR_MISMATCH`, contrepassation concurrente locale, audit HMAC V2).
- **`npm run lint` (`tsc --noEmit`) :** PASS (0 erreur).
- **`npm run build` :** PASS (`vite build` + `dist/server.cjs` + `api/_server.cjs`).
- **`git diff --check` :** PASS.

### C. Scénarios impossibles à vérifier localement (`NOT_VERIFIED`)
- **Concurrence distribuée multi-instance Vercel** sous contention Firestore Production, timeouts serverless et retries réseau réels.
- **Rotation de clés HMAC V2 -> V3** sur des journaux historiques multi-versions.
- **Sécurité bout-en-bout des endpoints P0-2** (aucun endpoint P0-2 n'existe encore dans ce périmètre).
