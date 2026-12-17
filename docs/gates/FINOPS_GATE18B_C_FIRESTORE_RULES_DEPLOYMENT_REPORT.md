# FINOPS ERP — GATE 18B-C : FIRESTORE RULES DEPLOYMENT REPORT

**Date :** 17 décembre 2026  
**Mode :** `PRODUCTION RULES DEPLOYMENT — RULES ONLY — EXPLICIT AUTHORIZATION`  
**Repository :** `C:/Users/yjanvier/Documents/finopsht/finopsht`  
**Branche :** `main`

---

## VERDICT FINAL : `PASS — FIRESTORE RULES DEPLOYED AND VERIFIED`

---

## 1. IDENTITÉ GIT ET SHA

| Contrôle | Valeur vérifiée |
|---|---|
| Dépôt | `C:/Users/yjanvier/Documents/finopsht/finopsht` |
| Branche | `main` |
| `HEAD == origin/main` | `3e3f1a2109bd4dc240dcd231c190bacab766dee7` |
| Message du commit | `fix(notifications): secure targeting and read state` |
| Working tree (suivis) | Propre (avant et après déploiement) |
| Index staged | Vide (avant et après déploiement) |

---

## 2. PROJET ET BASE FIRESTORE CONFIRMÉS

| Paramètre | Valeur vérifiée |
|---|---|
| Projet Firebase | `finopsht` |
| Project Number | `231531725507` |
| Compte Firebase CLI | `tekpounou@gmail.com` (`firebase-tools 15.38.1`) |
| Base Firestore nommée (`firebase.json`) | `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` |

---

## 3. EMPREINTE SHA256 DES RULES ET REVUE FINALE

- **SHA256 fichier local `firestore.rules` (brut CRLF Windows) :** `75AC29AB7F9C576DD6EFE38091C14413F0AEBA67CD5F17F24F68E8A18248D1BA`
- **SHA256 normalisé LF (`firestore.rules` local) :** `30A1657D5BDD31C77ABB2A873D8BDCCCAA1C4CCC956FAB48CC7B153C29F37C3C`
- **SHA256 normalisé LF (Rules Production publiées via `firebase_get_security_rules`) :** `30A1657D5BDD31C77ABB2A873D8BDCCCAA1C4CCC956FAB48CC7B153C29F37C3C` (**`EXACT_NORM_MATCH = true`**)
- **Revue de sécurité pré-déploiement :**
  - **Notifications (`3e3f1a21`) :** ciblage strict personnel/rôle/broadcast, cohérence `targetUserId == target_user_id` à la création, fail-closed sur documents historiques sans `target_user_id`, création limitée à `SUPER_ADMIN` / `isTenantAdminOrManager`, immutabilité des champs sensibles en update.
  - **`user_preferences/{userId}` (`3e3f1a21`) :** isolation par UID préservée, plafond serveur `readNotificationIds <= 500`.
  - **Règles héritées Gate 17B/17D.0-R (`f676ed7..51ea3fe`) :** uniquement des durcissements stricts (`isTenantScoped` → `isTenantAnalyticsReader` sur snapshots/analytics/invoices, écritures `business_snapshots` restreintes à `isTenantAdminOrManager`), aucun élargissement d'accès.

---

## 4. RÉSULTATS DE PRÉVALIDATION LOCALE (EXÉCUTÉS PENDANT GATE 18B-C)

