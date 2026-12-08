# 00 — T2 EXECUTIVE SUMMARY : SPÉCIFICATION TECHNIQUE REMÉDIATION P0

- **Date :** 2026-12-07
- **Repository :** `tekpounou-lab/finopsht` (`main` @ `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`)
- **Modifications préexistantes préservées :** `package.json`, `package-lock.json`
- **Statut de la phase :** **READ-ONLY / SPÉCIFICATION UNIQUEMENT** (aucun code applicatif, règle Firestore, test ou donnée n'a été modifié).

---

## 1. Réconciliation des Décomptes T1 (Workstream A)

L'audit exhaustif T2 affine et corrige les décomptes de T1 en distinguant strictement **fichiers**, **fonctions** et **points d'écriture réels** :

| Cible | Fichiers producteurs | Fonctions productrices | Points d'écriture réels | Client SDK | Admin SDK |
|---|---:|---:|---:|---:|---:|
| **`cash_tills` / `branch_safes` (`balance_cents`)** | 9 | 14 | 18 | 9 | 9 |
| **`ledger_transactions`** | 11 | 19 | 21 | 13 | 8 |
| **Total combiné (fichiers uniques : 14)** | **14** | **33** | **39** | **22** | **17** |

*(Détail ligne par ligne dans `01_COMPLETE_WRITE_PATH_INVENTORY.md`.)*

---

## 2. Architecture Cible Spécifiée

- **Source de vérité (`A2 — Projection comptable contrôlée`) :** `ledger_transactions` (statuts comptables effectifs `POSTED` / `LOCKED`, hors `REVERSED`) constitue l'unique source de vérité comptable. `balance_cents` sur `cash_tills` et `branch_safes` reste une projection O(1) maintenue **exclusivement** par le backend Admin SDK dans la même transaction Firestore que l'écriture GL, et vérifiée à la clôture + réconciliation périodique.
- **Création comptable (`B1 — Backend propriétaire`) :** suppression de tous les producteurs Client SDK `ledger_transactions` (migration de `DashboardShell.tsx:431`, `EmployeeReceivableRepository.ts:145`, `PayrollRepository.ts:719,801`, `LedgerRepository.ts`, `TillSessionEngine.ts:395`, `TransferIntakeEngine.ts:93`, `TransferPayoutEngine.ts:366` vers des endpoints Express Admin SDK), puis verrouillage `allow create, update, delete: if false;` dans `firestore.rules`.
- **RBAC P2 préservé :** `MASTER_HEAD_TELLER` et `HEAD_TELLER` restent strictement interdits d'approuver/rejeter les transferts internes.
- **Concurrence serverless :** remplacement progressif d'`activeTillLocks` (mémoire locale) par des documents de verrouillage / clés d'idempotence transactionnels dans Firestore avec TTL.
