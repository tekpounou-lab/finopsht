# FINOPS ERP — GATE 1 : RISK REGISTER

**Date :** 2026-12-14 15:55 (UTC-05:00)  
**SHA audité :** `0cb4cb84b97e24ee565101918abfa4f18e93eb4a`  
**Verdict Gate 1 :** **`FAIL — CRITICAL OR HIGH RISKS FOUND`**

---

## SYNTHÈSE PAR SÉVÉRITÉ

| Sévérité | Nombre | IDs |
|---|---:|---|
| **CRITICAL** | 0 | — |
| **HIGH** | 2 | `G1-02`, `G1-03` |
| **MEDIUM** | 3 | `G1-01`, `G1-04`, `G1-05` |
| **LOW** | 0 | — |
| **INFO / NOT_VERIFIED** | 1 | `G1-06` |

---

## REGISTRE DÉTAILLÉ DES CONSTATATIONS

### `G1-02` — Parcours iCloud/Apple : OAuth Apple absent & inscription Email/Password sans vérification email préalable
- **Lot concerné :** Lot C (Identité, rôles, inscription et iCloud/Apple)
- **Type :** Risque potentiel / Lacune fonctionnelle confirmée
- **Sévérité :** **HIGH** (Priorité P1)
- **Fichiers & lignes :**
  - `src/components/UnifiedAuthPortal.tsx` (`L212-L265`, `L664-L776`)
  - `src/lib/firebase.ts` (`L6-L7`, `L219-L229`)
- **Description :** `firebase.ts` ne configure que `googleProvider` (aucun `OAuthProvider("apple.com")`). Le flux iCloud dans `UnifiedAuthPortal.tsx` utilise `createUserWithEmailAndPassword` (`btn-quick-icloud`), crée un utilisateur avec `emailVerified: false`, puis appelle immédiatement `EnterpriseIdentityOrchestrator.orchestrate()` et `onLoginSuccess()` sans envoyer `sendEmailVerification`.
- **Scénario de risque :** Un employé invité avec une adresse `@icloud.com` crée son compte manuellement, se retrouve connecté avec `emailVerified: false`, puis échoue lors de l'acceptation serveur d'invitation exigeant un email vérifié.
- **Impact :** Blocage d'onboarding pour les utilisateurs iCloud / Email+Password ; couverture Apple Sign-In non implémentée.
- **Preuve technique :** `UnifiedAuthPortal.tsx:L234-L265` (aucun appel `sendEmailVerification`) et `firebase.ts:L219-L229` (seul `googleProvider`).
- **Correction recommandée :** Appeler `sendEmailVerification(userCred.user)` lors de l'inscription manuelle et afficher un écran d'attente de vérification email avant acceptation d'invitation (et décider explicitement si Apple OAuth doit être ajouté ou exclu de V1).
- **Test de vérification :** Test unitaire/intégration simulant inscription `@icloud.com` → `sendEmailVerification` → vérification → acceptation d'invitation → résolution `memberships` & rôle.

---