- **Validation syntaxique Firebase (`firebase_validate_security_rules`) :** **0 erreur** (`26` warnings préexistants hors périmètre sur d'anciens helpers inutilisés ; 0 warning sur `notifications`, `user_preferences` et `isTenantAnalyticsReader`).
- **Firestore Emulator (`demo-finopsht-emulator`, OpenJDK 21) — 5 suites complètes :**
  1. `Gate18BNotificationsEmulator.test.ts` : **7/7 PASS** (incluant `getDocs()` réel sur les 3 flux notifications, documents contradictoires/historiques et plafond 500/501).
  2. `Gate17BFirestoreRulesEmulator.test.ts` : **PASS**.
  3. `Gate17D2CR2EmployeeOwnPayrollEmulator.test.ts` : **PASS**.
  4. `Gate17D2FRFirestoreEmulator.test.ts` : **PASS**.
  5. `Gate12FirestoreRulesEmulator.test.ts` : **2/2 PASS** (relancé en séquentiel `--fileParallelism=false` après timeout de contention CPU lors du lancement parallèle des 5 workers).
  - **Total Emulator Gate 18B-C : 23/23 PASS, 0 FAIL.**

---

## 5. ÉTAT INITIAL PRODUCTION (AVANT DÉPLOIEMENT)

- **Rules Production avant déploiement (`firebase_get_security_rules`) :** `hasConsistentNotificationTargets = false`, `isValidUserPreferencesPayload = false` (version antérieure Gate 14D).
- **Indexes Production (`firestore_list_indexes`) :** `67/67 READY`.
- **Vercel Production :** `dpl_6D9spCNmEUBuHh6Nu34MDnpPDwaW`, état `READY`, SHA `3e3f1a2109bd4dc240dcd231c190bacab766dee7`.

---

## 6. COMMANDE EXACTE EXÉCUTÉE ET CODE DE SORTIE

```powershell
npx firebase deploy --only firestore:rules --project finopsht
```

- **Code de sortie :** `0` (`RULES_DEPLOY_EXIT=0`)
- **Sortie clé :**
  - `+ cloud.firestore: rules file firestore.rules compiled successfully`
  - `+ firestore: released rules firestore.rules to cloud.firestore`
  - `+ Deploy complete!`

---

## 7. VÉRIFICATION POST-DÉPLOIEMENT

| Contrôle indépendant | Résultat vérifié |
|---|---|
| Rules Production publiées (`firebase_get_security_rules`) | `hasConsistentNotificationTargets = true`, `isValidUserPreferencesPayload = true`, `EXACT_NORM_MATCH = true` (`30A1657D...C3C`) |
| Indexes Production (`firestore_list_indexes`) | **`67/67 READY`** (`0 CREATING`, `0 ERROR`) |
| Vercel Production (`dpl_6D9spCNmEUBuHh6Nu34MDnpPDwaW`) | **`READY`**, SHA **`3e3f1a2109bd4dc240dcd231c190bacab766dee7`** |
| `GET https://finopsht.vercel.app/api/health` | **HTTP `200`** (`status: "ok"`) |
| Git local / distant | Inchangé (`HEAD == origin/main == 3e3f1a2109bd4dc240dcd231c190bacab766dee7`) |

---

## 8. CONFIRMATIONS DE PÉRIMÈTRE STRICT

- Aucun déploiement d'indexes (`firestore:indexes`), de Functions, de Hosting ou de Vercel exécuté.
- Aucun `git add`, `git commit`, `git push` ni modification de code exécuté.
- Aucun backfill, aucune écriture de document métier et aucun test authentifié Production exécuté.

---

## 9. RISQUES RÉSIDUELS ET LIMITES DE VÉRIFICATION

1. Les tests authentifiés Production READ-ONLY par rôle (`OWNER`, `MANAGER`, `AUDITOR`, `EMPLOYEE`, `TELLER`) restent à exécuter lors de **Gate 18B-D** pour confirmer le comportement réel en session utilisateur.
2. Les anciens onglets navigateur restés ouverts avant le déploiement Vercel (`3e3f1a21`) nécessiteront un rechargement de page pour utiliser les 3 flux notifications compatibles avec les nouvelles Rules.
3. Les notifications émises côté client par des rôles non-admin (`G18BR2-P2-02`) restent absorbées sans crash (chantier ultérieur serveur Admin SDK).

**STOP FINAL — En attente d'une autorisation explicite distincte pour Gate 18B-D : tests authentifiés Production READ-ONLY par rôle.**
