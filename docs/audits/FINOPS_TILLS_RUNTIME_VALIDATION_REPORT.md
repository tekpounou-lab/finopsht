# FINOPS — RAPPORT DE VALIDATION RUNTIME DU MODULE TILLS (APRÈS TILL-01 À TILL-05)

**Date :** 2026-12-08  
**Références :** `FINOPS_TILLS_TECHNICAL_AUDIT_REPORT.md`, `FINOPS_TILLS_IMPLEMENTATION_REPORT.md`

---

## 1. Environnement utilisé et preuve d'isolation des émulateurs

- **Serveur applicatif local :** `http://127.0.0.1:3000` (`npx tsx server.ts`)
- **Émulateurs Firebase isolés :**
  - Auth Emulator : `127.0.0.1:9099` (`FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`)
  - Firestore Emulator : `127.0.0.1:8088` (`FIRESTORE_EMULATOR_HOST=127.0.0.1:8088`)
  - Mode strict : `FINOPS_EMULATOR_ONLY=true`
  - Projet isolé : `demo-finopsht-emulator`
- **Preuve d'isolation observée dans le journal serveur :**
  `[Firebase Admin] App initialized (local/emulator_only) for project: demo-finopsht-emulator`
  (Aucune connexion vers Firebase/Firestore Production).

---

## 2. Scénarios exécutés et résultats HTTP (Script E2E runtime `e2e_tills_validation.ts`)

### A. Création et affectation — **PASS**
- Création caisse HTG (`till_rt_htg_1`, `branch_id: br_till_rt_1`) par `OWNER` → HTTP **`201`**
- Création sans `branch_id` → HTTP **`403`** (`MISSING_BRANCH_SCOPE`)
- Affectation à `emp_rt_t1` (`ACTIVE`, `SENIOR_TELLER`, `operational_profile: "teller"`, `br_till_rt_1`) par `MANAGER` → HTTP **`200`** (`tellerId: "emp_rt_t1"`)
- Affectation employé inexistant (`emp_does_not_exist`) → HTTP **`400`** (`TARGET_EMPLOYEE_NOT_FOUND`)
- Affectation employé licencié (`emp_rt_term`, `TERMINATED`) → HTTP **`400`** (`INACTIVE_STATUS`)
- Affectation employé non caissier (`emp_rt_nonteller`, `AUDITOR`) → HTTP **`400`** (`UNAUTHORIZED_ROLE`)
- Affectation hors succursale (`emp_rt_br2`, `br_till_rt_2`) → HTTP **`403`** (`FORBIDDEN_BRANCH_ACCESS`)
- Affectation hors entreprise (`emp_rt_xbiz`, `biz_other_99`) → HTTP **`403`** (`FORBIDDEN_TENANT_ACCESS`)
- Double affectation même devise (`till_rt_htg_2` → `emp_rt_t1`) → HTTP **`400`** (`DUPLICATE_CURRENCY_ASSIGNMENT`)
- Affectation par `AUDITOR` → HTTP **`403`** (`FORBIDDEN_ROLE`)

### B. Ouverture et opérations — **PASS**
- Tentative d'ouverture de `till_rt_htg_1` par un autre caissier (`uid_rt_teller2`) → HTTP **`400`** (`TILL_ASSIGNED_TO_ANOTHER_TELLER`)
- Ouverture par le caissier affecté (`uid_rt_teller1`, résolu via `employees/emp_rt_t1.firebase_uid`) → HTTP **`201`** (`sessionId: "sess_biz_till_rt_01_till_rt_htg_1_..."`)
- Tentative d'opération guichet par un autre caissier (`uid_rt_teller2`) → HTTP **`400`** (`TILL_ASSIGNED_TO_ANOTHER_TELLER`)
- Encaissement guichet `+20000c` HTG (`uid_rt_teller1`) → HTTP **`201`** (`newBalanceCents: 20000`)
- Décaissement guichet `-5000c` HTG (`uid_rt_teller1`) → HTTP **`201`** (`newBalanceCents: 15000`)
- Ouverture + encaissement `10000c` USD sur `till_rt_usd_1` (`uid_rt_teller1`) → HTTP **`201`** / **`201`**

### C. Réaffectation et cycle de vie — **PASS**
- Tentative de réaffectation de `till_rt_htg_1` pendant qu'elle est `OPEN` → HTTP **`400`** (`TILL_OPEN_REASSIGN_FORBIDDEN`)
- Clôture de la session via `POST /api/cash/sessions/close` (`actualClosingCents: 15000`, coupures `{ "100": 1, "50": 1 }`) → HTTP **`200`** (`success: true`)
  - *Correction runtime effectuée durant la validation :* `TillSessionAdminService.closeSessionWithAdmin` échouait en `500` sur le vrai Firestore Emulator à cause de champs `undefined` dans `evaluated.closedSession` / `evaluated.closedTill`. Ajout de `stripUndefined(...)` dans `src/domains/cash/services/TillSessionAdminService.ts`.
