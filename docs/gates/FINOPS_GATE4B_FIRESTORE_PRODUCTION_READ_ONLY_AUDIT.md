# FINOPS ERP — GATE 4B : FIRESTORE PRODUCTION READ-ONLY AUDIT

**Date et heure :** 2026-12-14 16:41 (UTC-05:00)  
**Mode :** Audit STRICTEMENT READ-ONLY (aucun `firebase deploy`, aucune création/suppression d'index, aucune écriture Firestore, aucune modification de fichier local)

## VERDICT OBLIGATOIRE

**`GATE 4B WARNING — PRODUCTION DRIFT OR SECURITY RISK CONFIRMED`**

- **Firestore Security Rules Production :** **100 % synchronisées** (correspondance exacte octet par octet — `119 932` octets — entre les règles publiées sur `finopsht` et `firestore.rules` au commit `681d5ad`, incluant le durcissement V2 `cash_movements`, `cash_closures` et `till_assignment_locks`).
- **Firestore Indexes Production :** **DRIFT MAJEUR CONFIRMÉ** — **`0` index composite déployé** sur la base Production `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` contre **`44` index composites** définis localement dans `firestore.indexes.json` (y compris les **2 index obligatoires `payroll_cycles`**). Cause racine : `firebase.json` omet `"indexes": "firestore.indexes.json"` dans son bloc `firestore`.

---

## 1. EXECUTIVE SUMMARY

| Ressource | État Production vs `681d5ad` | Source de preuve | Confiance |
|---|---|---|---|
| `firestore.rules` | **IDENTIQUE (`119 932` octets, `EXACT_RULES_MATCH=True`)** | `firebase_get_security_rules` (`type: "firestore"`) | Élevée |
| `payroll_cycles` (`business_id ASC + status ASC`) | **ABSENT en Production** | `firebase firestore:indexes` + `firestore_list_indexes` | Élevée |
| `payroll_cycles` (`businessId ASC + status ASC`) | **ABSENT en Production** | `firebase firestore:indexes` + `firestore_list_indexes` | Élevée |
| Autres index composites (`42` restants) | **ABSENTS en Production (`0 / 44`)** | `firebase firestore:indexes` + `firestore_list_indexes` | Élevée |

---

## 2. IDENTITÉ DU PROJET FIREBASE (ÉTAPE A)

- **Compte CLI (`npx firebase-tools login:list`) :** `tekpounou@gmail.com`
- **Projet actif (`npx firebase-tools use`) :** `finopsht`
- **Project ID / Number :** `finopsht` / `231531725507`
- **Permissions de lecture :** confirmées sur databases, indexes et security rules (aucune écriture effectuée).

## 3. IDENTITÉ DE LA BASE FIRESTORE

- **Commande (`npx firebase-tools firestore:databases:list --project finopsht`) :**
  - `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` (`ENTERPRISE`, `FIRESTORE_NATIVE`) — unique base Firestore du projet.

## 4. COMMIT DE RÉFÉRENCE (ÉTAPE B)

- **Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`
- **Branche :** `main` | **`HEAD` :** `681d5addff5accb4d7083e69b9164936845b0e84` | **Working tree suivi :** propre (`0`).

---

## 5. ANALYSE COMPLÈTE DE `firestore.rules` (LOCAL `681d5ad`)

- **Isolation tenant :** `isTenantScoped(getBusinessId(resource.data))` + `isSuperAdmin()` distinct.
- **Collections financières durcies :**
  - `cash_movements/{id}` : `allow get, list` tenant-scoped ; `allow create, update, delete: if false;` (Server Admin SDK uniquement).
  - `cash_closures/{id}` : `allow get, list` tenant-scoped ; `allow create, update, delete: if false;` (via `/api/cash/sessions/close`).
  - `till_assignment_locks/{id}` : `allow read, write: if false;` (verrous Admin SDK uniquement).
  - `accounting_periods/{periodId}` : `allow get, list` tenant-scoped ; `allow create, update, delete: if false;`.
  - `kyc_submissions/{kycId}` : `allow get` owner / Super Admin ; `allow list, create, update, delete: if false;`.
  - `ledger_transactions`, `forensic_logs` : mutations client bloquées (`if false`), réservées au backend Admin SDK.
- **RBAC :** séparation stricte `OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR` (lecture seule), `MASTER_HEAD_TELLER` (sans approbation transfert), `SUPER_ADMIN` (rôle plateforme).

---

## 6. ANALYSE COMPLÈTE DE `firestore.indexes.json` (LOCAL `681d5ad`)

- **Total local :** **`44` index composites** (`queryScope: "COLLECTION"`, `fieldOverrides: []`), couvrant :
  - `payroll_cycles` (3) : `business_id ASC + status ASC`, `businessId ASC + status ASC`, `business_id ASC + status ASC + periodKey DESC`
  - `ledger_transactions` (12), `transactions` (2), `attendance_logs` (4), `attendance_records` (2), `events` (1), `audit_logs` (1), `employees` (3), `event_outbox` (1), `workflow_instances` (2), `approval_policies` (1), `approval_instances` (1), `workflow_dead_letters` (1), `leave_requests` (2), `leaves` (1), `invitations` (2), `leave_approvals` (1), `notifications` (3).
- **Anomalie de configuration (`firebase.json`) :** le bloc `"firestore"` déclare `"database"` et `"rules": "firestore.rules"`, mais **omet `"indexes": "firestore.indexes.json"`**.

---

## 7. INDEXES PRODUCTION RÉELLEMENT OBSERVÉS (ÉTAPE C)

- **Commande 1 :** `npx firebase-tools firestore:indexes --project finopsht --database ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`
  - **Résultat :** `{"indexes": [], "fieldOverrides": []}`
- **API 2 (`firestore_list_indexes` MCP) :**
  - `.../collectionGroups/payroll_cycles` → `{}` (**ABSENT**)
  - `.../collectionGroups/-` → `{}` (**`0` index composite déployé dans toute la base**)
- **Index `payroll_cycles` obligatoires :**
  1. `business_id ASC + status ASC` : **ABSENT** (aucun ID, non déployé)
  2. `businessId ASC + status ASC` : **ABSENT** (aucun ID, non déployé)

---

## 8. RULES PRODUCTION RÉELLEMENT OBSERVÉES (ÉTAPE D)

- **API utilisée :** `firebase_get_security_rules` (`type: "firestore"`, projet `finopsht`).
- **Résultat :** règles complètes récupérées (`119 932` octets normalisés LF), **strictement identiques** à `firestore.rules` du commit `681d5ad` (`EXACT_RULES_MATCH=True`), incluant :
  - `cash_movements` : `allow create, update, delete: if false;`
  - `cash_closures` : `allow create, update, delete: if false;`
  - `till_assignment_locks` : `allow read, write: if false;`
  - `accounting_periods` & `kyc_submissions` protégées.

---

## 9. COMPARAISON LOCALE / PRODUCTION & DRIFT (ÉTAPE F)

| Ressource | Version locale (`681d5ad`) | Version Production (`finopsht`) | Écart | Risque |
|---|---|---|---|---|
| `firestore.rules` | `119 932` octets (V2 Hardening) | `119 932` octets (V2 Hardening) | **Aucun (`0` diff)** | Faible |
| `payroll_cycles` (`business_id`/`status`) | Défini (`ASC`/`ASC`) | **Absent** | **Manquant** | **ÉLEVÉ** (`FAILED_PRECONDITION` / fallback `PayrollLockService`) |
| `payroll_cycles` (`businessId`/`status`) | Défini (`ASC`/`ASC`) | **Absent** | **Manquant** | **ÉLEVÉ** (schéma legacy) |
| Autres indexes (`42`) | Définis dans `firestore.indexes.json` | **Absents (`0`)** | **42 manquants** | **ÉLEVÉ** (requêtes multi-champs `ledger_transactions`, `attendance_logs`, `invitations`, `notifications`) |

---

## 10. COMPATIBILITÉ RULES / APPLICATION (ÉTAPE E)

- **Opérations client :** lectures tenant-scoped autorisées sur `cash_movements`, `cash_closures`, `payroll_cycles`, `employees`, `ledger_transactions` ; écritures directes financières bloquées (`if false`).
- **Opérations backend Admin SDK :** contournent les Firestore Security Rules par conception et appliquent le RBAC applicatif (`serverAuthMiddleware`, `BackendAuthorizationService`, `CashContainerAdminService`, `ServerAttendanceService`, `KycService`, `AccountingPeriodService`).
- **Compatibilité Rules ↔ `681d5ad` :** **compatible** (les règles V2 sont déjà actives en Production sans régression identifiée). En revanche, l'absence des `44` index composites en Production expose les requêtes multi-filtres (`PayrollLockService`, Grand Livre, présences, invitations) à des erreurs `FAILED_PRECONDITION`.

---

## 11. HISTORIQUE & PREUVES EMULATOR

- **Emulator (non-Production) :** validé le `2026-12-14` sur `demo-finopsht-emulator` (rapport `FINOPS_GATE2B_FIREBASE_EMULATOR_VALIDATION.md` : `8/8` refus client `403`, `2/2` lectures OWNER `200`, `2/2` requêtes `payroll_cycles` `200`).
- **Historique horodaté exact des releases Rules / Indexes Production :** **`NOT VERIFIED`** (non exposé par les commandes CLI/MCP utilisées).

---

## 12. RISQUES DE SÉCURITÉ & FONCTIONNELS

1. **Risque fonctionnel ÉLEVÉ (`44` index composites absents en Production) :** risque d'erreurs `failed-precondition` (`requires an index`) sur `PayrollLockService` (fail-closed ou fallback dégradé), Grand Livre, présences, invitations et notifications.
2. **Configuration `firebase.json` incomplète :** sans `"indexes": "firestore.indexes.json"` dans le bloc `firestore`, `firebase deploy --only firestore:indexes` ne déploiera pas le fichier d'index.

---

## 13. ÉLÉMENTS `NOT VERIFIED`

- Horodatage exact et ID de release de la dernière publication des Rules Production.
- Exécution live authentifiée des requêtes `PayrollLockService` / Grand Livre en Production.

---

## 14. RECOMMANDATIONS POUR GATE 4C (SOUS AUTORISATION EXPLICITE)

1. Ajouter `"indexes": "firestore.indexes.json"` dans le bloc `firestore[0]` de `firebase.json` (commit dédié après revue).
2. Déployer exclusivement les index : `npx firebase-tools deploy --only firestore:indexes --project finopsht`.
3. Vérifier ensuite via `npx firebase-tools firestore:indexes --project finopsht --database ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` que les `44` index (dont les `2` `payroll_cycles`) sont présents et `READY`.
4. Aucun redéploiement de `firestore.rules` n'est nécessaire tant que `firestore.rules` reste inchangé (`EXACT_RULES_MATCH=True`).
