# FINOPS ERP — FIREBASE PRODUCTION PRE-DEPLOY AUDIT

**1. Date et heure de l'audit :** 2026-12-09 00:25 (UTC-05:00)  
**Mode :** STRICTEMENT READ-ONLY (aucun `firebase deploy`, aucune modification de fichier, aucun commit/push, aucune lecture/écriture de données Production)

---

## 2. CONTEXTE GIT

- **Branche :** `main` (`## main...origin/main`)
- **`HEAD` (`git rev-parse HEAD`) :** `52e5ff4baa2a74a092efd1d9b2dd7e9609eec9d7`
- **`origin/main` (`git rev-parse origin/main`) :** `52e5ff4baa2a74a092efd1d9b2dd7e9609eec9d7`
- **2 derniers commits (`git log -2 --oneline`) :**
  - `52e5ff4 docs(finops-v1): add validation and release reports`
  - `46d99ee feat(finops-v1): complete core ERP and security workflows`
- **Statut de `.firebaserc` :** **absent** du dépôt (ni suivi, ni ignoré, inexistant sur disque). La sélection `finopsht` effectuée par `npx firebase-tools use finopsht` est persistée localement dans la configuration utilisateur de `firebase-tools`.
- **Working tree :** aucune modification de fichier suivi ; les seuls éléments non suivis restants sont les 7 rapports historiques `FINAYITI_*.md`, `FINOPS_V1_COMMIT_PUSH_DEPLOYMENT_REPORT.md` et `security/reports/finayiti-gap-analysis/p0-3-3-2/`.

---

## 3. PROJET FIREBASE & PROJECT NUMBER

- **Projet actif (`npx firebase-tools use`) :** `finopsht`
- **Vérification `npx firebase-tools projects:list` :**
  - `finopsht` | Project ID : `finopsht (current)` | Project Number : `231531725507` (**CIBLE AUTORISÉE**)
  - `contivo` | Project ID : `gen-lang-client-0129693122` | Project Number : `698452266389`
  - `finopsht` | Project ID : `gen-lang-client-0924973395` | Project Number : `312010046247`

---

## 4. BASE FIRESTORE EXACTE

- **Base attendue :** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`
- **Base distante réelle (`npx firebase-tools firestore:databases:list --project finopsht`) :**
  - `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` (`ENTERPRISE`, `FIRESTORE_NATIVE`)
- **Correspondance `firebase.json` :** le tableau `firestore` cible explicitement `"database": "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a"` avec `"rules": "firestore.rules"`. Aucune configuration ne pointe vers `(default)`.

---

## 5. BUCKET STORAGE EXACT

- **Bucket vérifié via Firebase SDK Config (`npx firebase-tools apps:sdkconfig WEB --project finopsht -j`) :**
  - `projectId` : `finopsht`
  - `storageBucket` : `finopsht.firebasestorage.app`
- **Cibles de déploiement (`npx firebase-tools target --project finopsht`) :** aucun alias personnalisé (`Resource targets for finopsht:` vide) ; `firebase.json` utilise la cible par défaut `"storage": { "rules": "storage.rules" }`.
- **Limite d'outillage CLI :** la version installée de `firebase-tools` ne comporte pas de sous-commande `storage` (`npx firebase-tools storage --help` affiche l'aide racine), et `gcloud` n'est pas installé localement (`GCLOUD_NOT_INSTALLED`). Le nom exact du bucket (`finopsht.firebasestorage.app`) est toutefois prouvé par la configuration officielle Firebase du projet `finopsht`.

---

## 6. CONFIGURATION DE CHAQUE CIBLE (`firebase.json`, `firestore.rules`, `storage.rules`)

| Cible | Configuration dans `firebase.json` | Fichier de règles | Correspondance `HEAD` |
|---|---|---|---|
| **Firestore** | `"database": "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a"` | `firestore.rules` | Identique (`git diff HEAD` vide) |
| **Storage** | `"storage": { "rules": "storage.rules" }` | `storage.rules` | Identique (`git diff HEAD` vide) |
| **Emulators** | `auth: 127.0.0.1:9099`, `firestore: 127.0.0.1:8088`, `storage: 127.0.0.1:9199` | Locaux uniquement | Identique (`git diff HEAD` vide) |

- **`firestore.rules` :** `accounting_periods` (`allow write: if false`), `kyc_submissions` (`allow get` owner / Super Admin, `allow list, write: if false`).
- **`storage.rules` :** `allow read, write: if false;` sur `kyc/{businessId}/{allPaths=**}` et `{allPaths=**}`.

---

## 7. COMMANDES EXÉCUTÉES & RÉSULTATS UTILES (SANS SECRETS)

1. `git status --short --branch` → `## main...origin/main` (working tree propre côté code/règles).
2. `git rev-parse HEAD` & `git rev-parse origin/main` → `52e5ff4baa2a74a092efd1d9b2dd7e9609eec9d7` (identiques).
3. `git log -2 --oneline` → `52e5ff4` et `46d99ee`.
4. `Get-ChildItem Env: | Where-Object { $_.Name -match 'EMULATOR' }` → vide (aucune variable `*_EMULATOR_HOST` ni `FINOPS_EMULATOR_ONLY`).
5. `npx firebase-tools use` → `finopsht`.
6. `npx firebase-tools projects:list` → `finopsht (current)` / `231531725507`.
7. `npx firebase-tools firestore:databases:list --project finopsht` → `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`.
8. `npx firebase-tools target --project finopsht` → aucun target conflictuel.
9. `npx firebase-tools apps:sdkconfig WEB --project finopsht -j` (filtré sur `projectId` et `storageBucket`) → `SDK_PROJECT_ID=finopsht`, `SDK_STORAGE_BUCKET=finopsht.firebasestorage.app`.
10. `git diff HEAD -- firestore.rules storage.rules firebase.json` → exit `0`, aucune différence.

---

## 8. MATRICE DES CONTRÔLES

| Contrôle | Statut |
|---|---|
| Authentification Firebase CLI | **PASS** |
| Projet Firebase exact | **PASS** |
| Project Number | **PASS** |
| HEAD / origin/main | **PASS** |
| Configuration Firestore | **PASS** |
| Base Firestore nommée exacte | **PASS** |
| Configuration Storage | **PASS** |
| Bucket exact | **PASS** |
| Fichiers de règles | **PASS** |
| Absence de redirection Emulator | **PASS** |
| Sécurité de l'opération | **PASS** |

---

## 9. VERDICT GLOBAL

**`READY_FOR_DEPLOYMENT_REVIEW`**

---

## 10. ÉCARTS & PROCHAINE ACTION AUTORISÉE

- **Écarts / observations mineures :**
  - `.firebaserc` est absent du dépôt (le projet actif `finopsht` repose sur la configuration CLI locale `firebase use finopsht`) ; lors du déploiement, passer explicitement `--project finopsht` pour garantir l'absence d'ambiguïté.
  - `gcloud` n'est pas installé localement, donc les droits IAM internes du bucket `finopsht.firebasestorage.app` n'ont pas été inspectés directement en CLI (vérifier côté console GCP si nécessaire).
- **Prochaine action autorisée (après autorisation explicite) :**
  1. Déployer Firestore Rules : `npx firebase-tools deploy --only firestore:rules --project finopsht`
  2. Déployer Storage Rules : `npx firebase-tools deploy --only storage --project finopsht`
  3. Vérifier ensuite le déploiement Vercel `dpl_BeD17itNNqVdVtqvR4iZBLH4cLVg` et `/api/health`.
