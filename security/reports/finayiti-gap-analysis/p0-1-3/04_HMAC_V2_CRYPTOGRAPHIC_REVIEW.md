# 04 — Revue cryptographique HMAC V2 (`FinancialAuditService.ts`)

- **Constat initial :** `E-P1`
- **Fichier et lignes examinés :** `src/domains/accounting/security/FinancialAuditService.ts` (`L1-180`)

---

## 1. Contrôles vérifiés

1. **Absence de secret codé en dur et validation fail-closed (`L53-78`) :**
   - `resolveStrictServerHmacSecret` lit `env.FORENSIC_HMAC_SECRET_V2 || env.FORENSIC_HMAC_SECRET`.
   - Aucun secret par défaut. Absent -> `FORENSIC_SECRET_MISSING`. Longueur < 32 (`MIN_HMAC_SECRET_LENGTH = 32`) -> `FORENSIC_SECRET_TOO_SHORT`.
   - Les messages d'erreur n'incluent jamais la valeur du secret.
2. **Calcul HMAC-SHA256 sans fallback faible (`L84-127`) :**
   - Vérifie `cryptoProvider?.subtle`, `importKey` et `sign` -> sinon lève `FORENSIC_CRYPTO_UNAVAILABLE`.
   - En cas d'échec WebCrypto -> lève `FORENSIC_SIGNING_FAILED`. Aucun repli 32-bit.
   - Retourne un digest hexadécimal de 64 caractères (`SHA-256`).
3. **Distinction des anciennes signatures faibles (`L80-82`) :**
   - `isLegacyWeakSignature(signature)` détecte le préfixe `HMAC_SEAL_`. Les signatures `HMAC_SEAL_*` ne sont jamais générées ni promues en `v2_server`.
4. **Nettoyage des données sensibles (`L145-166`) :**
   - `stripSensitiveFields` et `LogSanitizer.sanitizeString` assainissent `details`, `beforeState`, `afterState`.

---

## 2. Écarts / Limites identifiés

| ID | Description | Scénario d'exploitation potentiel | Gravité | Statut |
|---|---|---|---|---|
| **D-13-1** | `resolveStrictServerHmacSecret` accepte `FORENSIC_HMAC_SECRET` en repli si `FORENSIC_HMAC_SECRET_V2` est absent (`L58-59`). | Si un environnement serveur réutilise le même secret legacy `FORENSIC_HMAC_SECRET` que les anciens flux client/legacy (`forensicSignature.ts`), la séparation cryptographique des domaines V1/V2 est réduite. **Recommandation P0-2 :** exiger `FORENSIC_HMAC_SECRET_V2` distinct sur Vercel. | **P2** | **PARTIAL** |
| **D-13-2** | `computeStrictHmacV2` (`L97-102`) trie uniquement les clés de premier niveau (`Object.keys(data).sort()`). | Si `beforeState` ou `afterState` est re-sérialisé lors d'une vérification ultérieure avec un ordre de clés imbriquées différent, la vérification HMAC stricte pourrait diverger. | **P3** | **PARTIAL** |
| **D-13-3** | Stratégie de rotation de clé : `keyVersion: "v2_server"` est enregistré (`L165`), mais un mécanisme de vérification multi-versions (`v2` -> `v3`) lors d'une rotation future n'est pas encore implémenté dans `FinancialAuditService`. | Nécessitera un index de clés par `keyVersion` côté vérificateur avant toute rotation en production. | **P3** | **NOT_VERIFIED** |

---

## 3. Preuves observées

- Lecture complète de `FinancialAuditService.ts` (`L1-180`).
- Exécution P0-1.3 de `P01AccountingSecurityFoundations.test.ts` (`E-P1` : PASS).
- Aucun secret réel lu ou affiché dans les tests ou rapports.
