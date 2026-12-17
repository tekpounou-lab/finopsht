# FINOPS ERP — GATE 17D.2F-D : AUDIT PRÉ-PUSH ET PRÉ-DÉPLOIEMENT — STRICT READ-ONLY

**Date :** 2026-12-16  
**Mode :** STRICT READ-ONLY (aucune publication, aucun push, aucun déploiement)  
**Verdict :** **`READY FOR EXPLICIT PUSH AUTHORIZATION`**  
*(Ce verdict confirme uniquement la conformité des précontrôles pré-push et ne constitue pas une autorisation de push.)*

---

## 1. Phase 0 — Identité Git

| Contrôle | Valeur attendue | Valeur observée | Statut |
|---|---|---|---|
| Dépôt | `C:\Users\yjanvier\Documents\finopsht\finopsht` | `C:\Users\yjanvier\Documents\finopsht\finopsht` | PASS |
| Branche | `main` | `main` | PASS |
| `HEAD` local | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | `259f4df1b3e03bd56193ae4fb7d731d1074838f4` | PASS |
| Parent (`HEAD^`) | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| `origin/main` local | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| Avance / Retard (`origin/main...HEAD`) | `0` derrière / `1` devant | `0	1` (exactement 1 commit d'avance) | PASS |
| Working tree (fichiers suivis) | Propre | Propre (`git status --short -uno` vide) | PASS |
| Index staged | Vide | Vide (`git diff --cached --name-only` vide) | PASS |

---

## 2. Phase 1 — Intégrité du commit `259f4df1b3e03bd56193ae4fb7d731d1074838f4`

- **Message exact :** `fix(finops): harden tenant scopes and teller access` — **CONFORME**.
- **Statistiques :** `13 files changed, 622 insertions(+), 79 deletions(-)` — **11 modifications (`M`) et 2 créations (`A`), 0 suppression (`D`)**.
- **`git diff HEAD^ HEAD --check` :** `exit 0` (0 erreur).
- **Fichiers protégés (`firestore.rules`, `firestore.indexes.json`, `firebase.json`) :** `git diff HEAD^ HEAD -- ...` vide (**100 % INTACTS**).
- **Correspondance Gate 17D.2F-R2 :** identique bit-à-bit aux 13 fichiers validés.

---

## 3. Phase 2 — Audit du Remote (strictement READ-ONLY)

| Contrôle | Valeur observée | Statut |
|---|---|---|
| URL `origin` | `https://github.com/tekpounou-lab/finopsht.git` | PASS |
| Branche distante | `refs/heads/main` | PASS |
| SHA distant réel (`git ls-remote origin refs/heads/main`) | `450a7eef5f5b5a141d6503b96f262a3a39351ba5` | PASS |
| Divergence / commits distants supplémentaires | **0** (fast-forward strict, aucun conflit potentiel) | PASS |

---

## 4. Phase 3 — Impact Vercel Production

- **Dépôt GitHub associé :** `tekpounou-lab/finopsht` (branche Production : `main`).
- **Projet Vercel :** `tekpounou-labs-projects/finopsht` — **Alias Production :** `https://finopsht.vercel.app`.
- **Déploiement Production actif actuel (baseline de rollback) :** `dpl_GktekEBufLJP7UfptP4hFs1tRneX` (`https://finopsht-nthpfitm6-tekpounou-labs-projects.vercel.app`, `● Ready`, commit `450a7ee`, build `1m 2s`).
- **Comportement au push sur `main` :** un `git push origin main` déclenche **automatiquement** un build et un déploiement Production sur Vercel (aucun `vercel --prod` manuel requis).
- **Séparation Vercel vs Firebase :** le déploiement automatique Vercel publie uniquement le frontend/backend applicatif ; il ne modifie ni ne déploie **jamais** `firestore.rules`, `firestore.indexes.json` ou les données Firestore (qui relèvent exclusivement de Firebase CLI dans un gate séparé).

---

## 5. Phase 4 — Risques, Conditions de Release et Procédure de Rollback

1. **Changements de sécurité & RBAC inclus dans `259f4df` :**
   - `BusinessContext.tsx` : 4 allowlists fail-closed (`hrPayrollBusinessId`, `adminManagerBusinessId`, `analyticsReaderBusinessId`, `ledgerBusinessId`) alignées 1:1 avec `firestore.rules`.
   - `PermissionService.ts` : miroirs canoniques (`isTenantPayrollOrHrReaderRole`, `isTenantAdminOrManagerRole`, `isTenantEmployeeDirectoryReaderRole`) + `OWNER_ADMIN`/`HR_PAYROLL` dans `VALID_NON_SUPER_ROLES` (sans escalade `SUPER_ADMIN`).
   - Grand Livre : `GLOBAL_LEDGER_LISTENER_ROLES` aligné sur l'intersection 3 couches (caissiers retirés du listener global GL tout en préservant toutes leurs opérations de caisse) + `classifyLedgerReadError` classant `"access denied"` en `PERMISSION_DENIED`.
   - `EmployeeRepository.listAll` : garde fail-closed `canListAll()` avant `getDocs` dans le repository et ses 4 appelants (`CashConsole`, `CashManagementRepository`, `BulkTransactionImportDialog`, `OrganizationBulkImportModal`).
2. **Risque lié au déploiement frontend avant les nouvelles `firestore.rules` :** **FAIBLE / POSITIF** — le frontend devient plus restrictif et 100 % compatible à la fois avec les `firestore.rules` Production actuelles (`93807a4`) et avec les futures règles `51ea3fe`, supprimant les rejets `permission-denied` en Production pour les caissiers, `ACCOUNTANT`, `AUDITOR`, `HR_PAYROLL`, `DIRECTOR` et `HR_MANAGER`.
3. **Contrôles requis après déploiement Vercel :**
   - Vérification du déploiement `Ready` et du SHA cloné `259f4df` dans les logs Vercel.
   - Smoke tests HTTP non destructifs (`/`, `/api/health` → `200`, endpoints protégés → `401`).
   - Validation authentifiée supervisée Production par rôle (`OWNER`, `MANAGER`, `ACCOUNTANT`/`AUDITOR`, `EMPLOYEE`, rôles Teller) confirmant la disparition des erreurs sur le Grand Livre, `salary_advances`, `invitations`, `payroll_bonuses`, `payroll_deductions` et `EmployeeRepository.listAll` ainsi que la préservation des opérations de caisse.
4. **Limites des tests actuels :** tests locaux/Emulator (`105/106`, 1 échec préexistant prouvé `P12:193` sous Windows) ne remplacent pas la validation authentifiée supervisée Production.
5. **Observations P2/P3 ouvertes (non bloquantes, documentées au Gate 17D.2F-R2) :**
   - `P2-01` : repli `: true` sur `typeof EmployeeRepository.canListAll === "function"` dans `CashManagementRepository.ts:351–354` (inatteignable en Production).
   - `P2-02` : toast d'indisponibilité non affiché sur les chemins secondaires de `BulkTransactionImportDialog.tsx:375, 515` et `OrganizationBulkImportModal.tsx:362`.
   - `P3-01` : 2 des 4 Tellers testés en Emulator (`Gate17D2FRFirestoreEmulator.test.ts`), les 4 étant couverts en unitaire (`Gate17D2FRRemediation.test.ts`).
6. **Procédure de rollback (non exécutée) :**
   - **Rollback Vercel immédiat (instantané) :** promotion de `dpl_GktekEBufLJP7UfptP4hFs1tRneX` (`450a7ee`) en Production depuis Vercel CLI (`npx vercel promote dpl_GktekEBufLJP7UfptP4hFs1tRneX`) ou le dashboard Vercel.
   - **Rollback Git (sans réécriture d'historique) :** `git revert 259f4df1b3e03bd56193ae4fb7d731d1074838f4` suivi d'un push contrôlé vers `origin/main` après autorisation distincte.

---

## 6. Verdict final & Stop-Gate

**VERDICT : `READY FOR EXPLICIT PUSH AUTHORIZATION`**

- Aucun `git push`, `git pull`, `git merge`, `git rebase`, commit supplémentaire, déploiement Vercel/Firebase, modification de `firestore.rules`/index ni test authentifié Production n'a été exécuté.
- Arrêt conforme au Stop-Gate en attente de votre autorisation explicite pour le push contrôlé du commit `259f4df1b3e03bd56193ae4fb7d731d1074838f4`.
