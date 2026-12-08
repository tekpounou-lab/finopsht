# 11 — BACKLOG D'IMPLÉMENTATION PRIORISÉ (NON DÉMARRÉ)

## P0 — Intégrité Comptable, Sécurité Financière & Isolation Tenant

1. **P0-01 : Verrouiller `ledger_transactions` côté client dans `firestore.rules`**
   - *Objectif :* Empêcher la création directe non contrôlée d'écritures GL depuis le client SDK (`firestore.rules:1455`).
   - *Modules :* `firestore.rules`, services GL serveur.
   - *Dépendances :* Audit des appels client légitimes vers `ledger_transactions`.
   - *Risques :* Rupture de flux client écrivant encore directement en Firestore.
   - *Tests :* Suite émulateur Firestore Rules (client DENY, Admin SDK ALLOW).
   - *Critères d'acceptation :* 0 écriture GL client directe possible ; tous les tests émulateur PASS.
   - *Stop-gate :* Validation explicite sur émulateur avant déploiement.

2. **P0-02 : Protéger `balance_cents` contre toute mutation client directe (`cash_tills`, `branch_safes`)**
   - *Objectif :* Interdire la modification de `balance_cents` dans `firestore.rules` (`L1259-1290`) hors Admin SDK, pour éliminer la dérive caisse ↔ GL.
   - *Modules :* `firestore.rules`, `CashManagementRepository.ts`, `TillSessionEngine.ts`.
   - *Tests :* Tests règles Firestore émulateur (`updateDoc({ balance_cents })` → `PERMISSION_DENIED`).
   - *Critères :* `balance_cents` modifiable uniquement via transactions serveur Admin SDK.
   - *Stop-gate :* Audit des mutations client existantes + tests émulateur PASS.

3. **P0-03 : Maintien & certification de la règle P2 `MASTER_HEAD_TELLER` / `HEAD_TELLER`**
   - *Objectif :* Documenter et verrouiller par tests que `HEAD_TELLER` et `MASTER_HEAD_TELLER` ne peuvent jamais approuver/rejeter de transferts internes (`CONFLICT_WITH_EXISTING_RBAC` tranché en faveur de la sécurité FINOPS).
   - *Modules :* `operationalProfilePolicy.ts`, `ServerInternalTransferEngine.ts`, `src/tests/unit/security/`.
   - *Critères :* 100 % des tentatives d'approbation par teller retournent `403 FORBIDDEN_ROLE`.

---

## P1 — Cycle de Vie des Caisses, Coffre Central & Transferts

4. **P1-01 : Workflow serveur d'ouverture (`open-request` / `open-approve`)**
   - *Objectif :* Implémenter demande d'ouverture horodatée + approbation hiérarchique Maker-Checker avant passage à `ACTIVE`/`OPEN`.
   - *Modules :* `server.ts`, `TillSessionAdminService.ts`, `TillSessionDomain.ts`, `TillSessionModal.tsx`.
   - *Tests :* Ouverture sans approbation refusée ; auto-approbation refusée ; double ouverture concurrente refusée.

5. **P1-02 : Entité `main_safe` et flux STS central (`main_safe` → `branch_safe`)**
   - *Objectif :* Ajouter `safe_scope: "BRANCH" | "MAIN"` sur `BranchSafe` et supporter le routage `MAIN_SAFE ↔ BRANCH_SAFE` dans `ServerInternalTransferEngine`.
   - *Modules :* `src/types/cashManagement.ts`, `ServerInternalTransferEngine.ts`, `FundSafeModal.tsx`.
   - *Tests :* Transfert STS central atomique + Maker-Checker Owner/Manager.

6. **P1-03 : Contrepassation atomique des transferts exécutés & verrous distribués Firestore**
   - *Objectif :* Permettre l'annulation/contrepassation comptable symétrique et remplacer `activeTillLocks` en mémoire par verrous transactionnels Firestore.
   - *Modules :* `ServerInternalTransferEngine.ts`, `TillSessionDomain.ts`.

---

## P2 — Clôtures, Rapprochement, Paramètres & Reporting

7. **P2-01 : Seuil de tolérance configurable (`discrepancy_threshold`) & `max_limit_cents` sur `CashTill`**
   - *Modules :* `src/types/cashManagement.ts`, `BusinessSettingsService.ts`, `TillSessionDomain.ts`.

8. **P2-02 : Auto-clôture EOD (`auto_close_till_eod`) & convention UTC-5 fixe**
   - *Modules :* `functions/src/index.ts`, `src/utils/dateUtils.ts`.

9. **P2-03 : Relevés complets `TillStatement` / `SafeStatement`, exports PDF/CSV & vue comptes `1910`/`2910`**
   - *Modules :* `src/components/cash/CashConsole.tsx`, `CashManagementRepository.ts`.

---

## P3 — Optimisations & UX

10. **P3-01 : Délai d'inspection obligatoire de 3 secondes sur les modales d'approbation**
11. **P3-02 : Comparaison N vs N-1 sur les relevés de caisse/coffre et alerte UI sur taux `is_inherited`**
