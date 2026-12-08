# 06 — OPTIONS DE REMÉDIATION P0 (SANS CODAGE)

## 1. Problème A : Source de Vérité des Soldes (`balance_cents`)

| Critère | Option A1 — Solde dérivé pur du Grand Livre | Option A2 — Projection comptable contrôlée (Recommandée) |
|---|---|---|
| **Principe** | Supprimer `balance_cents` ou le rendre purement indicatif ; calculer le solde en sommant `ledger_transactions` à chaque lecture. | Conserver `balance_cents` comme projection atomique mise à jour **exclusivement par l'Admin SDK** dans la même transaction Firestore que l'écriture GL, et interdire toute écriture client de `balance_cents`. |
| **Avantages** | Élimine physiquement toute désynchronisation stockée. | Compatible O(1) avec Firestore (évite des milliers de lectures GL à chaque opération guichet), préserve la structure existante de `ServerInternalTransferEngine` et `TillSessionDomain`. |
| **Risques / Coûts** | Coût Firestore prohibitif en lectures (`N` documents par solde) et risque de latence/quota. | Nécessite de verrouiller 100 % des écritures client `balance_cents` et d'exécuter une réconciliation périodique GL ↔ `balance_cents`. |

**Recommandation A2 (détails) :**
- **Fichiers :** `firestore.rules` (`L1259-1301`), `CashTransferEngine.ts`, `TellerTransactionEngine.ts`, `CashManagementRepository.ts`.
- **Changements :** dans `firestore.rules`, interdire toute création client avec `balance_cents != 0` et interdire toute modification client de `balance_cents`, `currency`, `linked_account_code` (ou passer `cash_tills`/`branch_safes`/`till_sessions` en écritures financières Admin SDK uniquement).
- **Compatibilité & Rollback :** 100 % rétrocompatible avec les documents existants ; rollback immédiat via redéploiement de `firestore.rules`.

---

## 2. Problème B : Création des Écritures Comptables (`ledger_transactions`)

| Critère | Option B1 — Création exclusivement backend (Recommandée) | Option B2 — Workflow client encadré (`PENDING` → Admin SDK) |
|---|---|---|
| **Principe** | `allow create, update, delete: if false;` dans `firestore.rules` sur `ledger_transactions`. Toute écriture passe par API Express Admin SDK. | Client autorisé à créer uniquement `status: "PENDING"` avec schéma strict ; backend valide et promeut en `POSTED`. |
| **Avantages** | Garantie absolue d'intégrité GL, validation serveur des comptes, montants, devises, Maker-Checker et signature HMAC. | Migration progressive si des écrans client écrivent encore directement. |
| **Risques / Coûts** | Nécessite de migrer `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `PayrollRepository.ts:719,801` et `LedgerRepository.ts` vers des routes API serveur. | Complexité accrue (deux états, risque que des lecteurs lisent des `PENDING` non validés). |

**Recommandation B1 (avec transition courte si nécessaire) :**
1. Créer/utiliser les endpoints Express Admin SDK pour les écritures manuelles, avances et paie encore côté client.
2. Durcir immédiatement `firestore.rules:1455-1456` : bloquer les écritures directes `status: "POSTED"` / `LOCKED` et interdire la modification des écritures `POSTED`/`LOCKED`, puis verrouiller `allow create, update, delete: if false;` dès que les 4 producteurs client sont migrés.
3. Conserver la politique P2 interdisant à `MASTER_HEAD_TELLER` / `HEAD_TELLER` d'approuver les transferts internes.
