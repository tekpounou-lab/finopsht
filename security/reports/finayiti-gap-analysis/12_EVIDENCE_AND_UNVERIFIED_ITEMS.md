# 12 — PREUVES, ANALYSE DES RISQUES & ÉLÉMENTS NON VÉRIFIÉS

## 1. Analyse des 12 Risques Architecturaux (avec preuves et confiance)

| # | Risque | Niveau | Confiance | Preuves observées |
|---|---|---|---|---|
| 1 | **Double source de vérité caisse ↔ GL** | **ÉLEVÉ** | Élevée | `balance_cents` stocké/muté (`ServerInternalTransferEngine.ts:738`, `TellerTransactionEngine.ts:475`), mais vérifié à la clôture (`TillSessionDomain.ts:652`). Risque si écriture client directe sur `cash_tills` (`firestore.rules:1263`). |
| 2 | **Double écriture comptable** | **MOYEN** | Élevée | Atténué par `idempotency_keys` dans `ServerInternalTransferEngine.ts`, mais `ledger_transactions` reste ouvert en création client (`firestore.rules:1455`). |
| 3 | **Transfert partiellement validé** | **FAIBLE** | Élevée | `ServerInternalTransferEngine.ts` utilise `runTransaction` atomique Admin SDK + Policy B sur `1910`. |
| 4 | **Concurrence sur les soldes** | **MOYEN** | Élevée | Transactions Firestore atomiques côté serveur ; `activeTillLocks` (`TillSessionDomain.ts:129`) est en mémoire uniquement (mono-instance). |
| 5 | **Réutilisation de demandes** | **FAIBLE** | Élevée | Statuts terminaux vérifiés (`TERMINAL_INTERNAL_TRANSFER_STATUSES`) + `idempotency_keys`. |
| 6 | **Approbation par le mauvais rôle** | **FAIBLE (sécurisé)** | Élevée | Politique P2 stricte (`CashTransferEngine.ts:379`, `ServerInternalTransferEngine.ts:79`) bloque tout teller (`HEAD_TELLER`, `MASTER_HEAD_TELLER`). |
| 7 | **Accès inter-tenant** | **FAIBLE** | Élevée | `isTenantScoped(getBusinessId(...))` dans `firestore.rules` + `resolveServerRouteTenant` dans `server.ts`. |
| 8 | **Clôture sans comptage** | **FAIBLE** | Élevée | `TillSessionDomain.ts:79-85` valide `denomination_breakdown` et `actual_closing_cents`. |
| 9 | **Écart non régularisé** | **MOYEN** | Moyenne | Compte `2910` utilisé (`TillSessionDomain.ts:786`), mais pas de `discrepancy_threshold` ni vue d'apurement `1910`/`2910` vérifiée. |
| 10 | **Conversion de devise incorrecte** | **MOYEN** | Moyenne | `CurrencyRateRepository.ts` supporte `auto_inherited` (`is_inherited: true`) sans alerte bloquante vérifiée. |
| 11 | **Perte d'audit trail** | **FAIBLE (caisse)** | Élevée | `forensic_logs` est `allow create, update, delete: if false` (`firestore.rules:646-647`), signé HMAC côté serveur. |
| 12 | **Incompatibilité Firestore (modèle SQL)** | **ÉLEVÉ (si portage littéral)** | Élevée | FINAYITI suppose PostgreSQL + RPC `get_till_balance` ; FINOPS doit rester sur Firestore + transactions Admin SDK. |

---

## 2. Éléments Non Vérifiés (`NOT_VERIFIED`) en Phase T0 (Read-Only)

Les points suivants n'ont pas été vérifiés en exécution dynamique ni lus ligne par ligne dans leur intégralité durant cette phase T0 et devront être contrôlés en Phase T1 :

1. **M8-02 (`SafeStatement`) :** existence et complétude d'un relevé dédié aux coffres dans `CashConsole.tsx` / `CashManagementRepository.ts`.
2. **M8-07 (Vue soldes `1910`/`2910`) :** présence d'un écran d'apurement comptable des comptes de transit dans `src/components/cash/` ou `src/components/ledger/`.
3. **M12-02 (`src/routes/transferRoutes.ts` & `serverApprovalRoutes.ts`) :** exécution complète des tests d'intégration API sur émulateur après les derniers commits.
4. **Détail interne de `CashConsole.tsx` :** vérification des exports PDF/CSV et vues `DailyClosures` dans le composant React complet.
