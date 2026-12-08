# 05 — GAP ANALYSIS : TRANSFERTS INTERNES & APPROBATIONS (Modules 4 & 5)

## 1. Flux de Transferts Internes (`ServerInternalTransferEngine.ts` & `src/routes/transferRoutes.ts`)

| Type FINAYITI | Support FINOPS | Preuve | Écart |
|---|---|---|---|
| **STT** (`branch_safe` → `teller_till`) | **Supporté** (`IMPLEMENTED_VERIFIED`) | `ServerInternalTransferEngine.ts` (`sourceType: "SAFE"`, `destinationType: "TILL"`), `POST /api/cash/transfers/internal/request` | Aucun sur la mécanique atomique |
| **TTS** (`teller_till` → `branch_safe`) | **Supporté** (`IMPLEMENTED_VERIFIED`) | `ServerInternalTransferEngine.ts` (`sourceType: "TILL"`, `destinationType: "SAFE"`) | Aucun |
| **STS local** (`branch_safe` A → `branch_safe` B) | **Supporté** (`IMPLEMENTED_VERIFIED`) | `ServerInternalTransferEngine.ts:108` (`SAFE -> SAFE` cross-approval Manager/Owner) | Aucun |
| **STS central** (`main_safe` → `branch_safe`) | **Absent** (`NOT_IMPLEMENTED`) | Pas d'entité `main_safe` distincte (`funding_category: "INTER_SAFE"` ou `"OWNER_INJECTION"` uniquement) | Créer distinction `main_safe` |

## 2. Atomicité, Idempotence & Politique 1910
- **Atomicité :** `ServerInternalTransferEngine` exécute des transactions Firestore Admin SDK (`runTransaction`) avec lecture préalable (`get-then-write`), revalidation du solde disponible au moment de l'exécution (Policy B sur `1910` : les fonds restent dans la source pendant `PENDING_APPROVAL`) et écriture GL double entrée.
- **Idempotence :** Verrous serveur via `idempotency_keys`.
- **Contrepassation :** Le statut `REJECTED` est implémenté ; une contrepassation complète post-exécution (`EXECUTED` → reversal atomique) reste à vérifier/compléter (`IMPLEMENTED_PARTIAL`).

## 3. Assignation, Ouverture & Réouverture (Module 4)
- **Réouverture :** `POST /api/cash/sessions/reopen` (`server.ts:1138`) + `TillSessionDomain.ts:58-74` (Maker-Checker strict).
- **Ouverture (`request_till_opening` / `approve_till_opening`) :** **Absente** comme route API dédiée dans `server.ts` (seuls `close` et `reopen` sont exposés dans `server.ts`).
- **Délai d'inspection UI 3 secondes :** non trouvé dans `src/components/cash/*` (`NOT_IMPLEMENTED`).
