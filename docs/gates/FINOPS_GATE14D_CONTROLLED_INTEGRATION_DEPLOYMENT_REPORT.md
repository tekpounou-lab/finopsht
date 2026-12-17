# FINOPS ERP — GATE 14D : CONTROLLED GIT INTEGRATION & FIRESTORE RULES PRODUCTION DEPLOYMENT REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**Projet Firebase :** `finopsht` (Project Number `231531725507`)  
**Base Firestore :** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Verdict final :** **`GATE 14D PASS`**

---

## 1. Intégration Git contrôlée (Phases 1 & 3)

| Paramètre | Valeur vérifiée |
|---|---|
| SHA avant (`HEAD == origin/main`) | `b8b4201bc9a58fff23c652832607aa24add5118b` |
| SHA après (`HEAD` local) | `f676ed784d982d09c4d54e43e69881f0edaaaeef` |
| SHA après (`origin/main` distant) | `f676ed784d982d09c4d54e43e69881f0edaaaeef` |
| Message de commit | `fix(firestore): optimize ledger transaction read rules` |
| Push | Normal (`git push origin main`, sans `--force`), `b8b4201..f676ed7 main -> main`, exit `0` |

### Fichiers intégrés (3 fichiers exacts)

| Statut | Fichier | Volume |
|---|---|---|
| `M` | `firestore.rules` | `+29 / -15` |
| `A` | `src/tests/unit/security/Gate14BFirestoreRulesRbacMatrix.test.ts` | `+531` |
| `M` | `src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | `+13 / -5` |

- **Total :** `3 files changed, 570 insertions(+), 17 deletions(-)`.
- **`git diff --cached --check` :** PASS (0 anomalie).
- **Invariants confirmés :** `canReadLedgerTransaction(data)` conserve `getBusinessId(d)` / `hasConsistentTenantFields`, `SUPER_ADMIN` distinct, propriétaire déclaré, refus par défaut des rôles inconnus / sans tenant, `EMPLOYEE` limité à ses propres transactions, `allow create, update, delete: if false` inchangé, `internal_transfers` inchangé.

---

## 2. Résultats des validations (Phases 2 & 5)

| Phase | Validation | Résultat | Détails |
|---|---|---|---|
| Phase 1 | Préflight Git & invariants | **PASS** | `HEAD == origin/main == b8b4201`, 3 fichiers exacts, `DIFF_CHECK_EXIT=0`, projet `finopsht` |
| Phase 2 | Emulator (`Gate12FirestoreRulesEmulator`, `Gate14BFirestoreRulesRbacMatrix`) + `P025FirestoreFinancialRules` | **PASS** (`0`) | **16/16 tests PASS** (`3/3` fichiers, `48.32s`, `0 skipped`, `0` dépassement d'expressions) |
| Phase 2 | `npx tsc --noEmit` | **PASS** (`0`) | 0 erreur TypeScript |
| Phase 2 | `npm run build` | **PASS** (`0`) | Vite (`30.25s`) + `dist/server.cjs` (`1.6mb`) + `api/_server.cjs` (`1.6mb`) |
| Phase 5 | Ré-exécution Emulator post-déploiement sur le changeset commité | **PASS** (`0`) | **16/16 tests PASS** (`3/3` fichiers, `41.21s`, `PHASE5_EMU_EXIT=0`) |

---

## 3. Déploiement exclusif `firestore:rules` & vérification de la version publiée (Phases 4 & 5)

- **Commande exécutée :**
  ```powershell
  npx firebase-tools deploy --only firestore:rules --project finopsht
  ```
- **Résultat CLI (`DEPLOY_RULES_EXIT=0`) :**
  ```text
  +  cloud.firestore: rules file firestore.rules compiled successfully
  i  firestore: uploading rules firestore.rules...
  +  firestore: released rules firestore.rules to cloud.firestore
  +  Deploy complete!
  ```
- **Périmètre exclusif confirmé :** uniquement `firestore:rules` sur `finopsht` (`ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`). Aucun déploiement d'indexes, Storage, Functions, Hosting ou Vercel.
- **Vérification de la version publiée (`firebase_get_security_rules`, `type: "firestore"`) :**
  - Longueur locale (`firestore.rules` normalisé LF) : `130 345` caractères — SHA-256 : `910cf7ed92d1e5a5...`
  - Longueur publiée en Production : `130 345` caractères — SHA-256 : `910cf7ed92d1e5a5...`
  - `PUB_CONTAINS_canReadLedgerTransaction = true`
  - **`PUB_EXACT_MATCH = true`** (correspondance bit-à-bit confirmée).
- **État des index Production (`firestore_list_indexes`, lecture seule, aucun redéploiement) :**
  - **`64/64 READY`** (`nextPageToken = NONE`, `0 CREATING`, `0 ERROR`).
- **Données métier Production :** aucune lecture de PII, aucune écriture ni migration effectuée.

---

## 4. Limites des vérifications Production & risques résiduels

- **Distinction claire (rigueur de validation) :**
  - **Confirmé :** intégration Git (`f676ed7`), déploiement exclusif `firestore:rules` réussi (`DEPLOY_RULES_EXIT=0`), correspondance bit-à-bit SHA-256 entre `firestore.rules` commité et la version publiée en Production, **64/64 index `READY`**, et **16/16 tests Emulator PASS** sur le changeset exact.
  - **Non exécuté dans cette Gate :** smoke tests authentifiés interactifs sur des comptes réels en Production (l'absence de tests destructifs ou de connexions sur comptes réels en Production laisse la validation comportementale en conditions réelles aux premiers usages applicatifs supervisés).
- **Avertissements historiques du compilateur Firestore Rules :** la compilation a émis 23 warnings non bloquants (`[W]`) préexistants sur d'anciennes fonctions utilitaires non utilisées (`isMasterHeadTeller`, `isTenantAuditor`, `isBranchScopedCashAuthorized`, etc.) — sans impact fonctionnel ni sécuritaire, à nettoyer ultérieurement dans une passe d'hygiène dédiée.
- **Hygiène identité P2 (rappel Gate 14B) :** 4 comptes tenant actifs en Production ont `emailVerified = false` (sans blocage fonctionnel car `employeeId` et `firebase_uid` sont renseignés) et 4 stubs vides `users/{uid}` existent (refusés par les règles).

---

## 5. Verdict final

**`GATE 14D PASS`**
