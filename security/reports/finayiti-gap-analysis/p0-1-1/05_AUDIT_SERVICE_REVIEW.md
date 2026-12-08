# 05 — AUDIT E : `FinancialAuditService.ts`

- **Fichier :** `src/domains/accounting/security/FinancialAuditService.ts` (`L1-L78`)
- **Dépendance réutilisée :** `src/utils/forensicSignature.ts` (`L1-L56`)
- **Verdict composant :** **`READY_WITH_LIMITATIONS`**

## 1. Contrôles Vérifiés (`PASS`)
- `actorId`, `actorRole`, `business_id` et `timestamp` sont injectés depuis `AuthenticatedUser` et l'horloge UTC serveur (`L49-L66`), jamais depuis le payload client.
- Rédaction des secrets/tokens (`SENSITIVE_KEY_PATTERN` + `LogSanitizer.sanitizeArgs` → `[REDACTED_SENSITIVE_FIELD]`) sans altérer les montants, comptes ou références métier.
- Compatible avec `forensic_logs` (`keyVersion: "v2_server"`, écrit uniquement via Admin SDK, `firestore.rules:646` bloque toute écriture/suppression client).

## 2. Constats & Limitations
| ID | Gravité | Fichier & Lignes | Preuve & Impact | Statut |
|---|---|---|---|---|
| **E-P1** | **P1** | `src/utils/forensicSignature.ts:5-12,39-51` | Si `crypto.subtle` échoue ou est indisponible, `computeHMACSignature` bascule **silencieusement** sur un hash non cryptographique 32 bits (`"HMAC_SEAL_..."`). De plus, si `FORENSIC_HMAC_SECRET_V2` / `FORENSIC_HMAC_SECRET` est absent en environnement, `getForensicHMACSecretKey` utilise une clé par défaut codée en dur (`"FINOPS_SECURE_FORENSIC_MASTER_KEY_2026"`). | `PARTIAL` |
