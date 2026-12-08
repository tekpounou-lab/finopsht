# 06 — Revue de compatibilité et non-régression

- **Fichiers et lignes examinés :**
  - `src/utils/forensicSignature.ts` (`L1-56`)
  - `src/repositories/ForensicLogRepository.ts` (`L30-115`)
  - `src/repositories/SecurityRepository.ts` (`L205-230`)

---

## 1. Résultats de compatibilité

1. **`src/utils/forensicSignature.ts` (`L1-56`) :**
   - Resté intact pendant P0-1.2.
   - Continue d'exposer `getForensicHMACSecretKey`, `computeHMACSignature` et `computeSHA256Signature` pour les appelants existants côté client/navigateur (`ForensicLogRepository.ts`, `SecurityRepository.ts`).
   - Aucune régression ni erreur d'exécution introduite côté client où `FORENSIC_HMAC_SECRET_V2` est absent.
2. **`ForensicLogRepository.ts` (`L30-115`) & `SecurityRepository.ts` (`L205-230`) :**
   - Aucune rupture de signature ou de contrat observée.
   - `ForensicLogRepository.verifyLogSignature` continue de déléguer à `/api/audit/verify-log` côté navigateur et de calculer localement côté Node/fallback.
3. **Dette technique identifiée (hors périmètre P0-1.2, préexistante) :**
   - `forensicSignature.ts` contient toujours la clé par défaut `"FINOPS_SECURE_FORENSIC_MASTER_KEY_2026"` (`L10`) et un repli 32-bit `HMAC_SEAL_` (`L44-51`) pour les écritures client legacy. Ce chemin devra être décommissionné progressivement lorsque les producteurs d'audit client seront migrés côté serveur.
4. **Tests RBAC existants :**
   - `RbacStep1PermissionMatrices.test.ts` (18/18 PASS) et `RbacStep3MasterHeadTellerSecurity.test.ts` (35/35 PASS) confirment l'absence de régression sur les matrices de rôles.
