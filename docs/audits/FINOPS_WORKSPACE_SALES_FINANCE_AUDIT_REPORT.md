# FINOPS ERP — AUDIT FONCTIONNEL END-TO-END DE L'ONGLET « VENTES & FINANCES » (`/workspace`)

**Mode d'audit :** READ-ONLY STRICT (aucune modification du code source, des règles Firestore, des index, ni des données de production).  
**Date d'audit :** 2026-12-15  
**Périmètre exclusif :** Route `/workspace` $\rightarrow$ `MyWorkspace` $\rightarrow$ Onglet **« Ventes & Finances »** (`MySalesAndExpensesSection`) et sa chaîne complète (UI $\rightarrow$ Hooks/Services $\rightarrow$ Repositories $\rightarrow$ API Express $\rightarrow$ Règles & Index Firestore).

---

## 1. ÉTAT DU DÉPÔT AUDITÉ

- **Contrôle de version Git :** Absence de dépôt `.git` dans le workspace `/app/applet` (`git rev-parse HEAD` $\rightarrow$ `fatal: not a git repository (or any of the parent directories): .git`). Aucun commit SHA n'est donc disponible.
- **Configuration applicative (`package.json`) :**
  - Runtime/Build : React `^19.0.1`, React Router `^7.15.1`, TypeScript `~5.8.2`, Vite `^6.2.3`, Vitest `^4.1.10`.
  - Backend : Express `^4.21.2`, `firebase-admin ^13.10.0`, `firebase ^12.19.0`, `zod ^4.4.3`.
- **Configuration Firebase (`firebase-applet-config.json`) :**
  - `projectId`: `finopsht`
  - `firestoreDatabaseId`: `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`
- **Sécurité & Indexation Firestore :** `firestore.rules` (2396 lignes) et `firestore.indexes.json` (445 lignes).
- **Méthode d'audit :** Analyse statique intégrale de la chaîne d'exécution + exécution ciblée de 16 suites unitaires Vitest existantes (173 tests exécutés en lecture seule, sans écriture en base réelle ni mutation de code). Les parcours UI interactifs dans un navigateur réel et contre un émulateur Firestore actif n'ayant pas été exécutés dans cette passe, les scénarios E2E runtime sont marqués `NOT VERIFIED` ou `FAIL (statique prouvé)` selon les preuves directes dans le code.

---

## 2. CARTOGRAPHIE COMPLÈTE DE L'ONGLET « VENTES & FINANCES »

### 2.1 Routage et accès à `/workspace`
1. `src/App.tsx:1-18` $\rightarrow$ monte `<AppRouter />`.
2. `src/routes/AppRouter.tsx` $\rightarrow$ définit la route `/workspace` protégée par `ProtectedRoute` (`src/navigation/RouteGuards.tsx`).
3. `src/services/auth/routeResolver.ts` & `src/components/dashboard/hooks/useNavigation.ts` $\rightarrow$ résolvent le module `employeespace` vers `/workspace` (route par défaut pour `EMPLOYEE` et `SUPERVISOR`, accessible également aux rôles ayant `employeespace: true` dans `DEFAULT_SYSTEM_ROLE_MODULE_MATRIX` : `OWNER`, `ADMIN`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `TELLER`s).
4. `src/components/DashboardShell.tsx` $\rightarrow$ injecte le contexte `BusinessContext` (`employees`, `transactions`, `attendanceRecords`, `payrollRecords`, `payrollInputsSnapshots`, `employeeContracts`, `departments`, `branches`) vers `<MyWorkspace />`.

