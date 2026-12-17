# FINOPS ERP — GATE 17D.0 : RELEASE PREFLIGHT, BACKUP & DEPLOYMENT SAFETY PLAN

**Date :** 16 décembre 2026  
**Mode :** STRICT READ-ONLY — NO RELEASE EXECUTION  
**Périmètre :** Préflight de release du changeset Gate 17B (18 fichiers) sur le dépôt `C:/Users/yjanvier/Documents/finopsht/finopsht`.

---

## 1. Verdict final

**VERDICT : `FAILED` (NO-GO pour déploiement immédiat de `firestore.rules` — incompatibilité majeure détectée en Phase 2)**

- **Phase 0 (Identité Git & exactitude des 18 fichiers) :** **PASS**
- **Phase 1 (État Production Vercel/Firebase & plan Backup/Rollback) :** **PASS**
- **Phase 2 (Compatibilité Code / nouvelles `firestore.rules`) :** **FAILED — 1 incompatibilité majeure bloquante (`INCOMP-17D0-01`) + 1 divergence de chemin secondaire (`INCOMP-17D0-02`)** identifiées avant toute publication Production.

> **Impact évité grâce à Gate 17D.0 :** le déploiement des nouvelles `firestore.rules` en l'état provoquerait un échec `PERMISSION_DENIED` lors de l'hydratation au login (`OptimizedResolver.ts:415` dans un `Promise.all` sans `.catch()` + listener `IdentityContext.tsx:505`) pour **tous les rôles `EMPLOYEE`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER` et `MASTER_HEAD_TELLER`**.  
> Conformément aux règles de Gate 17D.0, **aucune correction n'a été appliquée** et **aucune permission n'a été élargie**.

---

## 2. État Git exact (Phase 0)

| Paramètre | Valeur vérifiée |
|---|---|
| Chemin du repository | `C:/Users/yjanvier/Documents/finopsht/finopsht` |
| Branche active | `main` |
| `HEAD` local | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` |
| `origin/main` | `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` |
| Synchronisation | `HEAD == origin/main` |
| Fichiers staged | `0` |
| Fichiers modifiés (unstaged) | Exactement `16` (identiques à Gate 17C) |
| Fichiers créés sous `src/` | Exactement `2` (`Gate17BDashboardAndPerformanceRemediation.test.ts`, `Gate17BFirestoreRulesEmulator.test.ts`) |
| Rapports présents | `FINOPS_GATE17A2_DASHBOARD_PERFORMANCE_AUDIT.md`, `FINOPS_GATE17B_REMEDIATION_REPORT.md`, `FINOPS_GATE17C_CHANGESET_RECONCILIATION_REPORT.md` (`True` x3) |
| Changements depuis Gate 17C | **0** |

---

## 3. Vérification du changeset (18 fichiers)

Correspondance 100 % confirmée avec le rapport Gate 17C (`16 files changed, 567 insertions(+), 343 deletions(-)` + 2 nouveaux fichiers de tests sous `src/tests/unit/security/`). Aucun fichier étranger, aucune modification de `.env*`, `firebase.json`, `firestore.indexes.json`, `package.json` ou `vite.config.ts`.

---

## 4. État de Production Vercel (Phase 1)

- **Projet Vercel :** `tekpounou-labs-projects/finopsht` (`prj_mQ0Wlw631P9V6ScJ5pBDs8E5hlWr`)
- **Déploiement Production actif :** `dpl_5zszjXhQKC91PJoEGdg4vrxCtt8a` (`https://finopsht-idwez44rx-tekpounou-labs-projects.vercel.app`)
- **Statut :** `● Ready` (Commit `93807a4`, déployé il y a ~3h lors de Gate 15E)
- **Alias Production :** `https://finopsht.vercel.app`
- **Déploiement précédent disponible pour rollback immédiat :** `https://finopsht-ipgkwv2x1-tekpounou-labs-projects.vercel.app` (`dpl_Dhexbb1HqMZezF53qyFAbh2NA1gf`, commit `412bbde`, `● Ready`).

---

## 5. État de Production Firebase (Phase 1)