### `G1-03` — Dérive Production sur `firestore.rules` et `firestore.indexes.json`
- **Lot concerné :** P0 Firestore Rules & Lot A (`PayrollLockService`)
- **Type :** Risque potentiel (dérive d'environnement)
- **Sévérité :** **HIGH** (Priorité P1)
- **Fichiers & lignes :**
  - `firestore.rules` (`L1326-L1340`)
  - `firestore.indexes.json` (`L133-L148`)
- **Description :** `0cb4cb8` verrouille côté client `cash_movements`, `cash_closures` et `till_assignment_locks`, et ajoute deux index composites `payroll_cycles` (`business_id + status`, `businessId + status`). Production exécute encore `52e5ff4`.
- **Scénario de risque :** Tant que les nouvelles règles/index ne sont pas déployés en Production (après validation Gate 2), un client malveillant dispose encore des anciennes règles `52e5ff4` sur `cash_movements`/`cash_closures`, et `PayrollLockService` peut subir des `failed-precondition` (index manquant) sur `payroll_cycles`.
- **Impact :** Surface d'attaque résiduelle sur les collections caisse et risque de dégradation/fail-closed du verrouillage de paie.
- **Preuve technique :** `git diff 39ce9ce..0cb4cb8 -- firestore.rules firestore.indexes.json`.
- **Correction recommandée :** Après validation Emulator & tests Gate 2, planifier un déploiement contrôlé autorisé de `firestore.rules` et `firestore.indexes.json` vers `--project finopsht`.
- **Test de vérification :** Suite Firestore Rules Emulator sur `cash_movements`, `cash_closures`, `till_assignment_locks` + vérification `firebase firestore:indexes` après déploiement.

---

### `G1-01` — Exposition publique d'une spécification interne AI Studio dans `public/assets/aistudio/`
- **Lot concerné :** Anomalie P0 AISTUDIO
- **Type :** Vulnérabilité confirmée (fuite d'information architecturale / hygiène dépôt)
- **Sévérité :** **MEDIUM** (Priorité P2)
- **Fichier & lignes :** `public/assets/aistudio/Paste_December_11__2026_-_10_18AM_7c775411` (`L1-L884`)
- **Description :** Fichier prompt/spécification interne *Till Management V2* non référencé dans le code, commité dans `public/`, donc servi publiquement par Vite/Vercel. Aucune clé API ni PII détectée (`L855` contient uniquement « Aucun changement de secrets. »).
- **Scénario de risque :** Un tiers accède librement à la spécification interne détaillée de sécurité, comptabilité et RBAC sur l'URL publique Production.
- **Impact :** Divulgation d'informations internes d'architecture ; alourdissement inutile de `dist/`.
- **Preuve technique :** `Select-String` sur `src/`, `server.ts`, `index.html` → `0` référence applicative ; présent dans `public/assets/aistudio/`.
- **Correction recommandée :** Supprimer le fichier du dossier `public/` lors d'un commit dédié autorisé en Gate 2 (et ajouter `public/assets/aistudio/` à `.gitignore`).
- **Test de vérification :** Vérifier que `dist/assets/aistudio/` n'existe plus après `npm run build` et que l'URL renvoie 404/index.

---

### `G1-04` — Surcharge sémantique du compte `1910` et comptes de variance `1910`/`2910` non vérifiés en Production
- **Lot concerné :** Lot F (Till Management V2 & Unified Operational Cashier)
- **Type :** Risque potentiel / Point non vérifiable en Production
- **Sévérité :** **MEDIUM** (Priorité P2)
- **Fichiers & lignes :**
  - `src/domains/cash/services/CashContainerAdminService.ts` (`L1048-L1049`, `L1615-L1620`)
  - `src/domains/cash/services/TillStatementService.ts` (`L166`, `L368-L375`)
- **Description :** Le compte `1910` est libellé comme compte de transferts internes dans `CashContainerAdminService.ts:L1620`, mais mappé en `VARIANCE_OVERAGE_1910` dans `TillStatementService.ts:L374`. De plus, la présence effective des comptes `1910` et `2910` dans le plan comptable Firestore des tenants Production n'est pas démontrée.
- **Scénario de risque :** Confusion de libellés sur les relevés de caisse entre transferts internes et excédents de caisse, ou rejet d'écriture d'écart si `1910`/`2910` manquent au plan comptable d'un tenant existant.
- **Impact :** Incohérence de reporting comptable / échec de clôture avec écart.
- **Preuve technique :** Comparaison directe de `CashContainerAdminService.ts:L1615-L1620` et `TillStatementService.ts:L368-L375`.
- **Correction recommandée :** Clarifier/dissocier la codification Transferts internes vs Écart excédentaire (`1910`/`2910`) dans le mapping central et vérifier le seeding COA des tenants existants.
- **Test de vérification :** Test unitaire `TillStatementService` distinguant un transfert interne d'un excédent de caisse + vérification COA sur émulateur.

---

### `G1-05` — Incohérence des lockfiles (`package-lock.json` Linux-only & `bun.lock` en avance sur `package.json`)
- **Lot concerné :** Dépendances
- **Type :** Régression potentielle multi-plateforme / Amélioration recommandée
- **Sévérité :** **MEDIUM** (Priorité P2)
- **Fichiers & lignes :** `package.json` (inchangé), `bun.lock` (`L24`), `package-lock.json` (diff `1327` lignes)
- **Description :** `bun.lock` déclare `firebase: ^12.19.0` alors que `package.json` n'a pas été modifié, et `package-lock.json` a perdu les entrées optionnelles `@rolldown/binding-win32-x64-msvc` et macOS lors d'une régénération sous Linux x64.
- **Scénario de risque :** Échec de `npm ci` sur poste développeur Windows ou macOS malgré un build Linux/Vercel fonctionnel.
- **Impact :** Blocage de reproductibilité locale / CI multi-OS.
- **Preuve technique :** `git diff 39ce9ce..0cb4cb8 -- package.json bun.lock package-lock.json`.
- **Correction recommandée :** Aligner `package.json`, `package-lock.json` et `bun.lock` (ne garder qu'un gestionnaire de référence ou régénérer proprement les lockfiles) lors du Gate 2.
- **Test de vérification :** Exécuter `npm run lint` et `npm run build` sur Windows (et Linux CI).

---

### `G1-06` — WIF Production, règles live et Browser E2E non vérifiés sur `0cb4cb8`
- **Lot concerné :** Lot E (Firebase Admin & WIF) & Validation transversale
- **Type :** Point non vérifiable (hors périmètre statique Gate 1)
- **Sévérité :** **INFO** (Priorité P3)
- **Fichiers & lignes :** `src/lib/firebaseErrorClassifier.ts` (`L1-L160`), `FINOPS_FIREBASE_ADMIN_WIF_API_AVAILABILITY_REPORT.md`
- **Description :** La classification d'erreur et le masquage des secrets sont conformes en revue statique, mais aucun test d'exécution local (Vitest, lint, build, Emulator) ni test WIF/Browser E2E Production n'a encore été exécuté sur `0cb4cb8`.
- **Correction recommandée :** Exécuter la suite Vitest complète des Lots A–F, `npm run lint`, `npm run build` et les tests Emulator lors du Gate 2 autorisé.
- **Test de vérification :** Exécution réelle en Gate 2 (`vitest`, `tsc --noEmit`, `vite build`, Emulator Auth/Firestore).
