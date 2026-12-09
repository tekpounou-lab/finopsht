# FINOPS / FINAYITI FUSION — AUDIT TECHNIQUE DU MODULE TILLS (CAISSES, TIROIRS-CAISSE ET COFFRES)

**Date :** 2026-12-08  
**Nature :** Phase A & B — Diagnostic technique fondé sur les preuves du code et des tests existants.

---

## 1. Architecture réellement trouvée

FINOPS repose sur **Firebase / Firestore + Express Admin SDK + React/TypeScript** (sans Supabase/PostgreSQL) :
- **Modèles :** `src/types/cashManagement.ts` (`CashTill`, `BranchSafe`, `TillSession`, `TellerTransaction`, `InternalTransfer`).
- **Services backend :**
  - `src/domains/cash/services/CashContainerAdminService.ts` (`upsertTill`, `assignTillTeller`, `upsertSafe`, `openTillSession`, `postTellerCashOperation`, `saveSettlement`)
  - `src/services/business/ServerTillProvisioningService.ts` (`autoProvisionTillsAndSafes`)
  - `src/domains/cash/services/TillSessionAdminService.ts` + `TillSessionDomain.ts` (clôture et réouverture transactionnelles)
  - `src/domains/cash/services/ServerInternalTransferEngine.ts` (transferts internes coffre ↔ caisse ↔ coffre)
  - `src/domains/cash/services/EmployeeCashEligibilityService.ts` (éligibilité d'affectation)
- **Repository & UI :** `src/repositories/CashManagementRepository.ts`, `src/components/cash/CashConsole.tsx`, `src/components/cash/TillSessionModal.tsx`, `src/components/cash/InternalTransferDialog.tsx`.
- **Règles Firestore :** `firestore.rules:1259-1285` (`allow create, update, delete: if false;` sur `cash_tills`, `branch_safes`, `till_sessions` — écritures exclusivement Admin SDK).

---

## 2. Modèle de propriété Entreprise / Succursale / Employé

- **Statut :** **PARTIAL**
- Les caisses sont créées dans `CashConsole` (`business_id`, `branch_id`) via `POST /api/cash/tills` et non dans le profil personnel d'un employé.
- **Écart constaté :**
  1. `CashContainerAdminService.upsertTill` (`L89`, `L159`) n'exige pas `branch_id` pour un `OWNER`/`ADMIN`, permettant une caisse sans succursale.
  2. `CashContainerAdminService.assignTillTeller` (`L206-282`) ne vérifie pas l'employé dans `employees` (ni existence, ni tenant, ni statut `ACTIVE`, ni succursale, ni rôle `teller`, ni unicité par devise).
  3. Ni `ConnectedPersonnel.tsx`, ni `EmployeeProfileDialog.tsx`, ni `MyWorkspace.tsx` n'affichent les caisses affectées à un employé.

---

## 3. Schéma des données

- **Statut :** **PASS (socle)** / **PARTIAL (historique affectation)**
- `CashTill` (`src/types/cashManagement.ts:3-24`) contient : `id`, `business_id`, `branch_id`, `branch_name`, `department_id`, `name`, `code`, `type: "TILL"`, `assigned_teller_id`, `assigned_teller_name`, `currency` (`"HTG" | "USD"`), `balance_cents`, `linked_account_code`, `linked_account_name`, `status` (`"OPEN" | "CLOSED" | "CLOSURE_REQUESTED" | "LOCKED"`), `active_session_id`, `created_at`, `updated_at`.
- **Manque :** pas de champs/historique structuré d'affectation (`assigned_at`, `assigned_by`, `assignment_history`) ni de dissociation explicite si `assigned_teller_id` est `emp.id` vs `auth.uid`.

---

## 4. Cycle de vie

- **Statut :** **PARTIAL**
- `upsertTill` force `CLOSED` à la création et bloque le passage direct à `OPEN` (doit passer par `POST /api/cash/sessions/open`).
- `openTillSession` bloque `OPEN` et `LOCKED`.
- `TillSessionAdminService` gère la clôture (`ACTIVE` → `CLOSED_MATCHED` / `CLOSED_DISCREPANCY`) et la réouverture (`REOPENED`).
- **Défaut :** `assignTillTeller` autorise la réaffectation d'une caisse **`OPEN`** pendant une session active.

---

## 5. Calcul du solde & 6. Intégration Grand Livre

- **Statut :** **PARTIAL**
- `postTellerCashOperation` (`CashContainerAdminService.ts:658-704`) et `ServerInternalTransferEngine` (`L738-761`) créent les écritures `ledger_transactions` et mettent à jour `cash_tills.balance_cents` dans la **même transaction Firestore**.
- **Limite :** `cash_tills.balance_cents` reste un champ dénormalisé lu directement à l'ouverture (`L506`) et dans `CashConsole` sans fonction de réconciliation / dérivation directe depuis `ledger_transactions` (`till_id`), ni distinction entre solde comptable, fonds en attente (`PENDING_APPROVAL`) et fonds disponibles.

---

## 7. Affectation des employés

- **Statut :** **FAIL**
- `EmployeeCashEligibilityService.isEligibleForTillAssignment` n'est appelé **que dans le frontend** (`CashConsole.tsx:849`), jamais dans `CashContainerAdminService.upsertTill` ni `assignTillTeller` !
- Confusion possible entre `emp.id` (stocké dans `assigned_teller_id` par `CashConsole.tsx:818,889`) et `auth.uid` (stocké par `openTillSession` ligne 543 si non assignée).
- `postTellerCashOperation` (`L631-645`) ne vérifie pas que le caissier (`JUNIOR_TELLER`, `SENIOR_TELLER`, `TELLER`) est bien le titulaire affecté à `till.assigned_teller_id`.

---

## 8. Transferts et réservations

- **Statut :** **PASS (Politique B documentée)** / **PARTIAL (visibilité réservations)**
- `ServerInternalTransferEngine` (`L106`, `L712-765`) applique la Politique B : les transferts `PENDING_APPROVAL` ne débitent pas à la demande et le solde est revalidé atomiquement dans la transaction d'approbation/exécution. Toutefois, `CashConsole` n'affiche pas les montants engagés en `PENDING_APPROVAL` face au solde disponible.

---

## 9. Clôtures

- **Statut :** **PASS** (backend `TillSessionAdminService` + `TillSessionDomain`)
- Vérifie le solde attendu, les coupures HTG/USD, le Maker-Checker, le seuil de tolérance et poste l'écriture d'écart comptable atomiquement.

---

## 10. Frontend et synchronisation

- **Statut :** **PARTIAL**
- `CashConsole.tsx` gère correctement la création/affectation et l'affichage côté Trésorerie, mais les profils employés (`ConnectedPersonnel.tsx`, `EmployeeProfileDialog.tsx`) n'affichent aucune caisse affectée.

---

## 11. RBAC et sécurité

- **Statut :** **PARTIAL**
- `firestore.rules` interdit toute écriture directe Client SDK sur `cash_tills`, `branch_safes`, `till_sessions`.
- Mais `CashContainerAdminService.assignTillTeller` et `postTellerCashOperation` présentent des lacunes côté serveur (affectation sans contrôle employé/succursale/unicité, opération guichet sans contrôle `assigned_teller_id` pour les caissiers non superviseurs).

---

## 12. Tests existants

- `PhaseD2TillProvisioningSecurity.test.ts` : **PASS**
- `P023BackendCashAndSafeWrites.test.ts` : **PASS**
- `PhaseD3TillClosureSecurityAndIntegrity.test.ts` : **28/35 PASS** (7 échecs préexistants dans des scénarios appelant `fetch('/api/cash/sessions/close')` sans stub d'URL absolue en environnement Node).

---

## 13. Tableau des défauts réellement constatés

| ID | Problème | Fichier / fonction | Risque | Preuve | Correction nécessaire |
|---|---|---|---|---|---|
| **TILL-01** | `assignTillTeller` ne vérifie ni l'employé (`employees`), ni son tenant, ni son statut `ACTIVE`, ni son éligibilité (`teller`), ni sa succursale, ni l'unicité par devise, ni le statut `CLOSED` de la caisse, ni l'historique. | `CashContainerAdminService.ts:206-282` | Affectation d'un employé inexistant, licencié, hors agence, non caissier, double caisse même devise ou réaffectation en session `OPEN`. | Lecture `L240-262` : lit uniquement `cash_tills/{tillId}` et écrit `merge: true`. | Valider `employees/{tellerId}` (tenant, statut `ACTIVE`, `branch_id`, `EmployeeCashEligibilityService`), refuser si `till.status === "OPEN"`, vérifier unicité `ACTIVE/CLOSED` par devise dans la transaction et enregistrer `assignment_history`. |
| **TILL-02** | `upsertTill` autorise la création d'une caisse sans `branch_id` (pour `OWNER`) et sans valider `assigned_teller_id` côté serveur. | `CashContainerAdminService.ts:76-201` | Caisse orpheline sans succursale ou assignée à un employé invalide par appel API direct. | `L43` (`assertContainerAdminRole`) n'exige `branch_id` que pour `MANAGER`/tellers ; `L168` copie `assigned_teller_id` sans vérifier `employees`. | Exiger `branch_id` non vide à la création et valider `assigned_teller_id` via les mêmes règles serveur que `assignTillTeller`. |
| **TILL-03** | `postTellerCashOperation` & `openTillSession` ne vérifient pas que le caissier (`JUNIOR_TELLER`/`SENIOR_TELLER`/`TELLER`) est le responsable affecté (`assigned_teller_id`), et `emp.id` vs `auth.uid` peuvent diverger. | `CashContainerAdminService.ts:474-503, 631-645`, `CashConsole.tsx:120` | Un caissier de la même succursale peut opérer sur la caisse affectée à un collègue via API ; un caissier affecté par `emp.id` peut être bloqué dans l'UI si `currentUser.id === auth.uid`. | `L631-645` ne lit ni `assigned_teller_id` ni `employees` ; `L120` compare `till.assigned_teller_id !== currentUser?.id`. | Résoudre l'identité employé liée (`emp.id` / `firebase_uid` / `uid`) côté serveur et côté UI ; bloquer `OPEN` / `CASH_OPERATE` si la caisse est affectée à un autre caissier (hors superviseurs). |
| **TILL-04** | Aucun affichage des caisses affectées dans le profil employé (`ConnectedPersonnel`, `EmployeeProfileDialog`) et aucune alerte/blocage lors du changement de succursale ou départ de l'employé. | `ConnectedPersonnel.tsx`, `EmployeeProfileDialog.tsx` | Les managers et employés ne voient pas leurs caisses affectées dans le module Personnel ; un employé muté/désactivé garde son affectation. | `Select-String` sur `ConnectedPersonnel.tsx` et `staff/*.tsx` : 0 affichage des `cash_tills`. | Afficher les caisses affectées (lecture seule, propriété entreprise/succursale) dans `ConnectedPersonnel` et `EmployeeProfileDialog` + afficher les soldes/statuts. |
| **TILL-05** | Pas de fonction de dérivation/vérification du solde de caisse depuis `ledger_transactions` ni de visibilité des transferts `PENDING_APPROVAL` face au solde disponible. | `CashConsole.tsx`, `CashContainerAdminService.ts` | Impossibilité de comparer rapidement le cache `balance_cents` avec le Grand Livre et de voir les fonds engagés en transfert sortant. | `CashConsole.tsx` affiche uniquement `till.balance_cents`. | Ajouter un calculateur pur de solde GL + fonds réservés (`PENDING_APPROVAL` sortants) / disponibles et l'afficher dans `CashConsole`. |