- Réaffectation après clôture à `emp_rt_t2` → HTTP **`200`** (`tellerId: "emp_rt_t2"`)

### D. Preuves Firestore & Calculateur GL (`computeTillLedgerBalance`) — **PASS**
- Historique conservé sur `cash_tills/till_rt_htg_1` : `assignmentHistoryLength: 2`, `assignmentHistoryTellers: ["emp_rt_t1", "emp_rt_t2"]`.
- `ledger_transactions` réelles dans l'émulateur : **3 écritures** (2 HTG sur `till_rt_htg_1`, 1 USD sur `till_rt_usd_1`).
- Transferts simulés en base : `tr_rt_pending` (`4000c`, `PENDING_APPROVAL`) et `tr_rt_rejected` (`3000c`, `REJECTED`).
- Résultat `computeTillLedgerBalance` :
  - `till_rt_htg_1` : `cachedBalanceCents: 15000`, `glCalculatedBalanceCents: 15000`, `glMatchedEntriesCount: 2`, `glSyncDeltaCents: 0`, `reservedOutflowCents: 4000`, `availableBalanceCents: 11000`.
  - `till_rt_usd_1` : `cachedBalanceCents: 10000`, `glCalculatedBalanceCents: 10000`, `glMatchedEntriesCount: 1`, `glSyncDeltaCents: 0`, `reservedOutflowCents: 0`, `availableBalanceCents: 10000`.
  - Aucune confusion inter-caisses ni inter-devises ; les transferts `REJECTED` ne sont pas réservés.

---

## 3. Résultats des suites de tests

- **Suites ciblées Tills :**
  - `src/tests/unit/cash/TillsLifecycleAndIntegrity.test.ts` : **PASS (3/3)**
  - `src/tests/unit/security/P023BackendCashAndSafeWrites.test.ts` : **PASS (3/3)**
  - `src/tests/unit/security/PhaseD2TillProvisioningSecurity.test.ts` : **PASS (11/11)**
- **Suites préexistantes avec échecs Node `fetch` relatifs (non modifiées) :**
  - `PhaseD3TillClosureSecurityAndIntegrity.test.ts` : **28/35 PASS** — les 7 échecs proviennent exclusivement de `TypeError: Failed to parse URL from /api/cash/sessions/close` dans `globalThis.fetch` sous Node.js (aucune régression métier ; les 28 tests HTTP via `baseUrl` passent).
  - `TellerAndTillManagementScenarios.test.ts` : **4/14 PASS** — les 10 échecs proviennent de `Failed to parse URL from /api/cash/tills` / `/api/cash/safes` sous Node.js dans des scénarios antérieurs à la migration backend P0-2.3.

---

## 4. Résultats Lint & Build (après la correction `TillSessionAdminService.ts`)

- `npm run lint` (`tsc --noEmit`) : **PASS** (code de sortie `0`, 0 erreur).
- `npm run build` (`vite build` + `esbuild server.ts`) : **PASS** (code de sortie `0`).

---

## 5. Résultats Navigateur

- **NOT_VERIFIED** — Google Chrome DevTools (`DevToolsActivePort` à `C:\Users\yjanvier\AppData\Local\Google\Chrome\User Data\DevToolsActivePort`) est indisponible sur cet hôte (`ENOENT`). Aucun test visuel navigateur sur `CashConsole`, `ConnectedPersonnel` ou `EmployeeProfileDialog` n'a pu être exécuté.

---

## 6. Nettoyage & Arrêt des processus

- Données de test (`biz_till_rt_01`, caisses, sessions, écritures GL, transferts, employés, utilisateurs Auth) supprimées de l'émulateur : **`EMULATOR_CLEANUP_OK`**.
- Serveur local (`task-3662`) et émulateurs Firebase (`task-2266`) arrêtés.

---

## 7. Verdicts par domaine

| Domaine | Verdict | Justification |
|---|---|---|
| Création, rattachement & affectation (backend + Firestore) | **PASS** | Validé par requêtes HTTP réelles + Firestore Emulator (10/10 cas). |
| Ouverture, opérations & rapprochement `uid`/`employee_id` | **PASS** | Validé sur serveur + Auth/Firestore Emulator (7/7 cas). |
| Réaffectation, clôture & historique | **PASS** | Validé après correction `stripUndefined` dans `TillSessionAdminService`. |
| Solde GL, isolation HTG/USD & réservations | **PASS** | Validé sur écritures GL réelles de l'émulateur (`glSyncDeltaCents: 0`). |
| RBAC, tenant & périmètre succursale | **PASS** | Validé en runtime HTTP + tests unitaires. |
| Interface navigateur (`CashConsole`, profils employés) | **NOT_VERIFIED** | Connexion Chrome DevTools indisponible sur cet hôte. |
| Suites préexistantes à URL relative Node (`PhaseD3`, `TellerAndTillManagementScenarios`) | **PARTIAL** | Échecs exclusivement dus au `fetch('/api/...')` sans base URL en Node. |
