# 08 — GAP ANALYSIS : REPORTING & AUDIT TRAIL (Modules 8 & 9)

## 1. Reporting Trésorerie (Module 8)
- **Modèles présents :** `TillStatement` et `TillStatementMovement` (`src/types/cashManagement.ts:167-198`) prévoient `openingBalanceCents`, `totalInflowsCents`, `totalOutflowsCents`, `closingBalanceCents` et `running_balance_cents`.
- **Écarts identifiés :**
  - `SafeStatement` dédié aux coffres non vérifié dans `CashConsole.tsx` (`NOT_VERIFIED`).
  - Comparaison de période **N vs N-1** absente (`NOT_IMPLEMENTED`).
  - Vue dédiée aux **soldes des comptes de transit `1910`/`2910`** non localisée (`NOT_VERIFIED`).
  - Les bibliothèques d'export (`jspdf`, `jspdf-autotable`, `papaparse`) sont installées dans `package.json`, mais la génération PDF/CSV spécifique à `TillStatement` et un journal consolidé `DailyClosures` restent à vérifier/compléter (`IMPLEMENTED_PARTIAL`).

## 2. Audit Trail (Module 9)
- **`forensic_logs` (`firestore.rules:643-648`) :** Immuabilité stricte garantie (`allow create, update, delete: if false` côté client ; écritures uniquement via Admin SDK avec signature HMAC `v2_server` dans `ServerInternalTransferEngine.ts` et `ServerTransferPayoutEngine.ts`), enregistrant `beforeState`/`afterState`, acteur, horodatage, `business_id`, `branch_id`, `currency`.
- **`enterprise_audit_logs` (`firestore.rules:650-655`) :** Autorise encore `allow create` côté client (`canCreateAuditLog`), ce qui constitue une surface plus faible que `forensic_logs` (ne pas l'utiliser comme source de vérité financière).
- **Couverture manquante :** Journalisation structurée des réassignations d'agents sur une caisse et des refus d'ouverture.
