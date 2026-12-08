# 02 — Remédiation C-P1 : Liaison d'acteur sur l'idempotence (`PersistentIdempotencyService.ts`)

## 1. Problème identifié (P0-1.1)

Une clé d'idempotence déjà complétée (`COMPLETED`) ou en cours (`IN_PROGRESS`) pour un même `businessId` et une même `operation` pouvait être rejouée ou interceptée par un second acteur (`uid_actor_2`) au sein du même tenant si seul `idempotencyKey` était vérifié.

## 2. Correction implémentée

Dans `src/domains/accounting/security/PersistentIdempotencyService.ts` (`evaluateInTransaction`) :

- Validation stricte de la présence d'un `actorUid` non vide.
- Lorsqu'un document `idempotency_keys/{docId}` existe déjà :
  - Vérification prioritaire `existing.actor_uid !== params.actorUid.trim()`.
  - En cas de divergence d'acteur, rejet immédiat avec `FinopsException("IDEMPOTENCY_ACTOR_MISMATCH", "Cette clé d'idempotence est liée à un autre utilisateur.")` **avant** tout retour de `REPLAY_COMPLETED` ou réévaluation de bail `IN_PROGRESS`.
- L'isolation multi-tenant reste assurée par la construction de l'identifiant de document incluant `businessId`.

## 3. Preuves de test

- Tests unitaires (`P01AccountingSecurityFoundations.test.ts` — `C-P1`) : PASS (rejet `IDEMPOTENCY_ACTOR_MISMATCH` pour un second acteur même tenant ; isolation `PROCEED` pour un autre tenant).
- Test d'intégration Émulateur Firestore (`e2e-p01-emulator.ts`) : PASS (rejet réel sur document Firestore `idempotency_keys` lors d'une tentative par `e2e_p01_other_actor`).
