# 00 — Résumé de remédiation P0-1.2 (Fondations comptables FINOPS ERP)

**Statut :** COMPLET ET VALIDÉ LOCALEMENT (LOCAL + ÉMULATEURS UNIQUEMENT)  
**Branche :** `main`  
**HEAD de référence :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Périmètre :** Remédiation ciblée des constats P1 identifiés lors de l'audit indépendant P0-1.1 (`A-P1`, `C-P1`, `B-P1b`, `E-P1`, `B-P1a`/`B-P2`), sans démarrage de P0-2, sans migration des producteurs Client SDK, et sans modification de `firestore.rules`.

---

## 1. Synthèse des correctifs appliqués

| ID Constat | Module concerné | Correction appliquée | Statut |
|---|---|---|---|
| **A-P1** | `src/domains/accounting/security/BackendAuthorizationService.ts` | `assertBranchScope` exige désormais un `targetBranchId` non vide pour tout rôle `BRANCH_SCOPED_ROLES` ou teller sur toute opération autre que `LEDGER_READ` (`MISSING_BRANCH_SCOPE`). | Corrigé & Testé |
| **C-P1** | `src/domains/accounting/security/PersistentIdempotencyService.ts` | `evaluateInTransaction` exige `actorUid` non vide et vérifie `existing.actor_uid !== params.actorUid.trim()`, rejetant avec `IDEMPOTENCY_ACTOR_MISMATCH` avant tout `REPLAY_COMPLETED`. | Corrigé & Testé |
| **B-P1b** | `src/domains/accounting/security/FinancialTransactionContext.ts` | Ajout de `FinancialTransactionContext.executeReversal(...)` : lecture préalable de `ledger_transactions/{originalTxId}`, autorisation `LEDGER_REVERSE` + portée succursale + Maker-Checker, validation via `AccountingValidator.validateReversalIntent`, écriture atomique de l'écriture de contrepassation (`POSTED`), mise à jour de l'originale (`status: "REVERSED"`, `reversedAt`, `reversedBy`, `reversalTransactionId`), journalisation `forensic_logs` HMAC V2 et clôture d'idempotence `COMPLETED`. | Corrigé & Testé |
| **E-P1** | `src/domains/accounting/security/FinancialAuditService.ts` | Signature serveur **fail-closed** HMAC-SHA256 V2 : `resolveStrictServerHmacSecret` exige `FORENSIC_HMAC_SECRET_V2` ou `FORENSIC_HMAC_SECRET` (>= 32 caractères) (`FORENSIC_SECRET_MISSING`, `FORENSIC_SECRET_TOO_SHORT`), `computeStrictHmacV2` rejette si `crypto.subtle` est indisponible (`FORENSIC_CRYPTO_UNAVAILABLE`, `FORENSIC_SIGNING_FAILED`), zéro secret en dur, zéro fallback 32-bit. `isLegacyWeakSignature` détecte `HMAC_SEAL_*`. | Corrigé & Testé |
| **B-P1a / B-P2** | `src/domains/accounting/security/AccountingValidator.ts` | Export explicite de `BUSINESS_REFERENCE_UNIQUENESS_CONTRACT = "ENFORCED_BY_P0_2_ATOMIC_TRANSACTION_PER_TENANT_OPERATION_REFERENCE"` et documentation du contrat `rawClientPayload` optionnel côté validateur vs endpoints P0-2. | Documenté & Testé |

---

## 2. Synthèse de validation

- **Tests d'intégration Firestore Emulator (`e2e-p01-emulator.ts`)** : PASS (`P01_EMULATOR_INTEGRATION_PASSED`).
- **Tests unitaires Vitest (`--maxWorkers=1`)** : 3 fichiers / 71 tests PASS (`P01AccountingSecurityFoundations.test.ts` 18/18, `RbacStep3MasterHeadTellerSecurity.test.ts` 35/35, `RbacStep1PermissionMatrices.test.ts` 18/18).
- **TypeScript (`npm run lint` / `tsc --noEmit`)** : PASS (0 erreur).
- **Build Production (`npm run build`)** : PASS (`vite build` + `dist/server.cjs` + `api/_server.cjs`).
- **Hygiène Git (`git diff --check`)** : PASS.

---

## 3. Contraintes respectées

- Aucune migration de producteur Client SDK (P0-2 non démarré).
- `firestore.rules` non modifié.
- Aucun commit, push, déploiement ou écriture en production.
- `src/utils/forensicSignature.ts` préservé intact pour éviter de casser les appelants client (`ForensicLogRepository.ts`, `SecurityRepository.ts`).
