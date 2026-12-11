# FINOPS ERP — Audit Technique & Remédiation Complète : Till Management & Teller Operations

**Statut global (Local)** : `FIXED` (Remédiation backend, UI et tests non-régression validés en local)  
**Statut Production** : `NOT_VERIFIED` (Aucune écriture en Production Firestore, aucun déploiement ni validation live Production effectués — en attente d'approbation humaine)

---

## 1. Architecture Réelle Découverte

Le module **Till Management & Teller Operations** repose sur une architecture **Server-Authoritative** (Firebase Admin SDK + Express API) avec verrouillage strict des collections Firestore :

- **Services Backend (Autorité unique)** :
  - `src/domains/cash/services/CashContainerAdminService.ts` : création/édition de caisses (`cash_tills`) et coffres (`branch_safes`), affectation de caissiers (`assignTillTeller`), ouverture de session (`openTillSession`), opérations de guichet atomiques (`postTellerCashOperation` : GL + `teller_transactions` + solde).
  - `src/domains/cash/services/TillSessionDomain.ts` & `TillSessionAdminService.ts` : clôture officielle avec comptage physique obligatoire, écriture comptable des écarts sur le compte `2910`, réouverture formelle avec motif obligatoire et séparation Maker-Checker.
  - `src/domains/cash/services/ServerInternalTransferEngine.ts` : transferts internes (`SAFE -> TILL` STT, `TILL -> SAFE` TTS, `SAFE -> SAFE` STS, `TILL -> TILL` TTT), politique B (compte `1910` / `PENDING_APPROVAL`), validation Maker-Checker, écritures GL `POSTED`, audit forensic HMAC `v2_server`, `event_outbox`.
  - `src/domains/cash/services/EmployeeCashEligibilityService.ts` : éligibilité d'affectation 1-à-1 par devise (`HTG`/`USD`), isolation multi-tenant, contrôle rôle Teller × `operational_profile === "teller"`.
  - `src/domains/cash/services/TillBalanceCalculator.ts` : calculateur pur dérivant `ledger_balance`, `pending_reserved` et `available_balance` depuis le Grand Livre et les transferts en attente.
  - `src/services/business/ServerTillProvisioningService.ts` : auto-provisionnement serveur contrôlé.
- **RBAC & Vérification Serveur** :
  - `src/domains/rbac/operationalProfilePolicy.ts` : séparation stricte des 3 profils canoniques (`vendeur`, `polyvalent`, `teller`), rejet des profils obsolètes/inconnus, blocage absolu de `MASTER_HEAD_TELLER` et de tous les rôles `TELLER` sur l'approbation/rejet de transferts.
  - `src/domains/rbac/serverEmployeeProfileVerifier.ts` : résolution autoritaire depuis Firestore `users/{uid}` et `employees`, anti-spoofing rôle/profil/succursale.
  - `src/domains/accounting/security/BackendAuthorizationService.ts` : contrôle centralisé tenant, statut actif, rôle, lecture seule `AUDITOR`.
- **Routes Express & Sécurité Firestore** :
  - `server.ts` & `src/routes/transferRoutes.ts` : endpoints `/api/cash/tills/*`, `/api/cash/safes/*`, `/api/cash/sessions/*`, `/api/cash/teller-transactions`, `/api/cash/transfers/*`, `/api/transfers/*`, `/api/attendance/*`.
  - `firestore.rules` : toutes les collections financières (`cash_tills`, `branch_safes`, `till_sessions`, `internal_transfers`, `teller_transactions`, `customer_transfers`, `cash_settlements`, `ledger_transactions`, `forensic_logs`, `idempotency_keys`) sont verrouillées en écriture client (`allow create, update, delete: if false`) — **vérifié `PASS`, non modifié**.
- **Interface Frontend** :
  - `src/components/cash/CashConsole.tsx`, `TillSessionModal.tsx`, `TellerTransactionModal.tsx`, `InternalTransferDialog.tsx`, `ApprovalQueueWidget.tsx`, `src/components/ConnectedPersonnel.tsx`, `src/components/staff/EmployeeProfileDialog.tsx`.

---

## 2. Problèmes Identifiés & Statuts

| # | Sévérité | Domaine | Constat d'Audit | Statut |
|---|----------|---------|-----------------|--------|
| 1 | **CRITICAL** | `CashContainerAdminService.openTillSession` | `OWNER` / `MANAGER` autorisés à ouvrir une caisse individuelle (`allowExecutiveRoleBypass: true`), confiance aveugle dans `body.operatorProfile`, et **auto-affectation silencieuse** (`assigned_teller_id: till.assigned_teller_id \|\| auth.uid`) transformant un `OWNER` en Teller. | `FIXED` |
| 2 | **CRITICAL** | `CashContainerAdminService.postTellerCashOperation` | Confiance dans `body.operatorProfile` client au lieu de la vérification Firestore serveur, absence d'obligation d'affectation (`assigned_teller_id` vide toléré), et absence de contrôle `pending_reserved` sur les sorties de caisse (risque de double dépense des fonds réservés). | `FIXED` |
| 3 | **CRITICAL** | `server.ts` | `transferRouter` monté uniquement sur `/api/cash/transfers` et `/api/audit`, mais **absent sur `/api/transfers`**, provoquant des réponses HTML 404 pour `CashTransferEngine`, `TransferIntakeEngine` et `TransferPayoutEngine`. | `FIXED` |
| 4 | **HIGH** | `TillBalanceCalculator.ts` & `ServerInternalTransferEngine.ts` | `computeTillLedgerBalance` n'excluait pas les écritures non-`POSTED` (`DRAFT`/`PENDING`/`VOIDED`), calculait `availableBalanceCents` depuis le cache `balance_cents` au lieu du Grand Livre, et les écritures GL de transfert interne omettaient `metadata.sourceId`/`destinationId`. | `FIXED` |
| 5 | **HIGH** | `ServerInternalTransferEngine.ts` | Un `SENIOR_TELLER` pouvait initier un transfert TTS depuis la caisse d'un autre caissier ; `approveTransfer` ne vérifiait pas le statut `OPEN` de la caisse pour TTS/STT ni le statut `ACTIVE` des coffres ; `MANAGER` n'était pas restreint à sa succursale sur `approveTransfer` et `rejectTransfer`. | `FIXED` |
| 6 | **HIGH** | `TillSessionDomain.evaluateTillReopen` | `OWNER` et `MANAGER` étaient acceptés comme demandeur (`newSession.teller_id`) lors d'une réouverture formelle, contournant la séparation `OWNER` vs `TELLER`. | `FIXED` |
| 7 | **HIGH** | `CashContainerAdminService.upsertTill`/`upsertSafe` & `EmployeeCashEligibilityService` | `upsertTill` permettait de fermer directement une caisse `OPEN` ou changer sa devise ; `upsertSafe` n'exigeait pas `branch_id` à la création ; `EmployeeCashEligibilityService` échouait ouvert si `employee.business_id` était absent et comparait les doublons par nom d'affichage (`assigned_teller_name`). | `FIXED` |
| 8 | **HIGH** | Frontend (`CashConsole`, `TillSessionModal`, `TellerTransactionModal`, `ConnectedPersonnel`) | L'UI proposait « Ouvrir une Session » et « Opérations Guichet » aux `OWNER`/`MANAGER` non affectés, utilisait le fallback `till.assigned_teller_id \|\| currentUser.id`, n'affichait pas `Réservé`/`Disponible`, et pouvait afficher des caisses assignées pour un `OWNER` dans Personnel. | `FIXED` |
| 9 | **MEDIUM** | Tests hérités client-SDK (pré-existants) | 7 anciens fichiers de tests unitaires appellent les moteurs client (`TillSessionEngine`, `TellerTransactionEngine`, `TransferPayoutEngine`, etc.) en environnement Node sans mocker `global.fetch` après la migration P0-2.3/P0-2.4 vers `/api/*`. | `PARTIAL` (hors périmètre de réécriture des anciens tests client ; couvert intégralement par les suites backend serveur) |
| 10 | **INFO** | `firestore.rules`, `operationalProfilePolicy`, `ApprovalQueueWidget`, QR Attendance | Règles Firestore Admin-only, blocage `MASTER_HEAD_TELLER` sur approbations, et étanchéité Smart Attendance QR / caisse déjà sains. | `PASS` |

---

## 3. Causes Racines

1. **Confusion entre autorité institutionnelle (`OWNER`/`MANAGER`) et rôle opérationnel de caisse (`TELLER`)** : héritage d'un contournement exécutif (`allowExecutiveRoleBypass: true`) dans `openTillSession`, d'une liste de rôles trop large dans l'UI (`CashConsole`, `TillSessionModal`, `TellerTransactionModal`) et dans `evaluateTillReopen`.
2. **Validation de profil côté client non vérifiée côté serveur** sur `openTillSession` et `postTellerCashOperation` (`body.operatorProfile` accepté sans appel à `verifyServerEmployeeOperationalProfile`).
3. **Désynchronisation des routes API** entre les moteurs clients appelant `/api/transfers/*` et `server.ts` n'exposant que `/api/cash/transfers`.
4. **Incomplétude du lien GL ↔ Transferts internes** (`metadata.sourceId`/`destinationId` absents des écritures GL et absence de déduction `pending_reserved` dans les sorties guichet).

---

## 4. Fichiers Modifiés & Créés

### Modifiés
- `server.ts`
- `src/domains/cash/services/CashContainerAdminService.ts`
- `src/domains/cash/services/ServerInternalTransferEngine.ts`
- `src/domains/cash/services/TillBalanceCalculator.ts`
- `src/domains/cash/services/EmployeeCashEligibilityService.ts`
- `src/domains/cash/services/TillSessionDomain.ts`
- `src/components/cash/CashConsole.tsx`
- `src/components/cash/TillSessionModal.tsx`
- `src/components/cash/TellerTransactionModal.tsx`
- `src/components/ConnectedPersonnel.tsx`
- `src/tests/unit/security/P023BackendCashAndSafeWrites.test.ts`
- `src/tests/unit/cash/ServerInternalTransferApiRoutes.test.ts`

### Créés
- `src/tests/unit/cash/TillManagementCompleteAuditRemediation.test.ts`
- `FINOPS_TILL_MANAGEMENT_TELLER_AUDIT_REPORT.md`

---

## 5. Corrections Appliquées

- **Séparation stricte `OWNER` vs `TELLER`** :
  - `openTillSession` et `postTellerCashOperation` n'autorisent que les rôles `TELLER` portant un `operational_profile === "teller"` vérifié côté serveur dans Firestore (`verifyServerEmployeeOperationalProfile(..., capability: "cash")`).
  - L'affectation explicite (`till.assigned_teller_id`) est désormais obligatoire (`TILL_UNASSIGNED` si vide, `TILL_ASSIGNED_TO_ANOTHER_TELLER` si autre caissier) ; toute auto-affectation silencieuse à l'ouverture a été supprimée.
  - `evaluateTillReopen` impose désormais que le demandeur (`newSession.teller_id`) soit un rôle `TELLER` avec profil `teller` valide.
  - L'UI (`CashConsole`, `TillSessionModal`, `TellerTransactionModal`, `ConnectedPersonnel`) limite l'ouverture et les opérations de guichet au caissier affecté, réserve aux superviseurs un mode « Supervision / Contrôle & Clôture » sur les caisses déjà ouvertes, et affiche `Réservé` / `Disponible`.
- **Intégrité cycle de vie & conteneurs** :
  - Blocage de la fermeture/verrouillage direct d'une caisse `OPEN` via `upsertTill` (`CANNOT_CLOSE_OPEN_TILL_DIRECTLY`), immutabilité de la devise sur caisses et coffres (`TILL_CURRENCY_IMMUTABLE`, `SAFE_CURRENCY_IMMUTABLE`), `branch_id` obligatoire à la création d'un coffre (`MISSING_BRANCH_SCOPE`), nom du caissier dérivé de la fiche employé serveur.
  - `EmployeeCashEligibilityService` échoue fermé si `business_id` manque et contrôle l'unicité 1-à-1 par devise sur les IDs canoniques (`id`, `firebase_uid`, `uid`, `userId`) en ignorant les caisses archivées/supprimées.
- **Intégrité GL, `pending_reserved` & Transferts internes** :
  - `TillBalanceCalculator` filtre strictement sur `status === "POSTED"`, réconcilie les écritures GL de transferts internes sans double comptage, et calcule `available_balance = max(0, ledger_balance - pending_reserved)`.
  - `postTellerCashOperation` vérifie les transferts sortants `PENDING_APPROVAL` en transaction et refuse toute sortie excédant le solde disponible (`INSUFFICIENT_AVAILABLE_BALANCE`).
  - `ServerInternalTransferEngine` contrôle l'appartenance de la caisse source pour les caissiers, vérifie le statut `OPEN` des caisses (STT/TTS/TTT) et `ACTIVE` des coffres, applique le périmètre succursale des `MANAGER` sur `approveTransfer`/`rejectTransfer`, et renseigne `sourceId`/`destinationId`/`tillId`/`safeId` dans `ledgerTx.metadata`.
  - Montage de `transferRouter` sur `/api/transfers` dans `server.ts`.

---

## 6. Matrice Rôles & Permissions Post-Correction

| Rôle | Superviser Caisses/Coffres | Affecter un Teller | Ouvrir / Opérer Caisse Individuelle | Clôture Supervision (Caisse OPEN) | Initier Transfert Interne | Approuver / Rejeter Transfert | Périmètre |
|---|---|---|---|---|---|---|---|
| `OWNER` | Oui | Oui | **Non** (jamais auto-affecté) | Oui | Oui | Oui (Maker-Checker) | Entreprise |
| `MANAGER` | Oui | Oui | **Non** | Oui | Oui | Oui (Maker-Checker) | **Succursale uniquement** |
| `MASTER_HEAD_TELLER` | Oui (caisses) | Oui | Uniquement si affecté (`teller`) | Oui | Oui | **Non (`FORBIDDEN_ROLE`)** | Entreprise (tills) |
| `HEAD_TELLER` | Oui (caisses) | Oui | Uniquement si affecté (`teller`) | Oui | Oui | **Non (`FORBIDDEN_ROLE`)** | **Succursale uniquement** |
| `SENIOR_TELLER` | Lecture | Non | **Uniquement sa caisse affectée (`teller`)** | Sa caisse | Oui (sa caisse source) | **Non (`FORBIDDEN_ROLE`)** | **Succursale / Caisse propre** |
| `JUNIOR_TELLER` | Lecture | Non | **Uniquement sa caisse affectée (`teller`)** | Sa caisse | Non | **Non (`FORBIDDEN_ROLE`)** | **Succursale / Caisse propre** |
| `ACCOUNTANT` | Lecture seule | Non | **Non** | Non | Non | **Non** | Entreprise (lecture/GL) |
| `AUDITOR` | Lecture seule | Non | **Non** | Non | Non | **Non** | Entreprise (audit lecture seule) |
| `EMPLOYEE` (`vendeur`/`polyvalent`) | Non | Non | **Non** (même avec pointage QR actif) | Non | Non | **Non** | Commercial uniquement |

---

## 7. Résultats des Tests & Vérifications Locales

1. **Suites ciblées Till Management, Transferts, RBAC, Profils Opérationnels & Attendance/QR Badges** (`npx vitest run --silent=true ...` sur 14 fichiers) :
   - **Statut : `PASS` — 14/14 fichiers, 172/172 tests réussis**.
2. **Suite complète Vitest (`npx vitest run --silent=true --maxWorkers=2`)** :
   - **Statut : `PARTIAL`** — 79 échecs pré-existants recensés dans les anciens tests unitaires client-SDK appelant `fetch('/api/...')` en environnement Node sans serveur HTTP/mock `fetch`. **Aucune régression introduite** dans les services backend, routes ou suites de sécurité actives.
3. **Vérification TypeScript (`lint_applet` / `tsc --noEmit`)** :
   - **Statut : `PASS`** — 0 erreur TypeScript.
4. **Compilation Production (`compile_applet` / `npm run build`)** :
   - **Statut : `PASS`** — Build réussi.
5. **Contrôle HTTP serveur local (`http://127.0.0.1:3000/api/health`)** :
   - **Statut : `NOT_VERIFIED`** — Expiration du délai de synchronisation du conteneur lors de l'appel `curl` / `restart_dev_server` après le build. La résolution HTTP JSON des routes `/api/cash/transfers/internal/request` et `/api/transfers/internal/request` (401 JSON sans fallback HTML) a été vérifiée via serveur Express réel dans Vitest (`PASS`).

---

## 8. Risques Résiduels

- **Données historiques Firestore éventuelles** : Si des documents `cash_tills` existants en Production ont précédemment été auto-affectés à un `OWNER` avant ce correctif, un nettoyage administratif (réaffectation vers un caissier éligible) sera nécessaire avant ouverture.
- **Tests hérités client-SDK** : 7 anciennes suites unitaires reposant sur des appels client directs avant migration P0-2.3/P0-2.4 restent à migrer vers un mock `fetch` ou vers les moteurs serveur.
- **Réservation de fonds multi-demandes simultanées** : `postTellerCashOperation` bloque désormais la double dépense des fonds réservés en `PENDING_APPROVAL` ; `ServerInternalTransferEngine.approveTransfer` revalide toujours le solde réel en transaction atomique (Politique B).

---

## 9. Statut de Validation Production

- **Production** : **`NOT_VERIFIED`** — Les tests et compilations ci-dessus ont été exécutés uniquement en local. Aucune modification n'a été poussée, aucune règle Firestore n'a été déployée, et aucun test E2E n'a été exécuté sur l'environnement Production.
- **Stop Gate** : En attente de votre validation explicite avant tout commit, push ou déploiement en Production.
