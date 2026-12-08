# 00 — EXECUTIVE SUMMARY : GAP ANALYSIS FINAYITI → FINOPS ERP (Phase T0)

- **Date :** 2026-12-07
- **Repository :** `tekpounou-lab/finopsht`
- **Branche :** `main`
- **HEAD vérifié :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4` (`31c91b8`)
- **Modifications préexistantes préservées :** `package.json`, `package-lock.json`
- **Périmètre :** Analyse comparative **strictement READ-ONLY** entre la spécification fonctionnelle FINAYITI (Modules 1 à 11) et l'implémentation réelle de FINOPS ERP. Aucun code applicatif, aucune règle Firestore, aucune donnée Production et aucune dépendance n'ont été modifiés.

---

## 1. Synthèse Quantitative de la Matrice (48 exigences évaluées)

| Statut | Nombre | Pourcentage |
|---|---:|---:|
| `IMPLEMENTED_VERIFIED` | 14 | 29.2 % |
| `IMPLEMENTED_PARTIAL` | 17 | 35.4 % |
| `UI_ONLY` | 0 | 0.0 % |
| `BACKEND_ONLY` | 1 | 2.1 % |
| `NOT_IMPLEMENTED` | 9 | 18.8 % |
| `CONFLICT_WITH_EXISTING_RBAC` | 3 | 6.3 % |
| `NOT_VERIFIED` | 4 | 8.3 % |
| **Total** | **48** | **100.0 %** |

---

## 2. Écarts Architecturaux & Métier Majeurs

1. **Solde Stocké vs Zéro Solde Stocké (P0 Comptable) :**
   - *FINAYITI* interdit tout solde stocké et calcule les soldes en temps réel par agrégation du Grand Livre (`get_till_balance`).
   - *FINOPS* stocke et mute `balance_cents` dans `cash_tills` et `branch_safes` (`ServerInternalTransferEngine.ts`, `TellerTransactionEngine.ts`, `TillSessionDomain.ts`) avec recalcul de contrôle à la clôture (`TillSessionDomain.ts:652`).
2. **Conflit RBAC sur l'Approbation des Transferts Internes (P0 Sécurité / `CONFLICT_WITH_EXISTING_RBAC`) :**
   - *FINAYITI* attribue à `HEAD_TELLER` (STT/TTS) et `MASTER_HEAD_TELLER` (`STS` / `main_safe`) l'approbation de transferts.
   - *FINOPS* applique la **politique P2 stricte** (`operationalProfilePolicy.ts:20-25`, `CashTransferEngine.ts:379`, `ServerInternalTransferEngine.ts:79-84`) : **aucun rôle teller** (`HEAD_TELLER`, `MASTER_HEAD_TELLER`, etc.) ne peut approuver/rejeter un transfert interne ; seuls `MANAGER`, `OWNER`, `ADMIN`, `SUPER_ADMIN` y sont habilités.
3. **Comptes de Transit 1910 / 2910 Inversés par Rapport à FINAYITI (P0 Comptable) :**
   - *FINAYITI* définit `1910` = Transit Écart HTG et `2910` = Transit Écart USD.
   - *FINOPS* (`cashAccountMapping.ts:19-34`) utilise `1910` pour le **Transit Virement Interne de Fonds (STT/TTS/STS)** et `2910` pour le **Compte d'Attente Écarts de Caisse (HTG et USD)**.
4. **Absence d'Entité `main_safe` Distincte (P1 Architecture) :**
   - `BranchSafe` (`branch_safes`) couvre les coffres sans distinction formelle entre coffre de succursale (`branch_safe`) et coffre central (`main_safe`).
5. **Surface Client Firestore `ledger_transactions` et `cash_tills` (P0 Sécurité) :**
   - `firestore.rules:1455` permet encore `allow create` sur `ledger_transactions` à tout `isNonAuditorTenantMember`, alors que `internal_transfers` (`L1305`) et `teller_transactions` (`L1312`) sont verrouillés Admin SDK uniquement.
   - `cash_tills` (`L1262-1267`) et `branch_safes` (`L1284-1289`) autorisent encore des écritures directes côté client via `isTenantAdminOrManager` / `isBranchScopedCashAuthorizedUpdate`.
6. **Workflow d'Ouverture / Réouverture / EOD / Tolérance (P1–P2) :**
   - Pas d'endpoint serveur dédié `request_till_opening` / `approve_till_opening` dans `server.ts` (seuls `/api/cash/sessions/close` et `/api/cash/sessions/reopen` existent).
   - Pas de job automatisé `auto_close_till_eod` ni de `discrepancy_threshold` configuré dans `company_settings` vérifié bout-en-bout.

---

## 3. Recommandation Stratégique

Conserver intégralement **Cloud Firestore + Firebase Admin SDK + Express** (pas de migration PostgreSQL) et faire évoluer les moteurs transactionnels existants (`ServerInternalTransferEngine`, `TillSessionAdminService`, `TillSessionDomain`, `CashAccountMapping`) en verrouillant les écritures directes client sur `ledger_transactions`, `cash_tills` et `branch_safes`, tout en respectant strictement la restriction P2 interdisant à `MASTER_HEAD_TELLER` d'approuver les transferts internes.
