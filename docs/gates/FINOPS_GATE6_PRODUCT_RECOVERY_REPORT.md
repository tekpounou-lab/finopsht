# FINOPS ERP — GATE 6 : PRODUCT RECOVERY & END-TO-END FUNCTIONALITY REPORT

**Verdict :** `GATE 6 PASS — PRODUCT BASELINE ESTABLISHED AND FIRST FIX VERIFIED`

---

## Section 1 — État réel du produit

FINOPS ERP dispose d'un socle technique solide (Firebase/Firestore sur la base nommée `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`, **52/52 index composites `READY`** en Production, backend Express compilé CJS, isolation multi-tenant, RBAC strict et Maker-Checker côté serveur).

**Ce qui fonctionne réellement aujourd'hui :**
- **Authentification & invitations :** inscription, vérification e-mail obligatoire (`sendEmailVerification` + `reload`), connexion/déconnexion, acceptation d'invitations via `/api/invitations/*`, séparation `SUPER_ADMIN` / rôles entreprise.
- **Organisation & gouvernance :** création d'entreprise (`/api/provisioning/create-business`), agences, départements, paramètres, KYC administratif sans Firebase Storage, gestion des rôles et profils opérationnels.
- **Personnel & badges :** création/modification d'employés, génération/activation/révocation de badges signés (`/api/staff/badges/*`), scan QR et pointage backend (`/api/attendance/*`).
- **Paie :** création de cycles, calcul des salaires, taxes dynamiques, verrouillage fail-closed (`PayrollLockService`), scellement et contre-passation atomiques côté serveur (`/api/payroll/cycles/:cycleId/seal` & `/reverse`).
- **Trésorerie & Grand Livre :** tills, coffres, sessions de caisse, transferts internes avec Maker-Checker (`/api/cash/transfers/*`), taux de change (`daily_exchange_rate_grids`), rapprochement bancaire, clôture périodique GL, exports gouvernance serveur (`/api/governance/export`).

**Ce qui bloque ou dégrade encore l'usage quotidien :**
1. **Transferts internes (Caisse ↔ Coffre ↔ Banque) — CORRIGÉ EN GATE 6 :** `InternalTransferDialog.tsx` laissait `sourceId`/`destId` vides lors d'un chargement asynchrone des caisses/coffres, laissait `currency` figée sur `"HTG"` pour des conteneurs USD, et laissait passer les caisses/coffres sans `branch_id` aux caissiers d'agence (`fail-open`).
2. **Importation massive de transactions (`BulkTransactionImporter.tsx`) :** repose encore sur un callback mémoire (`// We simulate writing to the ledger`) et `alert()` navigateur au lieu de brancher directement `POST /api/ledger/bulk-import` avec retour d'erreurs structuré.
3. **Onboarding & formulaires (`CreateBusinessWizard.tsx`, `Schedules.tsx`, `CompensationDialog.tsx`, `LeaveWorkflowManager.tsx`) :** utilisent encore des `window.alert()` bloquants et manquent de retours d'erreur UX cohérents.
4. **KYC documentaire binaire :** bloqué volontairement (`KYC_STORAGE_UNAVAILABLE`) tant que Firebase Storage / plan Blaze n'est pas activé (décision produit connue).
5. **Modifications Gate 5B-1 / 5B-5R + Gate 6 encore locales :** les 10 fichiers applicatifs corrigés (sécurité `MANAGER` fail-closed, dates canoniques, paie `MONTHLY`, requêtes Firestore, `InternalTransferDialog`) ne sont pas encore commités ni déployés sur Vercel Production.

---

## Section 2 — Matrice des fonctionnalités (7 parcours utilisateurs)