- **Projet Firebase :** `finopsht` (`231531725507`)
- **Base Firestore :** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`
- **Règles actuellement en Production :** version issue du commit `f676ed7` / `HEAD:firestore.rules` (2 467 lignes, déployée et vérifiée bit-à-bit lors de Gate 14D — hash `910cf7ed92d1e5a5`).
- **Index composites en Production :** 64/64 `READY` (non modifiés par Gate 17B).
- **Storage / Cloud Functions / Blaze :** inchangés (aucune activation).

---

## 6. Analyse de compatibilité Code / Firestore Rules (Phase 2 — CONTRÔLE CRITIQUE)

### 6.1 Incompatibilité majeure bloquante détectée (`INCOMP-17D0-01`)

| Champ | Détail exact |
|---|---|
| **Collection** | `business_snapshots/{businessId}` |
| **Changement de règle** | `allow read` restreint de `isTenantScoped(id)` → `isTenantAnalyticsReader(id)` |
| **Appels applicatifs impactés** | 1. `src/services/identity/OptimizedResolver.ts:407,415` : `resilientGetDoc(doc(db, "business_snapshots", businessId), ...)` exécuté dans un `Promise.all([...])` **sans `.catch(() => null)`**.<br>2. `src/modules/identity/IdentityContext.tsx:505-526` : listener temps réel `realtimeManager.subscribe("business_snapshots:" + businessId, ...)` monté pour **tous** les utilisateurs authentifiés sans filtre de rôle. |
| **Rôles cassés si `firestore.rules` est déployé en l'état** | `EMPLOYEE`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER` |
| **Risque** | **CRITIQUE (Production Outage pour les employés et caissiers)** : rejet `PERMISSION_DENIED` lors de l'hydratation au login dans `OptimizedResolver.ts:415` + erreurs temps réel continues dans `IdentityContext.tsx:525`. |
| **Remédiation sûre requise (sans élargir les règles)** | Dans une micro-gate préalable (`Gate 17D.0-R`), conditionner la lecture et l'abonnement `business_snapshots` dans `OptimizedResolver.ts` et `IdentityContext.tsx` aux seuls rôles `isTenantAnalyticsReader` (`OWNER`, `ADMIN`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `SUPER_ADMIN`) avec `.catch(() => null)` défensif, car les rôles `EMPLOYEE`/`TELLER` obtiennent déjà `businesses/{id}`, `business_settings/{id}`, `subscriptions/{id}` et `businesses/{id}/settings/features`. |

### 6.2 Divergence secondaire détectée (`INCOMP-17D0-02` — non bloquante mais à documenter)

