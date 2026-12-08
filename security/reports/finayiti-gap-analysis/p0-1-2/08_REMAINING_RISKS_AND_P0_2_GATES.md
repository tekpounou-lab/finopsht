# 08 — Risques résiduels et portes d'entrée P0-2

## 1. Risques résiduels hors périmètre P0-1.2

1. **Producteurs Client SDK toujours actifs** : tant que P0-2 n'a pas migré les écritures financières critiques côté client vers les endpoints backend utilisant `FinancialTransactionContext`, les chemins legacy existent encore dans l'application.
2. **Unicité de `businessReference` (`B-P1a`)** : le verrou transactionnel dédié par `(businessId, operation, businessReference)` doit être implémenté dans les endpoints P0-2 conformément à `BUSINESS_REFERENCE_UNIQUENESS_CONTRACT`.
3. **Signatures client legacy (`src/utils/forensicSignature.ts`)** : les journaux créés par les anciens dépôts client (`ForensicLogRepository.ts`, `SecurityRepository.ts`) restent sur le mécanisme client jusqu'à migration serveur.

## 2. Portes de validation obligatoires avant P0-2 (Go/No-Go)

- **Secret HMAC serveur** : configurer `FORENSIC_HMAC_SECRET_V2` (>= 32 caractères aléatoires) dans les secrets Vercel / environnement serveur avant d'exposer tout endpoint utilisant `FinancialTransactionContext`.
- **Revue `firestore.rules`** : planifier le durcissement des règles Firestore uniquement en coordination avec la bascule des producteurs P0-2.
- **Validation utilisateur** : feu vert explicite requis pour démarrer la Phase P0-2 (migration des producteurs comptables) ou pour commiter/déployer P0-1.2.