| Parcours | Statut | Preuve | Blocage principal | Impact utilisateur |
|---|---|---|---|---|
| **A. Authentification et accès** | **Fonctionnel de bout en bout** | `UnifiedAuthPortal.tsx`, `emailVerificationGate.ts`, `/api/invitations/*`, tests `EmailVerificationGateG102` & `InvitationAcceptanceP0` PASS. | Aucun blocage critique identifié. | Utilisateurs peuvent s'inscrire, vérifier leur e-mail et rejoindre leur entreprise. |
| **B. Gestion de l'entreprise** | **Partiellement fonctionnel** | `/api/provisioning/create-business`, `BusinessAdministrationCenter.tsx`, KYC administratif opérationnel, `settings` P2 livrés. | KYC binaire indisponible sans Storage (décision coût) ; `CreateBusinessWizard.tsx` utilise `alert()` ; gestion multi-succursales à fluidifier. | Entreprise créable et configurable ; UX de validation améliorable. |
| **C. Gestion des employés** | **Fonctionnel de bout en bout** | `ConnectedPersonnel.tsx`, `EmployeeRepository.ts`, `BadgeAdminService.ts`, `/api/staff/badges/*`, tests badges PASS. | Importation en masse CSV sensible aux formats de date ambigus (mitigé par Gate 5B-5R). | RH peut gérer employés, contrats, rôles et badges au quotidien. |
| **D. Présence et temps de travail** | **Partiellement fonctionnel** | `ServerAttendanceService.ts`, `AttendanceRepository.ts`, `useAttendance.ts`, `UnifiedAttendanceKioskModal.tsx`, index `P-01` `READY`. | Corrections `useAttendance.ts` (`orderBy date desc` avant `limit(100)`) et `AttendanceRepository.ts` encore locales (non déployées). | Pointage QR opérationnel ; historique récent fiable dès livraison de Gate 5B-1. |
| **E. Paie** | **Partiellement fonctionnel** | `PayrollEngine.tsx`, `CreatePayrollCycleDialog.tsx`, `PayrollLockService.ts`, `/api/payroll/cycles/:id/seal` & `/reverse`, `payrollPostingDate.ts`. | Correction `MONTHLY` (`payrollPostingDate.ts`) encore locale ; `PayrollService.ts:199-217` utilise `limit(500)` sans borne de date pour avances/présences/GL. | Paie Q1/Q2 opérationnelle ; risque de troncature sur très gros locataires (>500 docs) et `MONTHLY` à livrer. |
| **F. Finances et caisse** | **Partiellement fonctionnel** *(1er blocage P1 corrigé ici)* | `CashManagementRepository.ts`, `ApprovalQueueWidget.tsx`, `InternalTransferDialog.tsx` (corrigé), `/api/cash/transfers/*`, `/api/accounting/bank-reconciliations`, `CurrencyRateRepository.ts`. | `InternalTransferDialog` corrigé localement ; `BulkTransactionImporter.tsx` non câblé directement sur `/api/ledger/bulk-import` ; corrections `LedgerFilterEngine`/`LedgerRepository`/`CurrencyRateRepository` encore locales. | Opérations caisse/coffre/transferts/GL utilisables ; import CSV massif à brancher proprement au backend. |
| **G. Tableaux de bord et rapports** | **Partiellement fonctionnel** | `BusinessIntelligence.tsx`, `useBIExport.ts`, `DashboardQueryService.ts`, `ExecutiveFilterContext.tsx`, `/api/governance/export`, `/api/cfo/analyze`. | Corrections `DashboardQueryService` (dédup `leave_requests`/`leaves`), `AnalyticsRepository` (`cacheKey` pagination) et `LedgerFilterEngine` (`MANAGER` fail-closed) encore locales. | Indicateurs et exports cohérents dès déploiement du lot local validé. |

---

## Section 3 — Liste des problèmes priorisés

### P0 — Critique
- **P0-1 (Corrigé localement — à livrer) :** Isolation `MANAGER` fail-open et tri `Timestamp` `NaN` dans `LedgerFilterEngine.ts` (corrigé en Gate 5B-1, non encore déployé).
- **P0-2 (Corrigé en Gate 6 — à livrer) :** Filtre fail-open des coffres/caisses sans `branch_id` pour les caissiers d'agence dans `InternalTransferDialog.tsx` (`!s.branch_id` / `!t.branch_id`).