| Champ | Détail exact |
|---|---|
| **Collection** | `invoices` vs `businesses/{businessId}/invoices` |
| **Appels applicatifs** | `src/repositories/crm/InvoiceRepository.ts:14,52` écrit/lit dans `businesses/{businessId}/invoices`, tandis que `src/repositories/PerformanceRepository.ts:35` interroge la collection racine `invoices`. |
| **Rôles concernés** | `OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `SUPER_ADMIN` |
| **Risque** | **MOYEN** : pas d'erreur `PERMISSION_DENIED` (les deux chemins autorisent `isTenantAnalyticsReader`), mais si les factures Production sont stockées uniquement dans la sous-collection `businesses/{businessId}/invoices`, `PerformanceRepository` ne les récupère qu'à travers la fusion avec `ctxInvoices` (`BusinessContext.tsx:308`). |

### 6.3 Parcours vérifiés compatibles (aucun blocage)
- `BusinessContext.tsx:308` : `useInvoices(adminBusinessId)` est déjà borné aux rôles admin/finance (`adminBusinessId` est `undefined` pour `EMPLOYEE`).
- `employee_performance_snapshots` et `employee_attendance_snapshots` : lecture self-only préservée pour `EMPLOYEE`, lecture globale pour `isTenantAnalyticsReader`.
- `payroll_cycles` : non modifié par Gate 17B (règles Gate 14D intactes).

---

## 7. Matrice des permissions Firestore avant / après

| Collection | Ancien accès (`HEAD:firestore.rules`) | Nouvel accès (Gate 17B local) | Profils concernés | Risque |
|---|---|---|---|---|
| `businesses/{b}/metric_snapshots/{id}` | Read: `isTenantScoped` (+ wildcard L1081) · Write: `isTenantAdminOrManager` | Read: `isTenantAnalyticsReader` (exclu du wildcard) · Write: `isTenantAdminOrManager` | `EMPLOYEE`, `TELLERS` (perdent lecture) | **FAIBLE** (`MetricSnapshotRepository` est admin/observabilité) |
| `businesses/{b}/invoices/{id}` | Read/Create/Update: `isTenantScoped` (+ wildcard L1081) · Delete: `isTenantAdminOrManager` | Read: `isTenantAnalyticsReader` · Create/Update: `isTenantFinanceOrManager` · Delete: `isTenantAdminOrManager` | `EMPLOYEE` (perd lecture/écriture), `AUDITOR` (perd écriture — conforme) | **FAIBLE** (`BusinessContext` utilise `adminBusinessId`) |
| `invoices/{id}` | Get/List/Create/Update: `isTenantScoped` · Delete: `OWNER`/`ADMIN`/`SUPER_ADMIN` | Get/List: `isTenantAnalyticsReader` · Create/Update: `isTenantFinanceOrManager` (+ tenant match) | `EMPLOYEE` (perd lecture/écriture), `AUDITOR` (perd écriture — conforme) | **FAIBLE** |
| `business_snapshots/{id}` | Read: `isTenantScoped` · Create/Update: `isNonAuditorTenantMember` | Read: `isTenantAnalyticsReader` · Create/Update: `isTenantAdminOrManager` | `EMPLOYEE`, `JUNIOR/SENIOR/HEAD/MASTER_HEAD_TELLER` (perdent lecture/écriture) | **CRITIQUE (`INCOMP-17D0-01`)** — bloque `OptimizedResolver.ts:415` et `IdentityContext.tsx:505` |
| `financial_snapshots/{id}` | Get/List: `isTenantScoped` · Create/Update: `isTenantFinanceOrManager` | Get/List: `isTenantAnalyticsReader` · Create/Update: inchangé | `EMPLOYEE`, `TELLERS` (perdent lecture) | **FAIBLE** (module comptable/BI uniquement) |
| `analytics_snapshots/{id}` | Get/List: `isTenantScoped` · Create/Update: `isTenantAdminOrManager` | Get/List: `isTenantAnalyticsReader` · Create/Update: inchangé | `EMPLOYEE`, `TELLERS` (perdent lecture) | **FAIBLE** (Dashboard BI & PIC uniquement) |
| `analytics_processed_transactions/{id}` | Get/List: `isTenantScoped` · Create: `isTenantFinanceOrManager` | Get/List: `isTenantAnalyticsReader` · Create/Update/Delete: inchangé | `EMPLOYEE`, `TELLERS` (perdent lecture) | **FAIBLE** |
| `employee_performance_snapshots/{id}` | Get/List: `isTenantScoped` · Write: `isTenantAdminOrManager` | Get/List: `isTenantAnalyticsReader` OU `(isTenantScoped && isSelfEmployeeRecord)` | `EMPLOYEE` (self-only, collègues bloqués) | **FAIBLE** (conforme RBAC) |
| `employee_attendance_snapshots/{id}` | Get/List: `isTenantScoped` · Write: `isTenantAdminOrManager` | Get/List: `isTenantAnalyticsReader` OU `(isTenantScoped && isSelfEmployeeRecord)` | `EMPLOYEE` (self-only, collègues bloqués) | **FAIBLE** (conforme RBAC) |
| `department/branch/business_performance_snapshots`, `analytics_anomalies`, `workforce_performance_snapshots`, `workforce_productivity_benchmarks`, `labor_economics_metrics`, `shift_labor_efficiency`, `metric_snapshots`, `financial_metrics` | Get/List: `isTenantScoped` · Write: `isTenantAdminOrManager` | Get/List: `isTenantAnalyticsReader` · Write: `isTenantAdminOrManager` | `EMPLOYEE`, `TELLERS` (perdent lecture) | **FAIBLE** (réservés BI / PIC / RH) |
| `payroll_cycles` | Inchangé (Gate 14D) | Inchangé | Aucun changement | **NUL** |

---

## 8. Backup et Rollback Plan (Phase 1)

### 8.1 Git (Code applicatif)
- **Commit de base vérifié (rollback target) :** `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0`
- **Procédure de rollback Git sûre (sans perte d'historique) :** `git revert <release-commit-sha>` puis `git push origin main` (jamais `git reset --hard` ni `git push --force`).

### 8.2 Vercel Production
- **Déploiement actif actuel (cible de rollback immédiat) :** `dpl_5zszjXhQKC91PJoEGdg4vrxCtt8a` (`https://finopsht-idwez44rx-tekpounou-labs-projects.vercel.app`, commit `93807a4`).
- **Procédure de rollback Vercel :** promouvoir instantanément `dpl_5zszjXhQKC91PJoEGdg4vrxCtt8a` via `npx vercel rollback dpl_5zszjXhQKC91PJoEGdg4vrxCtt8a` (ou depuis le dashboard Vercel → Production → Instant Rollback).

