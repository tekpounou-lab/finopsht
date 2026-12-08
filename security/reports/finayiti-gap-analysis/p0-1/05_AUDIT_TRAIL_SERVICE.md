# 05 — MODULE E : `FinancialAuditService`

- **Statut :** `IMPLEMENTED` / `TESTED`
- **Fichier :** `src/domains/accounting/security/FinancialAuditService.ts` (`L1-L78`)
- **Réutilisation :** `computeHMACSignature` & `getForensicHMACSecretKey` (`src/utils/forensicSignature.ts`), `LogSanitizer` (`src/services/security/LogSanitizer.ts`).
- **Garanties (`buildSignedRecord` L40-L77) :**
  - Signé HMAC (`keyVersion: "v2_server"`), horodatage UTC serveur, `actorId` et `actorRole` issus du contexte serveur vérifié (`AuthenticatedUser`).
  - Rédaction automatique de `token`, `idToken`, `access_token`, `refresh_token`, `cookie`, `authorization`, `secret`, `password`, `privateKey`, `apiKey` via `stripSensitiveFields` + `LogSanitizer.sanitizeArgs` (`[REDACTED_SENSITIVE_FIELD]`).
  - Format compatible avec les journaux `forensic_logs` existants (`TillSessionAdminService`).
