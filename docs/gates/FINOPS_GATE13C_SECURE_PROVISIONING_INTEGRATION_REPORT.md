# FINOPS ERP — GATE 13C : SECURE HMAC PROVISIONING & CONTROLLED INTEGRATION REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**Verdict final :** **`GATE 13C PASS`**

---

## 1. Synthèse Git (SHA avant et après)

| Élément | Valeur vérifiée |
|---|---|
| SHA avant (`HEAD` / `origin/main`) | `6ca32bc3a6f4c5edf38880d9c15dd745fa260663` |
| SHA après (`HEAD` local) | `b8b4201bc9a58fff23c652832607aa24add5118b` |
| SHA après (`origin/main` distant) | `b8b4201bc9a58fff23c652832607aa24add5118b` |
| Message de commit | `fix(security): harden badge HMAC-SHA256 secret and stabilize Gate 12 emulator harness` |
| Push | Normal (`git push origin main`, sans `--force`), `6ca32bc..b8b4201 main -> main`, exit `0` |

### Fichiers intégrés (7 fichiers exacts — Gate 13A.1 + Gate 13B)

| Statut | Fichier |
|---|---|
| `M` | `server.ts` |
| `M` | `src/domains/staff/services/BadgeAdminService.ts` |
| `M` | `src/routes/attendanceRoutes.ts` |
| `M` | `src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts` |
| `A` | `src/tests/unit/security/Gate13BBadgeHmacHardening.test.ts` |
| `M` | `src/tests/unit/staff/BadgeAttendanceProductionFix.test.ts` |
| `M` | `src/tests/unit/staff/BadgeLifecycleAndScanner.test.ts` |

- **Volume :** `7 files changed, 446 insertions(+), 38 deletions(-)`.
- **`git diff --cached --check` :** PASS (0 anomalie).
- **Exclusions vérifiées :** aucun `.env` / `.env.local`, aucun secret, aucun rapport non suivi, aucune modification de `firestore.rules`, `firestore.indexes.json` ou `FORENSIC_HMAC_SECRET_V2`.

---

## 2. Provisionnement sécurisé de `BADGE_HMAC_SECRET` sur Vercel (Phase 2)

Deux clés cryptographiques **indépendantes** de 256 bits (64 caractères hexadécimaux générés par `crypto.randomBytes(32).toString("hex")`) ont été injectées directement via `stdin` vers `npx vercel env add BADGE_HMAC_SECRET --sensitive --yes`, sans jamais afficher, enregistrer ni journaliser leur valeur :

| Variable | Portée Vercel | Type | Statut |
|---|---|---|---|
| `BADGE_HMAC_SECRET` | `Production` | `Secret` (`Hidden`) | **PROVISIONNÉE** (clé dédiée 256 bits, `PROD_ADD_EXIT=0`) |
| `BADGE_HMAC_SECRET` | `Preview` | `Secret` (`Hidden`) | **PROVISIONNÉE** (clé indépendante 256 bits, `PREVIEW_ADD_EXIT=0`) |
| `FORENSIC_HMAC_SECRET_V2` | `Production` | `Secret` (`Hidden`) | **INCHANGÉE / INDÉPENDANTE** (créée il y a 7 jours) |
| `SESSION_SECRET` / `CSRF_SECRET` | `Production`, `Preview`, `Development` | `Secret` (`Hidden`) | **INCHANGÉES / NON UTILISÉES** pour les badges |

---

## 3. Résultats des validations post-provisionnement (Phase 3)

| Validation | Commande | Résultat | Détails |
|---|---|---|---|
| 4 suites Vitest Gate 13B | `npx vitest run Gate13BBadgeHmacHardening.test.ts Gate12AttendanceSecurityAndAntiSpoofing.test.ts BadgeLifecycleAndScanner.test.ts BadgeAttendanceProductionFix.test.ts` | **PASS** (`0`) | **36/36 tests PASS** (`2.33s`) |
| Firestore Emulator Gate 12 | `npx firebase-tools emulators:exec --only firestore --project finops-gate12-rules-test "npx vitest run src/tests/unit/security/Gate12FirestoreRulesEmulator.test.ts"` | **PASS** (`0`) | **2/2 tests PASS** (`30.89s`, OpenJDK 21, `127.0.0.1:8088`, `0 skipped`) |
| TypeScript | `npx tsc --noEmit` | **PASS** (`0`) | 0 erreur |
| Build Production | `npm run build` | **PASS** (`0`) | Vite (`48.48s`) + `dist/server.cjs` (`1.6mb`) + `api/_server.cjs` (`1.6mb`) |

---

## 4. Résultat du déploiement Vercel Production (Phase 5)

| Contrôle | Résultat vérifié |
|---|---|
| Déploiement déclenché | `dpl_EPZXHP1vyWN36iLXaT7g5BtqZNuA` (`https://finopsht-bd89jwaqd-tekpounou-labs-projects.vercel.app`) |
| Commit SHA déployé | `b8b4201` (`Cloning github.com/tekpounou-lab/finopsht (Branch: main, Commit: b8b4201)`) |
| Statut Vercel | **`READY`** (`Deployment completed`, `status ● Ready`) |
| Alias Production actif | `finopsht.vercel.app` → `dpl_EPZXHP1vyWN36iLXaT7g5BtqZNuA` |
| `GET https://finopsht.vercel.app/api/health` | **HTTP `200`** — `{"status":"ok","timestamp":"2026-12-15T20:24:13.063Z","offlineReady":true,"service":"FinOps Enterprise ERP Engine"}` |
| `POST https://finopsht.vercel.app/api/staff/badges/verify` (sonde non destructive sans jeton) | **HTTP `401`** (garde d'authentification active, aucune erreur `500`/`503`) |
| Erreurs `BADGE_HMAC_SECRET_MISSING` / `BADGE_HMAC_SECRET_INVALID` dans les logs | **Aucune** |

---

## 5. Risques résiduels & arrêt contrôlé

- **Firestore Rules & Indexes Gate 12 :** conformément aux interdictions de Gate 13C, **aucun déploiement** de `firestore.rules` ni de `firestore.indexes.json` n'a été effectué. Leur déploiement en Production devra faire l'objet d'une Gate dédiée ultérieure sur autorisation explicite.
- **Test authentifié sur badge réel :** conformément à la consigne, aucun test destructif n'a été exécuté sur les badges réels en Production ; un test fonctionnel authentifié (émission/vérification d'un badge sur un employé de test ou réel autorisé) confirmera le cycle HMAC complet côté Production.
- **Badges legacy (`securityVersion: 1`) :** aucune rotation forcée ni migration effectuée ; la compatibilité de lecture/vérification legacy reste préservée.
- **Environnements locaux :** chaque poste développeur exécutant `npm run dev` devra renseigner une clé `BADGE_HMAC_SECRET` (>= 32 octets d'entropie) dans son `.env.local` local non suivi par Git.

---

## 6. Verdict final

**`GATE 13C PASS`**