### 8.3 Firebase Firestore Rules
- **Sauvegarde versionnée :** la version actuellement active en Production est figée dans Git à `git show 93807a4a980c2eabdbf2a97f892d3abc23c5e0d0:firestore.rules` (et peut être exportée avant déploiement via `git show 93807a4:firestore.rules > firestore.rules.backup.gate14d` dans un répertoire hors staging).
- **Procédure de rollback Rules :** restaurer `firestore.rules` depuis `93807a4a980c2eabdbf2a97f892d3abc23c5e0d0` puis exécuter `npx firebase-tools deploy --only firestore:rules --project finopsht`.
- **Risque connu :** un rollback des règles restaure uniquement le contrôle d'accès, **jamais les données Firestore** (aucune migration de données n'étant incluse dans Gate 17B, le risque de perte de données est nul).

---

## 9. Ordre recommandé de release (Phase 3 — Stratégie de transition sans coupure)

Les déploiements Vercel et Firebase n'étant **pas atomiques**, l'ordre obligatoire est :

1. **Étape préalable obligatoire (`Gate 17D.0-R` — avant toute publication Rules) :** corriger `INCOMP-17D0-01` dans `OptimizedResolver.ts` et `IdentityContext.tsx` (et optionnellement `INCOMP-17D0-02` dans `PerformanceRepository.ts`), puis re-valider tests + build.
2. **Intégration Git isolée & push `origin/main` :** commit isolé du changeset applicatif + `firestore.rules` (après résolution `INCOMP-17D0-01`).
3. **Déploiement applicatif Vercel Production (EN PREMIER) :** attendre `● Ready` sur `https://finopsht.vercel.app`, vérifier le SHA cloné et `/api/health` → HTTP 200. (Les anciennes `firestore.rules` restent 100 % compatibles avec le nouveau code pendant cette fenêtre.)
4. **Déploiement `firestore.rules` (EN SECOND, uniquement après confirmation Vercel `Ready`) :** `npx firebase-tools deploy --only firestore:rules --project finopsht` (base `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`).
5. **Smoke tests authentifiés supervisés (Phase 4)** sur tous les rôles critiques (`EMPLOYEE`, `TELLER`, `AUDITOR`, `ACCOUNTANT`, `MANAGER`, `OWNER`, `SUPER_ADMIN`).

---

## 10. Matrice de Smoke Tests post-release (Phase 4)

