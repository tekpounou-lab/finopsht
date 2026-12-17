# FINOPS ERP — GATE 14A : FIRESTORE INDEXES PRODUCTION DEPLOYMENT REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**SHA Git (`HEAD == origin/main`) :** `b8b4201bc9a58fff23c652832607aa24add5118b`  
**Déploiement Vercel Production inchangé :** `dpl_EPZXHP1vyWN36iLXaT7g5BtqZNuA` (`https://finopsht.vercel.app`)  
**Verdict final :** **`GATE 14A PASS`**

---

## 1. Identité Firebase & Précontrôles (Phase 1 — READ-ONLY)

| Paramètre | Valeur vérifiée |
|---|---|
| Projet Firebase | `finopsht` (Project Number `231531725507`) |
| Base Firestore nommée | `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` |
| Ressource Firestore Admin | `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a/collectionGroups/-` |
| Firebase CLI | `15.38.1` |
| `firebase.json` | Déclare exclusivement la base nommée avec `"indexes": "firestore.indexes.json"` |
| Index déclarés dans `firestore.indexes.json` | **64** (`64` uniques, **0 doublon**) |
| Index présents en Production avant déploiement | **52** (`52` uniques `READY`) |
| Index supplémentaires en Production (`EXTRA_IN_PROD`) | **0** (aucune suppression destructive) |
| Index manquants à créer (`MISSING_IN_PROD`) | **12** |

---

## 2. Matrice de réconciliation des 12 index créés & collections clés (Phases 2 & 3)

Tous les **52 index historiques** déjà `READY` ont été conservés intégralement sans modification ni suppression. Les **12 index manquants** ont été vérifiés contre les requêtes réelles des modules Employee Space (`Finances`, `Ventes`, `Ma Présence`, `Workspace Settings`, `Badges`) :

| # | Collection | Champs (ordre & direction) | Champ array | Portée | État local | État avant | Action | Index ID Production | État Obs. #1 (T+15s) | État final Obs. #2 (T+75s) |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `expense_claims` | `business_id ASC`, `createdAt DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgOjXh4EJ` | `CREATING` | **`READY`** |
| 2 | `expense_claims` | `business_id ASC`, `employeeId ASC`, `createdAt DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgJim18AI` | `CREATING` | **`READY`** |
| 3 | `expense_claims` | `business_id ASC`, `employeeUid ASC`, `createdAt DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgNiroMEI` | `CREATING` | **`READY`** |
| 4 | `workspace_settings_history` | `business_id ASC`, `changedAt DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgLjy8MAI` | `READY` | **`READY`** |
| 5 | `ledger_transactions` | `business_id ASC`, `employeeId ASC`, `date DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgLjRyYIL` | `CREATING` | **`READY`** |
| 6 | `ledger_transactions` | `business_id ASC`, `employee_id ASC`, `date DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgNi47sMJ` | `CREATING` | **`READY`** |
| 7 | `ledger_transactions` | `business_id ASC`, `employeeUid ASC`, `date DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgJjF9sII` | `CREATING` | **`READY`** |
| 8 | `ledger_transactions` | `business_id ASC`, `createdBy ASC`, `date DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgNiroMEK` | `CREATING` | **`READY`** |
| 9 | `ledger_transactions` | `business_id ASC`, `employeeEmail ASC`, `date DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgJjmnIgL` | `CREATING` | **`READY`** |
| 10 | `attendance_justifications` | `business_id ASC`, `employeeId ASC`, `createdAt DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgLjRycII` | `CREATING` | **`READY`** |
| 11 | `attendance_justifications` | `business_id ASC`, `createdAt DESC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgLjy8MAK` | `CREATING` | **`READY`** |
| 12 | `employee_badges` | `business_id ASC`, `employeeId ASC`, `status ASC` | — | `COLLECTION` | Déclaré | `ABSENT` | Créer | `CICAgOjXh4EL` | `READY` | **`READY`** |

### Synthèse des 5 collections critiques auditées

| Collection | Index locaux | Avant Gate 14A | Après Gate 14A | Statut final |
|---|---|---|---|---|
| `expense_claims` | 3 | 0 | 3 | **3/3 `READY`** |
| `workspace_settings_history` | 1 | 0 | 1 | **1/1 `READY`** |
| `ledger_transactions` | 17 | 12 | 17 | **17/17 `READY`** |
| `attendance_justifications` | 2 | 0 | 2 | **2/2 `READY`** |
| `employee_badges` | 1 | 0 | 1 | **1/1 `READY`** |
| **Autres collections historiques (inchangées)** | **40** | **40** | **40** | **40/40 `READY`** |
| **TOTAL PRODUCTION** | **64** | **52** | **64** | **64/64 `READY`** |

---

## 3. Déploiement contrôlé (Phase 4)

- **Commande exécutée :**
  ```powershell
  npx firebase-tools deploy --only firestore:indexes --project finopsht
  ```
- **Résultat :**
  ```text
  +  firestore: deployed indexes in firestore.indexes.json successfully for ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a database
  +  Deploy complete!
  DEPLOY_INDEXES_EXIT=0
  ```
- **Garantie Rules :** `--only firestore:indexes` a été utilisé exclusivement ; **aucune règle Firestore (`firestore.rules`) n'a été déployée ni modifiée**.

---

## 4. Vérification post-déploiement via Firestore Admin API (Phase 5)

Interrogation directe de `firestore_list_indexes` sur `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a/collectionGroups/-` :

- **Observation #1 (juste après déploiement) :** `64` retournés (`nextPageToken = NONE`) — `54 READY`, `10 CREATING`, `0 ERROR / NEEDS_REPAIR`.
- **Observation #2 (+60 s) :** `64` retournés (`nextPageToken = NONE`) — **`64 READY`, `0 CREATING`, `0 ABSENT`, `0 FAILED`, `0 NEEDS_REPAIR`**.
- **Intégrité Git & Rules :** `HEAD` inchangé (`b8b4201bc9a58fff23c652832607aa24add5118b`), `git diff --name-status` vide, `firestore.rules` strictement intact, déploiement Vercel inchangé.

---

## 5. Risques résiduels & arrêt contrôlé

- **Firestore Security Rules Gate 12 :** conformément à la consigne Gate 14A, les règles Firestore n'ont **pas** été déployées. Leur revue et leur déploiement contrôlé relèvent de la prochaine Gate autorisée (ex. Gate 14B).
- **Données Production :** aucune écriture, migration ou suppression de documents métier n'a été réalisée.

---

## 6. Verdict final

**`GATE 14A PASS`** — **64/64 index composites Firestore Production `READY`** (52 historiques préservés + 12 nouveaux créés et opérationnels), 0 règle Firestore déployée.
