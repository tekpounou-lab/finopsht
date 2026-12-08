# 04 — Remédiation E-P1 : Signature HMAC V2 fail-closed (`FinancialAuditService.ts`)

## 1. Problème identifié (P0-1.1)

La génération de signature d'audit devait être strictement **fail-closed** côté serveur : aucun secret codé en dur, aucun repli vers un hash faible 32-bit (`HMAC_SEAL_*`), et aucune fuite de clé secrète dans les erreurs ou journaux.

## 2. Correction implémentée

Dans `src/domains/accounting/security/FinancialAuditService.ts` :

- `resolveStrictServerHmacSecret(businessId, env)` :
  - Lit `FORENSIC_HMAC_SECRET_V2` ou `FORENSIC_HMAC_SECRET`.
  - Si absent ou vide -> lève `FinopsException("FORENSIC_SECRET_MISSING", ...)`.
  - Si longueur < `MIN_HMAC_SECRET_LENGTH` (32 caractères) -> lève `FinopsException("FORENSIC_SECRET_TOO_SHORT", ...)` sans jamais inclure la valeur du secret dans le message.
- `computeStrictHmacV2(data, secretKey, cryptoProvider)` :
  - Vérifie la disponibilité de `cryptoProvider?.subtle` -> sinon lève `FinopsException("FORENSIC_CRYPTO_UNAVAILABLE", ...)`.
  - Calcule un HMAC-SHA256 canonique (clés triées) encodé en 64 caractères hexadécimaux.
  - En cas d'échec WebCrypto -> lève `FinopsException("FORENSIC_SIGNING_FAILED", ...)`.
- `isLegacyWeakSignature(signature)` : détecte le format historique `HMAC_SEAL_*` pour audit/migration.

## 3. Compatibilité Client SDK préservée

L'inspection du dépôt a confirmé que `src/utils/forensicSignature.ts` est appelé côté navigateur par `src/repositories/ForensicLogRepository.ts` et `src/repositories/SecurityRepository.ts`, où les variables serveur `FORENSIC_HMAC_SECRET_V2` ne sont pas disponibles. `src/utils/forensicSignature.ts` a donc été laissé intact pour ne pas casser le client pendant P0-1.2 ; toute l'infrastructure serveur P0-1/P0-2 utilise exclusivement `FinancialAuditService`.

## 4. Prérequis de déploiement P0-2 / Production

Avant d'activer P0-2 en production ou staging Vercel, la variable d'environnement serveur `FORENSIC_HMAC_SECRET_V2` (minimum 32 caractères aléatoires) **doit** être configurée sur Vercel/Node.js ; à défaut, toute opération passant par `FinancialTransactionContext` échouera proprement en mode fail-closed (`FORENSIC_SECRET_MISSING`).