| Domaine | Scénario | Rôle(s) | Attendu |
|---|---|---|---|
| **Dashboard & PIC** | Vue d'ensemble `/dashboard` & `/dashboard?tab=performance` | `OWNER`, `MANAGER`, `ACCOUNTANT`, `AUDITOR` | Chargement sans erreur, KPI cohérents entre les deux routes |
| **Périodes & Filtres** | Changement période (7j, 30j, custom), branche, département | `OWNER`, `MANAGER` | Recalcul immédiat, zéro date août 2026, zéro document non tagué |
| **Multi-devises** | Bascule `HTG` ↔ `USD` sur `BICostCenterTab` et Phase 6D | `OWNER`, `ACCOUNTANT` | Parts de coûts à 100 % (pas 0.7 %), taux affiché/signalé si fallback |
| **CASH / ACCRUAL & Pont** | Bascule CASH/ACCRUAL + onglet Pont de Réconciliation PIC | `OWNER`, `ACCOUNTANT` | Zéro `* 1.15`, zéro double-comptage paie, état « Données insuffisantes » si vide |
| **Sécurité `EMPLOYEE`** | Login + `/dashboard?tab=employeeSpace` | `EMPLOYEE` | Login fluide (0 `PERMISSION_DENIED` bloquant), uniquement données personnelles |
| **Sécurité `TELLERS`** | Login + opérations caisses | `JUNIOR/SENIOR/HEAD/MASTER_HEAD_TELLER` | Login et caisses opérationnels sans erreur `business_snapshots` |
| **Sécurité `AUDITOR`** | Lecture Dashboard, PIC, Ledger, Invoices | `AUDITOR` | Lecture OK ; toute tentative d'écriture refusée (`PERMISSION_DENIED`) |
| **Sécurité `ACCOUNTANT`** | Lecture BI/PIC + factures | `ACCOUNTANT` | Lecture finance OK ; pas d'accès admin `MANAGER`/`OWNER` |
| **Sécurité `MANAGER`** | Dashboard, PIC, `/api/cfo/analyze` | `MANAGER` | Périmètre verrouillé sur sa succursale uniquement |
| **Sécurité `SUPER_ADMIN`** | Console plateforme | `SUPER_ADMIN` | Séparation stricte des rôles tenant |
| **Régression** | Attendance, Badges QR (mobile PNG/PDF), Payroll, Ledger, PWA | Rôles respectifs | Aucune régression sur Gates 12, 13B, 14D, 15A, 15D, 16A |

> Note comptes : aucun compte réel ni identifiant n'est stocké ; l'exécution authentifiée devra être réalisée avec les sessions supervisées mises à disposition par le propriétaire.

---

## 11. Monitoring et critères de rollback immédiat (Phase 5)

### Indicateurs à surveiller post-release
- Taux d'erreurs Firestore `PERMISSION_DENIED` (console navigateur / logs observabilité), en particulier sur `business_snapshots`, `invoices` et `analytics_snapshots`.
- Réponses `POST /api/cfo/analyze` (codes 403 attendus pour non-autorisés, `degradedMode: true` si quota Gemini atteint, 0 erreur 500).
- Temps de chargement et erreurs Dashboard / PIC (`#pic-error-banner`).
- Cohérence financière (CA, masse salariale, résultat net, pourcentages USD).
- Parcours critiques : login, Employee Workspace, pointage QR/HMAC, paie.

### Critères GO / NO-GO de rollback immédiat
Déclencher un rollback immédiat (Vercel et/ou `firestore.rules`) en cas de :
1. Toute fuite inter-tenant ou accès non autorisé confirmé.
2. Toute corruption ou double-comptage financier observé.
3. Tout blocage du login ou des opérations essentielles (`EMPLOYEE`, `TELLERS`, paie, pointage, caisse).
4. Échec massif de lectures Firestore (`PERMISSION_DENIED`) sur un rôle légitime.

---

## 12. Risques résiduels

1. **Bloquant (`INCOMP-17D0-01`) :** incompatibilité `business_snapshots` pour `EMPLOYEE` / `TELLERS` dans `OptimizedResolver.ts:415` et `IdentityContext.tsx:505` — **doit être résolue avant Gate 17D.1**.
2. **Secondaire (`INCOMP-17D0-02`) :** chemin `invoices` vs `businesses/{businessId}/invoices` dans `PerformanceRepository.ts:35` — recommandé d'aligner pendant `Gate 17D.0-R`.

---

**Condition d'arrêt respectée :** aucun commit, aucun push, aucun déploiement Vercel/Firebase, aucune modification des 18 fichiers du changeset. En attente d'une autorisation explicite pour résoudre `INCOMP-17D0-01` (et `INCOMP-17D0-02`) avant Gate 17D.1.