### P1 — Majeur
- **P1-1 (Corrigé en Gate 6 — à livrer) :** `InternalTransferDialog.tsx` — `sourceId`/`destId` vides après montage asynchrone des caisses/coffres et devise figée à `"HTG"` sur des conteneurs USD → échecs HTTP 400 / rejets de devise lors d'un transfert interne.
- **P1-2 (Prochaine livraison) :** `src/pages/transactions/BulkTransactionImporter.tsx:59-85` — l'import massif appelle un callback local au lieu de persister transactionnellement via `POST /api/ledger/bulk-import` avec gestion d'erreurs structurée.
- **P1-3 (Prochaine livraison) :** `src/services/payroll/PayrollService.ts:199-217` — lectures `salary_advances`, `attendance_records`, `ledger_transactions` bornées à `limit(500)` sans borne de date de cycle (risque d'oubli sur locataire >500 documents).

### P2 — Important
- **P2-1 :** Remplacement des `window.alert()` par des toasts/états d'erreur inline dans `CreateBusinessWizard.tsx`, `Schedules.tsx`, `CompensationDialog.tsx`, `LeaveWorkflowManager.tsx`, `BulkTransactionImporter.tsx`.
- **P2-2 :** Harmonisation des 29 suites de tests préexistants en échec (`PayrollExportIntegrityP0A.test.ts` qui appelle `useBIExport` sans `currentRole`, tests Emulator/network).

### P3 — Amélioration
- **P3-1 :** Découpage du bundle frontend principal (`index-*.js` > 1.5 MB) via lazy-loading ciblé.
- **P3-2 :** Stockage binaire KYC (uniquement si décision ultérieure d'activer Firebase Storage / Blaze).

---

## Section 4 — Première correction exécutée (Gate 6 : P0-2 + P1-1)

- **Problème & cause racine (`src/components/cash/InternalTransferDialog.tsx`) :**
  1. `sourceId` et `destId` étaient initialisés une seule fois via `useState(scopedSafes[0]?.id || "")` ; si `safes`/`tills` arrivaient après le montage initial, le formulaire soumettait `""` à `/api/cash/transfers/internal/request`.
  2. `currency` restait figé sur `"HTG"` même pour des caisses/coffres `USD`, et aucun garde-fou n'empêchait de soumettre un transfert entre deux conteneurs de devises différentes.
  3. `scopedSafes` / `scopedTills` incluaient `!branch_id`, permettant à un caissier d'agence de voir des conteneurs non rattachés à sa succursale.
- **Fichier applicatif modifié (1 seul fichier) :** `src/components/cash/InternalTransferDialog.tsx`
- **Solution :**
  - Extraction des helpers purs `scopeTransferContainers()` (fail-closed strict : `Boolean(c.branch_id && c.branch_id.trim() === cleanBranch)`) et `validateInternalTransferSubmission()` (validation source/destination non vides, compatibilité stricte des devises, montant entier positif, RBAC fail-closed).
  - Ajout de 3 `useEffect` ciblés pour hydrater `sourceId`, `destId` et synchroniser automatiquement `currency` sur le conteneur sélectionné à l'ouverture et au chargement asynchrone.
- **Fichier de test ajouté :** `src/tests/unit/cash/InternalTransferDialogRecovery.test.ts` (`7` tests unitaires).
- **Validations exécutées :**
  - `npx vitest run src/tests/unit/cash/InternalTransferDialogRecovery.test.ts src/tests/unit/security/P024InternalTransferSecurity.test.ts src/tests/unit/security/RbacStep3MasterHeadTellerSecurity.test.ts` → **`45/45` tests PASS (`3/3` fichiers, `4.23s`)**.
  - `npx tsc --noEmit` → **vérifié PASS (`exit 0`)**.

---

## Section 5 — Plan de livraison concret (par ordre de priorité)

1. **Étape 1 (Immédiate — autorisation Git requise) :** Commit isolé et push du lot applicatif déjà validé (`9` fichiers Gate 5B-1/5B-5R + `InternalTransferDialog.tsx` + `2` fichiers de tests) pour activer immédiatement toutes les corrections en Production Vercel (les 52 index Firestore étant déjà `READY`).
2. **Étape 2 (P1-2) :** Câbler `BulkTransactionImporter.tsx` sur `POST /api/ledger/bulk-import` avec preview, idempotence, gestion d'erreurs partielle et tests ciblés.
3. **Étape 3 (P1-3) :** Borner les requêtes `PayrollService.ts` (`salary_advances`, `attendance_records`, `ledger_transactions`) sur la fenêtre de dates du cycle de paie (index `READY` déjà disponibles).
4. **Étape 4 (P2-1) :** Remplacer les `alert()` natifs restants dans l'onboarding et la planification par des toasts/retours inline non bloquants.

---

## Section 6 — État Git

| Paramètre | Valeur vérifiée |
|---|---|
| `HEAD` avant et après | `48b224bfad8e42ec7f0f47ffd7d542acadc98b36` (inchangé) |
| Branche | `main` (`HEAD == origin/main`) |
| Staging (`git diff --cached`) | `0` fichier stagé |
| Fichiers modifiés (`10` au total) | Les `9` fichiers préexistants Gate 5B-1/5B-5R (intégralement préservés) + `src/components/cash/InternalTransferDialog.tsx` |
| Fichiers ajoutés (code/tests) | `src/tests/unit/Gate5B1QueryAndDateRemediation.test.ts` (préservé) + `src/tests/unit/cash/InternalTransferDialogRecovery.test.ts` (nouveau) |
| Fichiers supprimés | `0` |
| `firestore.indexes.json` / `firestore.rules` | Strictement intacts |
| Commit / Push / Déploiement / Production | **Aucun** |
