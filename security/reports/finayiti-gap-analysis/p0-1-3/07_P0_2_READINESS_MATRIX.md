# 07 — Matrice de préparation P0-2 (`READY_WITH_LIMITATIONS`)

| Critère de passage P0-2 | État observé P0-1.3 | Verdict | Conditions / Portes P0-2 |
|---|---|---|---|
| **Aucun P0 ouvert** | 0 constat P0 dans les 5 modules | **PASS** | — |
| **Aucun P1 critique sur contrepassation atomique** | `executeReversal` atomique (lecture préalable, statut `REVERSED`, audit HMAC V2, idempotence) | **PASS** | En P0-2, générer `reversalTxId` côté serveur ou lire `reversalRef` avant `set` (`C-13-1`). |
| **Aucun contournement d'autorisation de branche** | `MISSING_BRANCH_SCOPE` forcé sur opérations non-`LEDGER_READ` | **PASS** (écritures) / **PARTIAL** (`LEDGER_READ`) | En P0-2, filtrer les requêtes `LEDGER_READ` par `actor.branch_id` pour les rôles branch-scoped (`A-13-1`). |
| **Aucun rejeu idempotent entre acteurs** | `IDEMPOTENCY_ACTOR_MISMATCH` avant `REPLAY_COMPLETED` et `IN_PROGRESS` | **PASS** | En P0-2, toujours passer `auth.uid` (déjà trimmé par `BackendAuthorizationService`). |
| **Aucun fallback cryptographique faible** | `FinancialAuditService` fail-closed (`FORENSIC_SECRET_MISSING`, `FORENSIC_SECRET_TOO_SHORT`, `FORENSIC_CRYPTO_UNAVAILABLE`) | **PASS** | Configurer `FORENSIC_HMAC_SECRET_V2` (>= 32 car.) dédié sur Vercel avant activation (`D-13-1`). |
| **Contrat `businessReference` & `rawClientPayload`** | `BUSINESS_REFERENCE_UNIQUENESS_CONTRACT` explicite | **PASS** | En P0-2, verrouiller `(businessId, op, businessReference)` en transaction et passer `rawClientPayload`. |
| **Concurrence distribuée multi-instance Vercel** | Non testable en environnement local/émulateur | **NOT_VERIFIED** | Validation en staging/canary avec contention multi-instances lors de P0-2. |

**Décision de passage :** **`READY_WITH_LIMITATIONS`** — Les fondations P0-1.2 sont suffisamment sûres pour autoriser le démarrage de P0-2, sous réserve d'appliquer strictement les 5 gardes P2 ci-dessus dans chaque endpoint P0-2.
