# FINOPS ERP — GATE 13B : BADGE HMAC SECURITY HARDENING REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**Commit de référence (`HEAD`) :** `6ca32bc3a6f4c5edf38880d9c15dd745fa260663`  
**Verdict :** **`GATE 13B PASS`** *(durcissement applicatif, tests, compilation et audit Vercel complets ; provisionnement de `BADGE_HMAC_SECRET` sur Vercel requis avant tout déploiement Production)*

---

## 1. Diagnostic cryptographique (Phase 1 — READ-ONLY)

### 1.1 Format cryptographique exact attendu par le code

Inspection de `src/domains/staff/services/BadgeAdminService.ts` (`computeBadgeHmacSignature` et `verifyBadgeHmacSignature`) et de ses appelants (`src/domains/attendance/ServerAttendanceService.ts`, `server.ts`) :

- **Algorithme :** `HMAC-SHA256` via `crypto.createHmac("sha256", getBadgeHmacSecret())`.
- **Format de la clé consommée :** **chaîne UTF-8 trimée** passée directement à `crypto.createHmac("sha256", keyString)` (Node.js encode directement la chaîne en octets UTF-8 ; la clé n'est **ni** décodée hexadécimalement **ni** décodée Base64 avant le HMAC).
- **Format de génération recommandé pour Vercel :** chaîne hexadécimale de **64 caractères** issue de `crypto.randomBytes(32).toString("hex")` (32 octets = 256 bits d'entropie cryptographique réelle, aucun caractère spécial ni problème d'échappement).
- **Payload canonique signé (`securityVersion: 2`) :**
  ```text
  FINOPS_BADGE_V2|<badgeId>|<employeeId>|<businessId>|<branchId>|<ROLE_UPPER>|<nonce>|<issuedAt>
  ```
- **Format de la signature produite :** `hmac_<64_hex_chars>`.
- **Format du nonce :** `crypto.randomBytes(16).toString("hex")` (32 caractères hexadécimaux = 128 bits).
- **Comparaison :** `crypto.timingSafeEqual(Buffer.from(trimmed, "utf8"), Buffer.from(expected, "utf8"))` après vérification d'égalité des longueurs.
- **Compatibilité legacy :** les badges `securityVersion: 1` (antérieurs à Gate 12) restent vérifiés via comparaison `timingSafeEqual` contre `signature` / `tokenHash` afin de ne pas invalider les badges existants sans plan de migration.

### 1.2 Vulnérabilités identifiées avant remédiation

1. **Fallbacks inter-domaines et secret éphémère (`BadgeAdminService.ts:48-62`) :**
   - `getBadgeHmacSecret()` utilisait `BADGE_HMAC_SECRET || SESSION_SECRET || CSRF_SECRET`, mélangeant les domaines cryptographiques.
   - Seuil minimal trop faible (`length >= 16` sans vérification d'entropie réelle).
   - En l'absence de variable, un secret éphémère en mémoire (`EPHEMERAL_BADGE_HMAC_SECRET`) était généré silencieusement — y compris en Production serverless Vercel (invalidant les signatures à chaque cold start).
2. **Contournement de vérification HMAC par signature DB (`BadgeAdminService.ts:118-124`) :**
   - En cas d'échec de `computeBadgeHmacSignature()`, `verifyBadgeHmacSignature()` retombait sur une comparaison directe contre `badge.signature` stocké en base Firestore. Un changement de secret ou une falsification de métadonnées (`badge.id`) restait donc accepté si la signature stockée correspondait.
3. **Risque de downgrade `v2 -> v1` sur nonce/issuedAt invalide (`BadgeAdminService.ts:103`) :**
   - La condition `if (secVersion >= 2 && badge.nonce && badge.issuedAt)` laissait un badge `securityVersion: 2` sans `nonce` (ou avec un `nonce` malformé) retomber dans la branche legacy v1.

---

## 2. Fichiers modifiés et créés (Phases 2 & 3)

| Fichier | Type | Objet |
|---|---|---|
| `src/domains/staff/services/BadgeAdminService.ts` | Modifié | Suppression des fallbacks `SESSION_SECRET`/`CSRF_SECRET` et du secret éphémère ; validation fail-closed d'entropie >= 32 octets ; suppression du bypass DB-signature ; validation stricte `nonce`/`issuedAt` sans downgrade v2→v1 |
| `server.ts` | Modifié | Mapping HTTP `503` pour `BADGE_HMAC_SECRET_MISSING` et `BADGE_HMAC_SECRET_INVALID` dans `mapLedgerErrorToStatus` |
| `src/routes/attendanceRoutes.ts` | Modifié | Mapping HTTP `503` pour `BADGE_HMAC_SECRET_MISSING` et `BADGE_HMAC_SECRET_INVALID` dans `mapAttendanceErrorStatus` |
| `src/tests/unit/security/Gate13BBadgeHmacHardening.test.ts` | Créé | 10 tests dédiés couvrant toutes les exigences cryptographiques Gate 13B |
| `src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts` | Modifié | Ajout de `BADGE_HMAC_SECRET` en `beforeAll` + calcul de vraie signature HMAC sur le badge expiré `bdg_expired` (auparavant masqué par le bypass DB-signature supprimé) |
| `src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts` | Modifié | Ajout de `BADGE_HMAC_SECRET` en `beforeAll` |

> **Intégrité vérifiée :** `FORENSIC_HMAC_SECRET_V2`, `firestore.rules`, `firestore.indexes.json` et la configuration Vercel n'ont **pas** été modifiés. Aucun commit, push ou déploiement n'a été effectué.

---

## 3. Correctifs appliqués (Phase 2)

1. **`getBadgeHmacSecret()` strictement fail-closed et dédié :**
   - Lit exclusivement `env.BADGE_HMAC_SECRET`.
   - Aucun fallback vers `SESSION_SECRET`, `CSRF_SECRET` ou `FORENSIC_HMAC_SECRET_V2`.
   - Suppression définitive de `EPHEMERAL_BADGE_HMAC_SECRET`.
   - Lève `FinopsException("BADGE_HMAC_SECRET_MISSING", ...)` si absent/vide.
   - Validation d'entropie minimale de **32 octets réels** (`FinopsException("BADGE_HMAC_SECRET_INVALID", ...)` si violée) :
     - Aucun espace / caractère de contrôle (`/\s/`) et rejet des motifs placeholder (`changeme`, `placeholder`, `replace_me`, `default_secret`, `dummy`, `example`, etc.).
     - Minimum `32` octets UTF-8 (`Buffer.byteLength(raw, "utf8") >= 32`).
     - Si chaîne purement hexadécimale (`/^[0-9a-fA-F]+$/`) : minimum **64 caractères** (32 octets = 256 bits).
     - Si chaîne Base64 paddée (`/^[A-Za-z0-9+/]+={1,2}$/`) : minimum **32 octets décodés**.
     - Minimum **8 caractères distincts** (rejet des chaînes triviales répétitives type `"a".repeat(64)`).
   - Aucun secret (ni préfixe/fragment) n'est inclus dans les erreurs, logs ou réponses API.
2. **`verifyBadgeHmacSignature()` durci :**
   - Suppression du contournement comparant `candidateSignature` à `badge.signature` stocké en DB pour `securityVersion >= 2`.
   - Validation stricte du nonce (`isValidBadgeNonce` : `/^[0-9a-f]{32,64}$/i`) et de `issuedAt` ISO valide pour `securityVersion >= 2` — rejet immédiat sans jamais rétrograder vers la branche v1.
   - Conservation de `crypto.timingSafeEqual` (après contrôle d'égalité des longueurs de buffers UTF-8).
   - Conservation de la compatibilité legacy `securityVersion: 1` (aucune invalidation de badges historiques).
3. **Propagation HTTP fail-closed (`503 Service Unavailable`) :**
   - `BADGE_HMAC_SECRET_MISSING` et `BADGE_HMAC_SECRET_INVALID` retournent HTTP `503` sur `/api/staff/badges/*` (`server.ts`) et `/api/attendance/*` (`src/routes/attendanceRoutes.ts`).

---

## 4. Résultats des tests et validations (Phase 3)

| Suite / Commande | Résultat | Détails |
|---|---|---|
| `src/tests/unit/security/Gate13BBadgeHmacHardening.test.ts` | **PASS** (10/10) | Clés valides hex/base64/utf8, échec fermé prod absent, rejet clés invalides/faible entropie sans fuite, refus `SESSION_SECRET` seul, refus `CSRF_SECRET` seul, indépendance `FORENSIC_HMAC_SECRET_V2`, rejet secret différent (sans bypass DB), rejet signature altérée, rejet nonce invalide/absent & badge expiré, espionnage `crypto.timingSafeEqual` |
| `src/tests/unit/security/Gate12AttendanceSecurityAndAntiSpoofing.test.ts` | **PASS** (9/9) | Non-régression RBAC, anti-spoofing, badges HMAC v2 et justificatifs |
| `src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts` | **PASS** (4/4) | Non-régression génération, rotation, scan, révocation, expiration |
| `src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts` | **PASS** (13/13) | Non-régression bout-en-bout API badges + check-in |
| **Total Vitest ciblé** | **36/36 PASS** | `VITEST_EXIT=0` (`6.60s`) |
| `npx tsc --noEmit` | **PASS** | `TSC_EXIT=0` (0 erreur TypeScript) |
| `npm run build` | **PASS** | `BUILD_EXIT=0` (Vite `1m 15s`, `dist/server.cjs` `1.6mb`, `api/_server.cjs` `1.6mb`) |

---

## 5. Audit de configuration Vercel — Noms uniquement (Phase 4)

Commande exécutée (lecture seule des noms et portées uniquement, aucune valeur lue ni affichée) : `npx vercel env ls` sur `tekpounou-labs-projects/finopsht`.

| Variable | Type | Scopes Vercel constatés | Statut Gate 13B |
|---|---|---|---|
| `BADGE_HMAC_SECRET` | — | **ABSENTE** (`Production`, `Preview`, `Development`) | **À PROVISIONNER OBLIGATOIREMENT** avant déploiement |
| `FORENSIC_HMAC_SECRET_V2` | Secret (`Hidden`) | `Production` | **INCHANGÉ / INDÉPENDANT** |
| `SESSION_SECRET` | Secret (`Hidden`) | `Production`, `Preview`, `Development` | **NON UTILISÉ** pour les badges |
| `CSRF_SECRET` | Secret (`Hidden`) | `Production`, `Preview`, `Development` | **NON UTILISÉ** pour les badges |

### Procédure sécurisée d'ajout sur Vercel (à exécuter sur autorisation)

1. Générer localement une clé cryptographique dédiée de 256 bits (64 caractères hexadécimaux) sans l'enregistrer dans le dépôt ni dans les logs :
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. Provisionner `BADGE_HMAC_SECRET` dans Vercel **Production** (et **Preview** avec une clé distincte pour l'isolation d'environnement ; optionnellement **Development** pour `vercel dev`) :
   ```powershell
   npx vercel env add BADGE_HMAC_SECRET production
   npx vercel env add BADGE_HMAC_SECRET preview
   ```
3. Vérifier la présence du nom uniquement :
   ```powershell
   npx vercel env ls
   ```
4. Ne jamais modifier `FORENSIC_HMAC_SECRET_V2`, ne jamais commiter `.env*`, et ne déclencher le déploiement Vercel qu'**après** confirmation de la présence de `BADGE_HMAC_SECRET` sur `Production`.

---

## 6. Risques résiduels et plan de déploiement

### Risques résiduels
- **Dépendance au provisionnement Vercel :** tant que `BADGE_HMAC_SECRET` n'est pas configuré dans Vercel Production, tout déploiement de ce code fera légitimement échouer (HTTP `503 BADGE_HMAC_SECRET_MISSING`) la génération et la vérification des badges `securityVersion: 2` (comportement fail-closed voulu).
- **Environnements locaux (`npm run dev` / tests manuels) :** les développeurs devront définir `BADGE_HMAC_SECRET` (>= 32 octets d'entropie) dans leur `.env.local` local non suivi par Git.
- **Badges legacy v1 :** les badges antérieurs à Gate 12 (`securityVersion: 1`) restent lisibles/vérifiables sans rotation forcée ; une rotation progressive vers v2 pourra être planifiée ultérieurement si souhaité.

### Plan de déploiement contrôlé (hors périmètre Gate 13B, en attente d'autorisation)
1. Provisionner `BADGE_HMAC_SECRET` dans Vercel (`Production` + `Preview`) selon la procédure Section 5.
2. Réaliser un commit isolé regroupant Gate 13A.1 + Gate 13B après revue du diff final (`git diff --stat`).
3. Pousser sur `origin/main` et vérifier le déploiement Vercel Production + `/api/health` + test smoke authentifié sur `/api/staff/badges/verify`.
4. Conserver `FORENSIC_HMAC_SECRET_V2`, `firestore.rules` et `firestore.indexes.json` strictement inchangés.