### 2.2 Arborescence UI & État dans `/workspace`
- **Conteneur parent (`src/pages/employee/MyWorkspace.tsx`, 1329 lignes) :**
  - Onglet `"sales"` (libellé UI `"Ventes & Finances"`).
  - Résout `resolvedEmployee` (lignes 240–286 : priorité à l'utilisateur connecté ; si `OWNER`/`MANAGER` sans fiche employé liée, synthétise un profil `id = identityEmpId || curUid || "emp_owner_self"`).
  - **Souscription Firestore #1 (`MyWorkspace.tsx:289-337`) :** Pour `effectiveRole === "EMPLOYEE"` ou si `transactions.length === 0`, exécute `tenantQuery(collection(db, "ledger_transactions"), bizId, limit(300))` via `realtimeManager.subscribe("workspace_ledger_tx:...", ...)`.
  - Fusionne (`combinedTransactions`, lignes 339–351) `liveEmployeeTransactions` + prop `transactions` + état local `sessionTransactions` (`onAddTransactionSim`).
  - Passe à `<MySalesAndExpensesSection />` (`MyWorkspace.tsx:1203-1216`) : `employee`, `contract`, `transactions={combinedTransactions}`, `attendanceRecords`, `payrollRecords`, `payrollInputsSnapshots`, `deptName`, `branchName`, `onAddTransactionSim`. **(À noter : la prop `payrollCycles` n'est PAS passée par `MyWorkspace.tsx`.)**

- **Composant cible (`src/pages/employee/components/MySalesAndExpensesSection.tsx`, 993 lignes) :**
  - **Souscription Firestore #2 (`MySalesAndExpensesSection.tsx:107-137`) :** Exécute une **seconde** requête identique `tenantQuery(collection(db, "ledger_transactions"), businessId, limit(300))` via `realtimeManager.subscribe("ledger_transactions:" + businessId, ...)`.
  - **Contrôles d'en-tête & Actions (`lines 433-460`) :**
    - Bouton **« + Saisir une Vente »** (visible uniquement si `canRecordCommercialSales(employee.role, profileInputForCheck, { allowLegacyBarberAlias: true }).allowed` ; ouvre `isSaleModalOpen`).
    - Bouton **« + Note de Frais »** (affiché **sans aucune vérification de rôle ni de profil**, même pour `AUDITOR`, `TELLER`, ou `EMPLOYEE` sans profil ; ouvre `isExpenseModalOpen`).
  - **Modale 1 — Saisie d'une Vente (`lines 768-899`) :**
    - Champs : `saleCategory` (`"Vente Produit"` / `"Prestation Service"` — contrainte selon `canRecordCommercialSales` / `canRecordCommercialServices`), `saleDescription` (texte libre), `saleAmount` (nombre), `salePaymentMethod` (`CASH`, `MONCASH`, `NATCASH`, `BANK`, `CARD`).
    - Soumission : `handleSaveSale` (`lines 310-358`).
  - **Modale 2 — Note de Frais (`lines 902-989`) :**
    - Champs : `expenseCategory` (`"Transport"`, `"Fournitures"`, `"Repas"`, `"Autre"`), `expenseDescription`, `expenseAmount`.
    - Soumission : `handleSaveExpense` (`lines 360-405`).
  - **Cartes KPIs & Projection Paie (`lines 462-650`) :**
    - 4 cartes KPIs : *Ventes Réalisées (Total)*, *Commissions Estimées*, *Notes de Frais*, *Simulation Salaire Net (Live)*.
    - Section *Détail du Calcul de Paie en Temps Réel* (6 vignettes : Salaire de Base, Commissions, Primes de Présence, Frais Approuvés, ONA 6%, OFATMA 2% — *les Avances déduites du net n'y ont aucune vignette*).
  - **Filtres & Tableau d'historique (`lines 652-765`) :**
    - Recherche texte (`searchQuery` sur `description`, `category`, `id`) et filtre par type (`typeFilter` : `ALL`, `INCOME`, `EXPENSE`, `ADVANCE`).
    - Tableau à 7 colonnes : Date & Réf, Type, Catégorie, Description, Montant, Commission, Statut. Aucune action ligne (ni détail, ni modification, ni annulation, ni reçu).

### 2.3 Chaîne complète UI $\rightarrow$ Services $\rightarrow$ Backend $\rightarrow$ Firestore
```
MySalesAndExpensesSection.tsx (handleSaveSale / handleSaveExpense)
  ├─> CommissionEngine.resolveCommissionRate(employee, contract) [sans date de tx]
  ├─> operationalProfilePolicy.ts (UI uniquement : vendeur / polyvalent / barber)
  └─> LedgerRepository.save(newTx)  [src/repositories/LedgerRepository.ts:313-342]
        ├─> toServerLedgerIntentPayload(tx) [lignes 41-61 : SUPPRIME payment_method, commission, commission_claimed, status, employee_email]
        └─> safeFetchJson("/api/ledger/entries", POST) [src/utils/safeFetch.ts:93]
              └─> server.ts:2789 (POST /api/ledger/entries)
                    ├─> authenticateToken [src/modules/workflow/approval/serverAuthMiddleware.ts:353]
                    └─> LedgerAdminService.createLedgerEntry [src/domains/accounting/services/LedgerAdminService.ts:138]
                          ├─> BackendAuthorizationService.authorize({ operation: "LEDGER_WRITE" })
                          │     └─> LEDGER_WRITE_ROLES = { SUPER_ADMIN, OWNER, ADMIN, OWNER_ADMIN, MANAGER, ACCOUNTANT }
                          │     └─> BLOQUE EMPLOYEE, SUPERVISOR, TELLER avec HTTP 403 FORBIDDEN_ROLE !
                          ├─> AccountingValidator.validateAndBuildOfficialEntry [force status="POSTED", isImmutable=true]
                          ├─> Transaction Atomique Firestore Admin :
                          │     ├─ idempotency_keys/{key}
                          │     ├─ ledger_reference_locks/{biz}_{type}_{ref}
                          │     ├─ ledger_transactions/{tx_gl_...}
                          │     └─ forensic_audit_vault/{audit_...}
                          └─> Règles Firestore client (firestore.rules:1414-1418) :
                                ledger_transactions : allow get, list if isTenantScoped(resource) ; allow create, update, delete: if false
```

### 2.4 Index Firestore (`firestore.indexes.json`)
- Des index composites existent pour `ledger_transactions` sur `(business_id, date)`, `(business_id, branch_id, date)`, `(business_id, status, date)`, etc.
- **Aucun index composite** n'existe pour `(business_id, employeeId, date)` ni `(business_id, employee_id, date)` parce que le frontend n'envoie aucune clause `where("employeeId", "==", ...)` dans `MyWorkspace` / `MySalesAndExpensesSection`.

---

## 3. INVENTAIRE EXHAUSTIF DES FONCTIONNALITÉS

| Statut | Fonctionnalité | Preuve code / Observation |
| :--- | :--- | :--- |
| **INEXISTANT** | Sélection de produits / services depuis un catalogue | `MySalesAndExpensesSection.tsx:786-825` : uniquement 2 catégories codées en dur et un champ texte libre `saleDescription`. |
| **INEXISTANT** | Lignes de vente multiples, quantité, prix unitaire, remises | Modale limitée à un seul montant forfaitaire `saleAmount` (`lines 828-843`). |
| **INEXISTANT** | Choix du client / lien CRM / génération de reçu ou facture | Aucune référence à `client_id`, `customer`, `invoices` ou PDF. |
| **INEXISTANT** | Sélecteur de devise `HTG` / `USD` sur vente ou note de frais | `currency: "HTG"` codé en dur (`lines 334, 384`) ; aucun champ devise ni taux de change. |
| **INEXISTANT** | Sélecteur de date de transaction | `date: new Date().toISOString().split("T")[0]` codé en dur (`lines 330, 382`). |
| **INEXISTANT** | Détail, modification ou annulation/extourne d'une vente depuis `/workspace` | Tableau purement passif (`lines 714-759`) ; aucune route d'annulation côté collaborateur. |
| **INEXISTANT** | Lien avec une caisse / session de caisse (`cash_tills` / `teller_transactions`) ou suivi d'encaissement partiel | Aucun appel à `TillSessionEngine` / `TellerTransactionEngine` ; toutes les ventes débitent `"1010"` (Banque). |
| **INEXISTANT** | Filtres par période (plage de dates), devise, succursale, mode de paiement ou statut | Uniquement `searchQuery` + `typeFilter` (`lines 660-687`). |
| **INEXISTANT** | Protection anti-double soumission / état `isSubmitting` sur les formulaires | Boutons `"Enregistrer la Vente"` et `"Soumettre la Note"` (`lines 889-896, 980-987`) sans `disabled={isSubmitting}`. |
| **INCOMPLET** | Enregistrement d'une vente (`handleSaveSale`) | L'UI l'autorise pour `EMPLOYEE` (`vendeur`/`polyvalent`), mais le backend `POST /api/ledger/entries` rejette systématiquement en **403 `FORBIDDEN_ROLE`**. Pour `OWNER`/`MANAGER`, le mode de paiement et la commission sont silencieusement perdus lors de l'envoi. |
| **INCOMPLET** | Soumission d'une note de frais (`handleSaveExpense`) | Prétend soumettre pour validation RH (`status: "PENDING"`), mais `LedgerRepository` retire `status`, le backend force `status: "POSTED"` (ou renvoie 403 pour `EMPLOYEE`), et le bouton n'est protégé par aucun contrôle RBAC. |
| **INCOMPLET** | Calcul des KPIs financiers & simulation de paie live | Mélange HTG et USD 1:1, inclut les écritures `REVERSED`/`CANCELLED`/`PENDING`, ignore `payrollCycles`, fausse la détection de quinzaine clôturée, ignore les taux historiques de commission et les paramètres fiscaux/salaire du tenant. |
| **INCOMPLET** | Lecture temps réel des transactions du collaborateur | `MyWorkspace.tsx:302` contourne `SubscriptionAccessControl` via la clé `"workspace_ledger_tx:..."` et télécharge jusqu'à 300 écritures **non filtrées et non triées** de tout le tenant ; `MySalesAndExpensesSection.tsx:112` ouvre un second listener `"ledger_transactions:..."` qui est **bloqué** par `SubscriptionAccessControl` pour `EMPLOYEE`, `SUPERVISOR` et `TELLER`. |
| **INCOMPLET** | Gestion d'erreurs & états UX (loading/empty/error) | Aucun indicateur de chargement propre à l'onglet ; en cas d'échec, `handleFirestoreError` sérialise un JSON technique brut dans `toast.error(...)`. |
| **FONCTIONNEL** | Moteur pur de politique de profil opérationnel (`operationalProfilePolicy.ts`) | Règles unitaires bien structurées et testées (28 + 20 tests PASS) pour distinguer `vendeur`, `polyvalent`, `teller`, `barber` (legacy) et rejeter les profils inconnus (fail-closed) — mais **uniquement utilisé côté UI**. |
| **FONCTIONNEL** | Filtrage client basique de la liste affichée (`searchQuery` + `typeFilter`) | Fonctionne correctement en mémoire sur les transactions déjà chargées (`MySalesAndExpensesSection.tsx:293-308`). |
| **FONCTIONNEL** | Validation comptable backend (`LedgerAdminService` + `AccountingValidator`) pour rôles privilégiés | Idempotence, unicité de `businessReference`, partie double et journal d'audit forensique fonctionnent côté serveur pour `OWNER`/`ADMIN`/`MANAGER`/`ACCOUNTANT` (hors pertes de champs du mapper client). |

---

## 4. AUDIT DU MODULE VENTES & DES 7 RÈGLES MÉTIER

### 4.1 Parcours constaté
1. Un collaborateur `EMPLOYEE` avec `operational_profile: "vendeur"` ouvre `/workspace` $\rightarrow$ onglet **Ventes & Finances**.
2. `canRecordCommercialSales("EMPLOYEE", "vendeur")` retourne `allowed: true` (`operationalProfilePolicy.ts:629-650`). Le bouton **« + Saisir une Vente »** s'affiche (`MySalesAndExpensesSection.tsx:440`).
3. Il saisit description, montant, catégorie, mode de paiement (`CASH`, `MONCASH`, `NATCASH`, `BANK`, `CARD`) et valide.
4. `handleSaveSale` (`lines 310-358`) :
   - Calcule `date = new Date().toISOString().split("T")[0]` (date UTC : après 19h00/20h00 heure d'Haïti, bascule au lendemain).
   - Fixe `currency: "HTG"`, `debit_account: "1010"`, `credit_account: "4000"`, `status: "POSTED"`.
   - Appelle `await LedgerRepository.save(newTx)` (`LedgerRepository.ts:313`).
   - `LedgerRepository.save` appelle `POST /api/ledger/entries` (`LedgerRepository.ts:331`).
   - `LedgerAdminService.createLedgerEntry` (`LedgerAdminService.ts:209`) appelle `BackendAuthorizationService.authorize({ operation: "LEDGER_WRITE", ... })`.
   - `BackendAuthorizationService.ts:56-63` n'autorise que `SUPER_ADMIN`, `OWNER`, `ADMIN`, `OWNER_ADMIN`, `MANAGER`, `ACCOUNTANT`.
   - **Résultat réel : HTTP 403 `FORBIDDEN_ROLE`** (`"Le rôle [EMPLOYEE] n'est pas autorisé à créer une écriture comptable."`).
   - `LedgerRepository.ts:338` passe l'erreur à `handleFirestoreError` (`src/lib/firebase.ts:334`) qui rejette avec une chaîne JSON technique (`{"error":..., "authInfo":...}`), affichée telle quelle dans `toast.error`.

### 4.2 Vérification des 7 règles métier
| Règle métier | Verdict | Analyse factuelle |
| :--- | :---: | :--- |
| **1. Rattachement au bon tenant** | **PARTIAL** | Côté serveur (`LedgerAdminService.ts:154-166`), le `business_id` est résolu depuis `req.user` (`authenticateToken`) et toute divergence avec `body.businessId` est rejetée (`TENANT_ISOLATION_VIOLATION`). Côté UI (`MySalesAndExpensesSection.tsx:320, 372`), si `employee.business_id` manque, le composant injecte `"BIZ_DEFAULT"` (majuscules), alors que `LedgerRepository.save` ne bloque que `"biz_default"` en minuscules (`LedgerRepository.ts:316`). |
| **2. Non-usurpation de l'identité du vendeur** | **FAIL** | L'UI prend `employee.id` et `employee.name`. Mais côté serveur, `LedgerAdminService.ts:174-182` copie `body.employeeId` et `body.employeeName` **sans aucune vérification** que le document employé existe dans le tenant ni que l'appelant correspond à cet `employeeId`. Un appelant autorisé sur `/api/ledger/entries` peut attribuer une vente à n'importe quel ID arbitraire. De plus, `LedgerRepository.ts:41-61` omet `employee_email` dans le payload. |
| **3. Correspondance total = lignes de vente** | **FAIL** | Absence totale de structure de lignes de vente (quantité, prix unitaire, remise, taxes). Seul un montant global `saleAmount` est saisi et converti via `Math.round(amount * 100)`. |
| **4. Séparation stricte HTG / USD sans addition directe** | **FAIL** | La modale impose `HTG`, mais le tableau et les KPIs (`MySalesAndExpensesSection.tsx:251-273, 539-648, 740`) additionnent directement `t.amount` pour toutes les transactions du collaborateur quelles que soient leurs devises (`HTG` + `USD` additionnés 1:1) et affichent `"HTG"` en dur. |
| **5. Anti-double enregistrement** | **PARTIAL** | Côté backend, `LedgerAdminService` protège l'idempotence via `Idempotency-Key` et un verrou atomique sur `businessReference`. Mais côté UI : (a) l'id est régénéré à chaque clic (`TX-SALE-${Date.now()}-${random}`), (b) les boutons ne sont pas désactivés pendant le `await`, permettant un double clic créant 2 ventes distinctes, et (c) pour `OWNER`/`MANAGER`, `onAddTransactionSim(newTx)` ajoute un doublon local `TX-SALE-...` en plus du document serveur `tx_gl_...` reçu par `onSnapshot`. |
| **6. Cohérence des calculs (statuts annulés/rejetés/en attente)** | **FAIL** | `mySales`, `myExpenses`, `myAdvances` (`MySalesAndExpensesSection.tsx:231-249`) ne filtrent PAS `t.status`! Toute écriture `REVERSED`, `CANCELLED`, `VOID`, `REJECTED` ou `PENDING` reste comptée dans le total des ventes, des commissions, des frais et des avances. (À l'opposé, `SalesAggregator.ts:76` exige `POSTED`). |
| **7. Cohérence UI / Backend / Firestore** | **FAIL** | Rupture totale de bout en bout : l'UI autorise `EMPLOYEE` (`vendeur`/`polyvalent`) à saisir une vente, le backend lui renvoie 403 ; l'UI laisse choisir `payment_method` et calcule `commission`, `LedgerRepository` les supprime du JSON envoyé ; l'UI prétend envoyer une note de frais `PENDING`, le backend impose `POSTED`. |

---

## 5. AUDIT DU MODULE FINANCES (DISTINCTIONS COMPTABLES & CALCULS)

### 5.1 Distinction obligatoire : Chiffre d'affaires vs Ventes enregistrées vs Encaissements vs Solde de caisse
| Concept financier | État dans `/workspace` | Constat technique précis |
| :--- | :---: | :--- |
| **Chiffre d'affaires (Revenue / Accrual)** | **CONFONDU / INEXACT** | `MySalesAndExpensesSection.tsx:232` identifie les ventes par `t.type === "INCOME" || category === "REVENUE" || "SALES" || "VENTES"`, sans filtrer le statut `POSTED` ni exclure les `REVERSED`/avoirs, et sans conversion multi-devises. |
| **Ventes enregistrées (Commerciales)** | **INCOMPLET** | Aucune entité commerciale dédiée (ni devis, ni facture, ni lignes, ni client) ; une vente génère directement une écriture GL `INCOME` avec `debit_account: "1010"` (Banque), même pour un paiement en espèces (`CASH`). |
| **Encaissements (Collections)** | **ABSENT / PERDU** | Le champ `salePaymentMethod` (`CASH`, `MONCASH`, `NATCASH`, `BANK`, `CARD`) est collecté dans la modale (`line 846`) puis **silencieusement supprimé** par `toServerLedgerIntentPayload` (`LedgerRepository.ts:41-61`). Aucun suivi d'encaissement partiel ou différé (créances client `1200`). |
| **Solde de caisse (Cash Till Balance)** | **DÉCONNECTÉ** | Le module Caisses (`cash_tills`, `till_sessions`, `teller_transactions`, `TillBalanceCalculator`) est totalement absent de `/workspace`. Un `EMPLOYEE` (`vendeur`) ne peut pas ouvrir de caisse (`operationalProfilePolicy.ts`), mais l'UI lui fait choisir `"Espèces (Cash)"` tout en créditant le compte `"1010"` (Banque) sans mouvement de caisse ni bordereau. |

### 5.2 Anomalies financières critiques dans `MySalesAndExpensesSection.tsx`
1. **Détection de quinzaine clôturée (`getClosedPayrollInfo`, lignes 162-228) :**
   - Statuts vérifiés : uniquement `PAID`, `LOCKED`, `CLOSED` — omet `SEALED`, `COMPLETED`, `POSTED`.
   - `payrollCycles` prop jamais utilisée efficacement car `MyWorkspace.tsx:1203-1216` ne la transmet pas.
   - **Bug logique majeur (`line 221`) :** `if (isSameMonth && dayOfMonth <= 15) return { isClosed: true, ... }` $\rightarrow$ dès que la 2e quinzaine d'un mois est clôturée, toute transaction du 1er au 15 du même mois est marquée clôturée même si la 1re quinzaine ne l'était pas !
2. **Projection de paie en temps réel (`lines 276-288, 618-648`) :**
   - Divise `baseSalary` par `2` en dur et applique `0.06` (ONA) et `0.02` (OFATMA) en dur, ignorant la périodicité réelle (`MONTHLY`/`WEEKLY`/`DAILY`), `TaxPolicyEngine`, `businessSettings` et `employeeContracts` (si `employee.baseSalary` est renseigné).
   - `projectedNetPay` soustrait `totalAdvances` (`line 287`), mais la grille à 6 cartes (`lines 618-648`) n'affiche aucune carte pour les avances déduites $\rightarrow$ la somme visible des cartes ne correspond pas au net affiché (`totalGross - taxes != projectedNetPay`).
3. **Commissions (`lines 256-267`) :**
   - Appelle `CommissionEngine.resolveCommissionRate(employee, contract)` **sans passer la date de transaction** (contrairement à `EmployeeSalesSummaryService.ts:92`), cassant la rétroactivité des taux historiques de contrat.
   - Si `resolveCommissionRate` retourne `null` (contrat/taux non défini, `CommissionEngine.ts:130`), le comportement reste fragile face aux plans hiérarchiques et diverge du calcul officiel de `EmployeeSalesSummaryService`.
4. **Notes de frais (`handleSaveExpense`, lignes 360-405) :**
   - Annonce à l'utilisateur une soumission en attente RH (`status: "PENDING"`), alors que `AccountingValidator.ts:318` force tout écrit `POST /api/ledger/entries` à `status: "POSTED"` et `isImmutable: true` (et pour `EMPLOYEE`, le serveur rejette en 403).

---

## 6. AUDIT DES PERMISSIONS & PROFILS OPÉRATIONNELS

### 6.1 Matrice des profils et rôles
Source autoritaire : `src/domains/rbac/operationalProfilePolicy.ts` (673 lignes) + `src/domains/accounting/security/BackendAuthorizationService.ts` + `src/services/security/SubscriptionAccessControl.ts` + `firestore.rules`.

| Rôle Tenant | Profil Opérationnel | UI Bouton Vente | UI Bouton Note Frais | Lecture Firestore (`MyWorkspace` vs `Section`) | Écriture Backend `POST /api/ledger/entries` | Verdict |
| :--- | :--- | :---: | :---: | :--- | :---: | :---: |
| `EMPLOYEE` | `vendeur` | **Autorisé** | **Autorisé (sans check)** | `MyWorkspace` lit 300 docs du tenant (contournement clé) ; `Section` **BLOQUÉE** par `SubscriptionAccessControl` | **403 `FORBIDDEN_ROLE`** | **FAIL** |
| `EMPLOYEE` | `polyvalent` | **Autorisé** (Vente + Service) | **Autorisé (sans check)** | Idem ci-dessus | **403 `FORBIDDEN_ROLE`** | **FAIL** |
| `EMPLOYEE` | `barber` (legacy) | **Autorisé** (Service) | **Autorisé (sans check)** | Idem ci-dessus | **403 `FORBIDDEN_ROLE`** | **FAIL** |
| `EMPLOYEE` | absent / inconnu | **Refusé** (fail-closed) | **Autorisé (FAILLE UI)** | Idem ci-dessus | **403 `FORBIDDEN_ROLE`** | **PARTIAL** |
| `TELLER` / `HEAD_TELLER` / etc. | `teller` | **Refusé** (fail-closed) | **Autorisé (FAILLE UI)** | `MyWorkspace` lit si `transactions=[]` ; `Section` **BLOQUÉE** | **403 `FORBIDDEN_ROLE`** | **PARTIAL** |
| `AUDITOR` | quelconque | **Refusé** | **Autorisé (FAILLE UI)** | Autorisé (tenant entier) | **403 `FORBIDDEN_ROLE`** | **PARTIAL** |
| `OWNER` / `MANAGER` / `ACCOUNTANT` | quelconque (sans vérif profil) | **Refusé** (si profil absent sur `resolvedEmployee`) | **Autorisé** | Autorisé (tenant entier, 2 listeners) | **201 Created** (sans vérif `employeeId` ni `operational_profile`) | **PARTIAL** |

### 6.2 Failles de sécurité & parité identifiées
1. **Absence de parité client / serveur sur `operational_profile` :** `BackendAuthorizationService.ts` et `LedgerAdminService.ts` ignorent totalement `operational_profile` (`vendeur`, `polyvalent`, `teller`). À l'inverse, `LEDGER_WRITE_ROLES` bloque complètement `EMPLOYEE`, rendant la fonctionnalité de vente inutilisable pour sa cible principale.
2. **Contournement involontaire de `SubscriptionAccessControl` :**
   - `SubscriptionAccessControl.ts:17` restreint la collection `ledger_transactions` à `accounting.view` / `["SUPER_ADMIN", "OWNER", "ADMIN", "CFO", "DIRECTOR", "MANAGER", "ACCOUNTANT"]`.
   - `MySalesAndExpensesSection.tsx:112` utilise la clé `"ledger_transactions:${businessId}"` $\rightarrow$ **bloqué** pour `EMPLOYEE`/`SUPERVISOR`/`TELLER`.
   - `MyWorkspace.tsx:302` utilise la clé `"workspace_ledger_tx:${bizId}:${emp.id}"` $\rightarrow$ non reconnue dans `COLLECTION_PERMISSIONS`, donc **autorisée par défaut** pour tout rôle !
3. **Absence d'isolation inter-collaborateurs sur `ledger_transactions` (`firestore.rules:1414-1418`) :**
   - Tout utilisateur authentifié du tenant (`EMPLOYEE`, `TELLER`, etc.) a `allow get, list: if isAuthenticated() && (isSuperAdmin() || isTenantScoped(getBusinessId(resource.data)))`.
   - Un collaborateur malveillant peut lire **toutes** les écritures comptables du tenant (salaires, ventes des collègues, soldes bancaires) via le SDK Firestore client, et les deux listeners `/workspace` téléchargent eux-mêmes 300 écritures globales sans clause `where("employeeId", "==", ...)`.

---

## 7. AUDIT INTÉGRITÉ DES DONNÉES

1. **Perte silencieuse de champs entre UI et Firestore (`LedgerRepository.ts:41-61`) :** `toServerLedgerIntentPayload` ne transmet ni `payment_method`, ni `commission`, ni `commission_claimed`, ni `employee_email`. Une vente enregistrée via API perd son mode de paiement choisi dans la modale.
2. **Double écriture visuelle (état fantôme) :** Pour les rôles autorisés (`OWNER`/`MANAGER`), `handleSaveSale` appelle `LedgerRepository.save(newTx)` (qui crée un doc Firestore avec ID serveur `tx_gl_...`) puis `onAddTransactionSim(newTx)` qui insère un objet local avec ID client `TX-SALE-...`. `combinedTransactions` (`MyWorkspace.tsx:339-351`) déduplique par `t.id` $\rightarrow$ **affichage en double** jusqu'au rechargement de la page.
3. **Troncature silencieuse par `limit(300)` sans `orderBy` :** `MyWorkspace.tsx:299` et `MySalesAndExpensesSection.tsx:112` exécutent `tenantQuery(collection(db, "ledger_transactions"), bizId, limit(300))` **sans `where("employeeId", ...)` ni `orderBy("date", "desc")`**. Dans une entreprise dépassant 300 écritures comptables, les ventes d'un collaborateur disparaissent arbitrairement de son espace et de sa projection de paie.
4. **Identifiants de repli dangereux (`"BIZ_DEFAULT"`, `"BRANCH_DEFAULT"`, `"DEPT_DEFAULT"`) :** `MySalesAndExpensesSection.tsx:320-322` et `372-374` injectent des constantes factices si le profil employé est incomplet ; `"BIZ_DEFAULT"` échappe au garde-fou minuscule `=== "biz_default"` de `LedgerRepository.ts:316` et n'est rejeté que côté serveur.
5. **Date UTC vs date métier locale :** `new Date().toISOString().split("T")[0]` (`lines 330, 382`) décale les saisies effectuées le soir en Haïti (UTC-5/UTC-4) sur la journée du lendemain ; présence d'un repli codé en dur `"2026-08-24"` à la ligne 717.

---

## 8. MATRICE DE TESTS (18 SCÉNARIOS) & TESTS AUTOMATISÉS EXÉCUTÉS

### 8.1 Suites automatisées Vitest exécutées (preuves réelles)
Commande 1 (`--maxWorkers=1`) : **10 fichiers / 87 tests PASS** (13.35s) ; Commande 2 (`--maxWorkers=1`) : **6 fichiers / 86 tests PASS** (9.50s) — Total : **16 fichiers / 173 tests PASS, 0 FAIL**.

| Fichier de test exécuté | Résultat | Ce qu'il prouve / Ce qu'il ne couvre PAS pour `/workspace` |
| :--- | :---: | :--- |
| `src/tests/unit/cash/OperationalProfileWorkflow.test.ts` | **PASS (28/28)** | Couvre la politique pure `operationalProfilePolicy` (`vendeur`, `polyvalent`, `teller`, `barber`). Aucun test UI ou API. |
| `src/tests/unit/security/RbacStep4OperationalProfileEnforcement.test.ts` | **PASS (20/20)** | Couvre `canRecordCommercialSales` / `canOperateCashTill` en fonction pure. Ne teste pas `BackendAuthorizationService`. |
| `src/tests/unit/security/P021BackendLedgerWrites.test.ts` | **PASS (5/5)** | Prouve que `LedgerAdminService` valide `OWNER`/`AUDITOR`/idempotence/double-entry avec Firestore mocké. **Ne teste jamais le rôle `EMPLOYEE` (`vendeur`) sur `/api/ledger/entries`!** |
| `src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | **PASS (5/5)** | Analyse statique de `firestore.rules` (bloque écriture client sur `ledger_transactions`). Ne vérifie pas l'isolation de lecture par `employeeId`. |
| `src/tests/unit/security/P028FinalRBACIntegrity.test.ts` | **PASS (5/5)** | Vérifie la matrice de permissions RBAC générale. |
| `src/tests/unit/security/P029RemainingLedgerClientWrites.test.ts` | **PASS (6/6)** | Confirme la migration des écritures vers `POST /api/ledger/entries`. |
| `src/tests/unit/employee/MetricsCardsWorkspaceSync.test.tsx` | **PASS (6/6)** | Teste uniquement les cartes 1 (Présence) & 2 (Compensation) de `MyWorkspace`, pas l'onglet `sales` (`MySalesAndExpensesSection`). |
| `src/services/workforce/__tests__/EmployeeSalesSummaryService.test.ts` | **PASS (3/3)** | Teste les commissions historiques sur `EmployeeSalesSummaryService`, pas l'appel sans date dans `MySalesAndExpensesSection`. |
| `src/tests/unit/LedgerReversal.test.ts` | **PASS (6/6)** | Teste la logique d'extourne GL et d'invalidation de cache. |
| `src/tests/unit/AccountingEngine.test.ts` | **PASS (3/3)** | Teste `AccountingEngine`, non utilisé pour la saisie `/workspace`. |
| `src/tests/unit/Phase18ControlledAuthorizationHardening.test.ts` | **PASS (18/18)** | Durcissement `PermissionService` / `AccessResolver`. |
| `src/tests/unit/PermissionService.test.ts` | **PASS (12/12)** | Confirmé : `EMPLOYEE` n'a pas `accounting.view` ni `ledger.view`. |
| `src/tests/unit/Phase21FirestoreRulesHardening.test.ts` | **PASS (3/3)** | Règles Firestore générales de tenant. |

*(Remarque : `src/tests/emulator/firestoreRules.test.ts` n'a pas été exécuté faute de serveur émulateur démarré en mode read-only.)*

### 8.2 Matrice fonctionnelle end-to-end (18 scénarios)

| # | Scénario | Rôle / Profil testé | Résultat attendu | Statut Audit | Preuve / Cause |
| :---: | :--- | :--- | :--- | :---: | :--- |
| 1 | Affichage onglet « Ventes & Finances » | `EMPLOYEE` / `vendeur` | Affiche KPIs, bouton vente et historique perso | **FAIL** | `MySalesAndExpensesSection` bloqué par `SubscriptionAccessControl`; `MyWorkspace` lit 300 docs non filtrés du tenant. |
| 2 | Création vente produit (HTG, Cash) | `EMPLOYEE` / `vendeur` | Vente persistée en base, visible dans l'historique | **FAIL** | `POST /api/ledger/entries` rejette `EMPLOYEE` en **403 `FORBIDDEN_ROLE`** (`BackendAuthorizationService.ts:56-63`). |
| 3 | Création prestation de service | `EMPLOYEE` / `vendeur` | Interdite (`vendeur` = produits seuls) | **PASS (UI) / NOT VERIFIED (API)** | `MySalesAndExpensesSection.tsx:96` bloque UI ; le serveur n'a aucun contrôle `operational_profile`. |
| 4 | Création prestation de service | `EMPLOYEE` / `polyvalent` | Autorisée UI + Backend | **FAIL** | UI autorise (`operationalProfilePolicy.ts:629`), mais Backend renvoie **403 `FORBIDDEN_ROLE`**. |
| 5 | Création vente avec profil `barber` legacy | `EMPLOYEE` / `barber` | Autorisée pour service uniquement | **FAIL** | Idem : Backend rejette `EMPLOYEE` en 403. |
| 6 | Accès vente pour profil `teller` | `TELLER` / `teller` | Bouton vente masqué + écriture rejetée | **PASS** | `canRecordCommercialSales` = false + 403 serveur. |
| 7 | Accès vente pour profil absent/inconnu | `EMPLOYEE` / `undefined` | Fail-closed (aucune vente permise) | **PASS** | `operationalProfilePolicy.ts` rejette profil manquant/inconnu. |
| 8 | Soumission note de frais | `EMPLOYEE` / `vendeur` | Statut `PENDING` envoyé en validation RH | **FAIL** | `POST /api/ledger/entries` rejette `EMPLOYEE` en 403 ; pour `OWNER`, force `POSTED`. |
| 9 | Bouton note de frais pour rôle lecture seule | `AUDITOR` | Masqué et interdit | **FAIL** | Bouton affiché sans garde-fou (`MySalesAndExpensesSection.tsx:448`). |
| 10 | Persistance du mode de paiement (`MONCASH`) | `OWNER` / `MANAGER` | `payment_method: "MONCASH"` sauvegardé en base | **FAIL** | `toServerLedgerIntentPayload` (`LedgerRepository.ts:41-61`) supprime `payment_method`. |
| 11 | Persistance multi-devises (`USD` vs `HTG`) | Tous | Séparation stricte des totaux par devise | **FAIL** | Hardcode `"HTG"` à la création ; somme 1:1 `HTG + USD` à la lecture. |
| 12 | Exclusion des ventes `REVERSED` / `CANCELLED` | Tous | Exclues des KPIs Ventes & Commissions | **FAIL** | `MySalesAndExpensesSection.tsx:231-267` ne filtre pas `t.status`. |
| 13 | Anti-usurpation `employeeId` sur `/api/ledger/entries` | `MANAGER` / futur `EMPLOYEE` | Rejette si `employeeId` étranger ou inexistant | **FAIL** | `LedgerAdminService.ts:174-182` accepte tout `body.employeeId` sans validation. |
| 14 | Isolation de lecture inter-collaborateurs | `EMPLOYEE` A vs B | A ne peut jamais lire les transactions de B | **FAIL** | `firestore.rules:1414-1418` autorise tout le tenant ; requête sans `where("employeeId", ...)`. |
| 15 | Absence de doublon visuel post-enregistrement | `OWNER` | 1 seule ligne affichée après sauvegarde | **FAIL** | `onAddTransactionSim` ajoute `TX-SALE-...` en plus du doc `tx_gl_...` de Firestore. |
| 16 | Calcul de quinzaine clôturée (Q1 vs Q2) | Tous | Seule la quinzaine réellement clôturée est verrouillée | **FAIL** | `line 221` verrouille Q1 dès que Q2 du même mois est clôturée ; ignore `SEALED`. |
| 17 | Cohérence projection salaire net live | Tous | Base + Comm + Primes + Frais - Taxes - Avances transparents | **FAIL** | Déduit `totalAdvances` sans l'afficher dans la grille des 6 composantes ; taux fixes en dur. |
| 18 | Intégralité de l'historique > 300 transactions | Tous | Toutes les ventes du collaborateur visibles | **FAIL** | `limit(300)` global sur le tenant sans `where("employeeId")` ni `orderBy("date", "desc")`. |

---

## 9. ANOMALIES CLASSIFIÉES

| ID | Gravité | Titre & Localisation (`fichier:ligne`) | Observé vs Attendu | Impact | Correction minimale recommandée |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **ANO-VF-01** | **P0** | **Blocage serveur 403 systématique pour `EMPLOYEE` sur ventes/frais** (`BackendAuthorizationService.ts:56-63`, `LedgerAdminService.ts:209`, `MySalesAndExpensesSection.tsx:344,394`) | L'UI autorise `EMPLOYEE` (`vendeur`/`polyvalent`) mais `LEDGER_WRITE_ROLES` le rejette avec 403 `FORBIDDEN_ROLE`. | Impossible pour un collaborateur d'enregistrer la moindre vente ou note de frais en production. | Créer un endpoint dédié `/api/workspace/sales` (et `/api/workspace/expenses`) vérifiant `operationalProfilePolicy` côté serveur et forçant `employeeId` depuis l'utilisateur authentifié. |
| **ANO-VF-02** | **P0** | **Fuite de lecture inter-collaborateurs & contournement de `SubscriptionAccessControl`** (`firestore.rules:1414-1418`, `MyWorkspace.tsx:299-302`, `MySalesAndExpensesSection.tsx:112`) | `firestore.rules` laisse tout `EMPLOYEE` lire tout `ledger_transactions` du tenant ; `MyWorkspace` contourne `SubscriptionAccessControl` par nom de clé ; `Section` est bloquée. | Exposition des salaires/ventes de tiers au niveau Firestore + perte silencieuse de données au-delà de 300 docs. | Ajouter un index `(business_id, employeeId, date)` + filtrer côté Firestore `where("employeeId", "==", employee.id)` + servir les ventes propres via endpoint/règle scoped. |
| **ANO-VF-03** | **P1** | **Absence de vérification serveur de `operational_profile` et d'anti-usurpation `employeeId`** (`LedgerAdminService.ts:174-182, 209-224`) | Le serveur copie `body.employeeId` / `body.employeeName` sans contrôle d'appartenance ni vérification `vendeur`/`polyvalent`. | Usurpation d'identité vendeur et contournement des restrictions de profil. | Résoudre le document employé côté serveur depuis `req.user.uid`, vérifier `operational_profile` et interdire l'attribution à un tiers pour les non-managers. |
| **ANO-VF-04** | **P1** | **Perte silencieuse de `payment_method`, `commission`, `employee_email`** (`LedgerRepository.ts:41-61`) | `toServerLedgerIntentPayload` ignore ces champs lors du `POST /api/ledger/entries`. | Mode de paiement choisi (`MONCASH`, `CASH`, etc.) perdu à jamais ; audit encaissement impossible. | Transmettre `paymentMethod` validé par Zod dans le payload serveur et le persister sur l'écriture ou sur l'entité commerciale dédiée. |
| **ANO-VF-05** | **P1** | **Workflow notes de frais mensonger (`PENDING` vs `POSTED`) et sans garde-fou UI** (`MySalesAndExpensesSection.tsx:385,448`, `AccountingValidator.ts:318`) | L'UI promet une validation RH (`PENDING`) et affiche le bouton à `AUDITOR`/`TELLER`, mais le backend force `POSTED` (ou 403). | Contournement du workflow d'approbation des dépenses ou échec systématique. | Router les notes de frais vers une collection/workflow d'approbation (`expense_claims` / `approval_requests`) avant toute écriture GL, et masquer le bouton selon le rôle. |
| **ANO-VF-06** | **P1** | **Mélange multi-devises 1:1 `HTG` + `USD` & absence de sélecteur devise** (`MySalesAndExpensesSection.tsx:251-273, 334, 539-648, 740`) | Addition directe des montants sans regrouper ni convertir par devise ; libellé `"HTG"` en dur. | KPIs financiers et commissions faux dès qu'une transaction est en `USD`. | Grouper les agrégats et l'affichage par devise (`HTG` / `USD`) et ajouter un sélecteur de devise explicite (ou conversion par taux documenté). |
| **ANO-VF-07** | **P1** | **Inclusion des transactions `REVERSED` / `CANCELLED` / `PENDING` dans les totaux** (`MySalesAndExpensesSection.tsx:231-267`) | Aucun filtrage sur `t.status`. | Chiffre d'affaires, commissions et paie nette surestimés. | Exclure explicitement `REVERSED`, `CANCELLED`, `VOID`, `REJECTED` (aligner sur `SalesAggregator` : `status === "POSTED"` pour le CA/commissions). |
| **ANO-VF-08** | **P1** | **Doublon visuel immédiat post-sauvegarde** (`MySalesAndExpensesSection.tsx:345,395`, `MyWorkspace.tsx:339-351`) | `onAddTransactionSim` ajoute un ID client `TX-SALE-...` en parallèle de l'ID serveur `tx_gl_...`. | Ligne affichée 2 fois et total doublé dans l'UI jusqu'au F5. | Retourner l'objet créé (avec `transactionId` serveur) depuis `LedgerRepository.save` ou laisser le flux Firestore mettre à jour la liste. |
| **ANO-VF-09** | **P1** | **Confusion comptable Caisse / Banque (`1010` pour du `CASH`)** (`MySalesAndExpensesSection.tsx:339-340`) | Toute vente débite `"1010"` (Banque), même en espèces, sans lien avec `cash_tills`. | Écarts entre solde bancaire GL et caisse physique réelle. | Aligner le compte débité sur le mode de paiement (ou interdire l'imputation directe en caisse sans session de caisse ouverte). |
| **ANO-VF-10** | **P1** | **Bug `getClosedPayrollInfo` sur la 1re quinzaine + `payrollCycles` manquant** (`MySalesAndExpensesSection.tsx:162-228`, `MyWorkspace.tsx:1203-1216`) | Si Q2 est clôturée, Q1 est faussement marquée clôturée (`dayOfMonth <= 15`) ; `SEALED` ignoré ; prop `payrollCycles` non passée. | Mauvais rattachement des ventes/frais à la paie en cours vs clôturée. | Transmettre `payrollCycles` et comparer strictement la date de transaction aux bornes `[startDate, endDate]` des cycles clôturés (`PAID`/`LOCKED`/`SEALED`/`CLOSED`). |
| **ANO-VF-11** | **P2** | **Projection salaire net incohérente (`totalAdvances` caché, taux hardcodés)** (`MySalesAndExpensesSection.tsx:276-288, 618-648`) | Divise `baseSalary` par `2`, applique ONA 6% / OFATMA 2% en dur, cache la ligne Avances tout en la soustrayant. | Incompréhension collaborateur et écarts avec le bulletin réel (`TaxPolicyEngine`). | Afficher les Avances dans le détail, respecter la périodicité salariale et réutiliser `TaxPolicyEngine`. |
| **ANO-VF-12** | **P2** | **Calcul de commission sans date historique (`resolveCommissionRate`)** (`MySalesAndExpensesSection.tsx:256`) | Date de transaction non passée au moteur de commission. | Divergence entre l'estimation `/workspace` et `EmployeeSalesSummaryService`. | Passer `tx.date` à `CommissionEngine.resolveCommissionRate(employee, contract, txDate)` et gérer proprement le retour `null`. |
| **ANO-VF-13** | **P2** | **Date UTC décalée en fin de journée & repli `"2026-08-24"` en dur** (`MySalesAndExpensesSection.tsx:330,382,717`) | `new Date().toISOString().split("T")[0]` au lieu de la date locale Haïti (`dateNormalization.ts`). | Ventes du soir datées du lendemain. | Utiliser `getDeviceLocalDate()` / utilitaire de `dateNormalization.ts` et supprimer `"2026-08-24"`. |
| **ANO-VF-14** | **P2** | **Absence d'anti-double clic et message d'erreur JSON technique brut** (`MySalesAndExpensesSection.tsx:353,889`, `LedgerRepository.ts:338`) | Bouton actif pendant la requête ; `handleFirestoreError` expose JSON technique dans le toast. | Doubles soumissions possibles et UX dégradée en cas d'erreur. | Ajouter état `isSubmitting` + message d'erreur utilisateur lisible sans exposer les métadonnées internes. |
| **ANO-VF-15** | **P2** | **Doublon d'écoute Firestore (`MyWorkspace` + `MySalesAndExpensesSection`)** (`MyWorkspace.tsx:299`, `MySalesAndExpensesSection.tsx:112`) | Deux listeners ouverts simultanément sur `ledger_transactions` pour le même écran. | Consommation de quota doublée et incohérence RBAC. | Centraliser une seule souscription scoped dans `MyWorkspace` (ou un hook dédié). |

---

## 10. PLAN DE REMÉDIATION MINIMAL & VERDICTS

### Plan de remédiation minimal (par priorité)
1. **Débloquer le parcours collaborateur de façon sécurisée (P0) :** Créer un point d'entrée serveur dédié (`/api/workspace/sales` et `/api/workspace/expenses`) authentifié par `authenticateToken` qui : (a) valide `operationalProfilePolicy` côté serveur (`vendeur`/`polyvalent`/`barber`), (b) résout et force `employeeId` depuis l'identité du demandeur (anti-usurpation), (c) conserve `payment_method`, et (d) sépare les notes de frais en statut `PENDING` (soumises à approbation RH/Manager) plutôt que de forcer `POSTED`.
2. **Sécuriser et borner la lecture collaborateur (P0) :** Remplacer les deux listeners globaux `limit(300)` sans filtre par une requête scopée sur `employeeId` avec `orderBy("date", "desc")` (et index composite dans `firestore.indexes.json`) ou un endpoint backend filtré, tout en restreignant `firestore.rules` sur `ledger_transactions` pour que `EMPLOYEE` ne puisse lire que ses propres documents (ou via API).
3. **Corriger la fiabilité financière (P1) :** Séparer strictement `HTG` et `USD`, exclure `REVERSED`/`CANCELLED`/`PENDING` des totaux de ventes/commissions, supprimer `onAddTransactionSim` en doublon, passer `payrollCycles` et corriger `getClosedPayrollInfo`, et aligner les comptes débités sur le mode de paiement.
4. **Compléter les fonctionnalités commerciales minimales & tests (P1/P2) :** Ajouter sélecteur de devise (`HTG`/`USD`), date locale (`dateNormalization.ts`), `isSubmitting` anti-double clic, affichage des avances dans le détail paie, et ajouter des tests d'intégration `EMPLOYEE (vendeur)` UI $\rightarrow$ API $\rightarrow$ Firestore.

---

### Verdicts finaux par domaine

1. **Interface et expérience utilisateur : `PARTIAL`**  
   *L'interface s'affiche avec des cartes KPIs, deux modales et des filtres texte/type fonctionnels en mémoire, mais manque d'états de chargement, expose du JSON technique en cas d'erreur, permet le double-clic, et omet les avances dans la décomposition de paie.*
2. **Fonctionnalités de vente : `FAIL`**  
   *Bloqué de bout en bout pour les profils commerciaux cibles (`EMPLOYEE` `vendeur`/`polyvalent` rejetés en HTTP 403), sans catalogue produits, sans lignes/quantités/remises/client, avec perte silencieuse du mode de paiement et doublon visuel pour les rôles privilégiés.*
3. **Fonctionnalités financières : `FAIL`**  
   *Mélange `HTG` et `USD` 1:1, inclut les écritures annulées/reversées dans les totaux, confond banque (`1010`), caisse et encaissements, fausse la détection de quinzaine clôturée et altère les notes de frais (`PENDING` forcé à `POSTED`).*
4. **Permissions et sécurité : `FAIL`**  
   *Contradiction critique entre UI (`operationalProfilePolicy` autorisant `vendeur`) et backend (`LEDGER_WRITE_ROLES` bloquant `EMPLOYEE` en 403), absence de contrôle serveur du profil opérationnel et d'anti-usurpation `employeeId`, bouton note de frais non protégé pour `AUDITOR`/`TELLER`, et lecture Firestore `ledger_transactions` ouverte à tout le tenant.*
5. **Intégrité des données : `FAIL`**  
   *Champs perdus dans `LedgerRepository.toServerLedgerIntentPayload`, identifiant de repli `"BIZ_DEFAULT"`, double insertion locale vs serveur, troncature arbitraire par `limit(300)` sans tri ni filtre employé, et décalage de date UTC.*
6. **Parcours global Ventes & Finances : `FAIL`**  
   *Un collaborateur commercial authentifié sur `/workspace` ne peut ni consulter de manière fiable l'historique complet et isolé de ses transactions, ni enregistrer une vente ou une note de frais de bout en bout avec des chiffres comptables exacts.*
