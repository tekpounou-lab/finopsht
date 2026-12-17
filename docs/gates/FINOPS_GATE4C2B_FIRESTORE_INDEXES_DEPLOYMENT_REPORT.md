# FINOPS ERP — GATE 4C2B : FIRESTORE INDEXES PRODUCTION DEPLOYMENT REPORT

**1. Date et heure :** 2026-12-14 22:10 (UTC-05:00)  
**2. Dépôt, branche & SHA :** `C:\Users\yjanvier\Documents\finopsht\finopsht` | `main` | `9071b320239f84335b7fa8accbb7ac24c08e0cbb`  
**3. Identité Firebase :** `tekpounou@gmail.com` | Project ID `finopsht` | Project Number `231531725507` | CLI `15.38.1`  
**4. Base Firestore ciblée :** `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` (`ENTERPRISE`, `FIRESTORE_NATIVE`)

## VERDICT OBLIGATOIRE

**`GATE 4C2B FAIL — INDEX DEPLOYMENT OR INTEGRITY FAILURE`**

Le déploiement `npx firebase-tools deploy --only firestore:indexes --project finopsht` a **créé avec succès les `38` premiers index composites** (y compris les **2 index obligatoires `payroll_cycles`**), sans aucun blocage de facturation (`Billing Enabled: No`), puis a **échoué (code de sortie `1`, HTTP `409`)** sur un **doublon exact présent dans `firestore.indexes.json`** (`ledger_transactions: business_id ASC, status ASC, date DESC`, défini aux lignes `124–132` et dupliqué aux lignes `324–331`), interrompant la création des **`5` derniers index uniques**. Aucune règle, aucune donnée et aucun fichier local n'ont été modifiés.

---

## 5. ÉTAT AVANT DÉPLOIEMENT & INVENTAIRE LOCAL

- **Index Production avant déploiement (`firestore_list_indexes` sur `collectionGroups/-`) :** **`0`** (`{}`).
- **Inventaire local (`firestore.indexes.json`) :** `44` définitions (`43` uniques + **`1` doublon exact** : `ledger_transactions | COLLECTION | business_id:ASCENDING, status:ASCENDING, date:DESCENDING` aux lignes `124–132` et `324–331`).

---

## 6. COMMANDE EXÉCUTÉE & SORTIE COMPLÈTE

- **Commande exacte :** `npx firebase-tools deploy --only firestore:indexes --project finopsht`
- **Code de sortie :** **`1`**
- **Sortie complète :**
  ```text
  === Deploying to 'finopsht'...

  i  deploying firestore
  i  firestore: ensuring required API firestore.googleapis.com is enabled...
  i  firestore: ensuring required API firestore.googleapis.com is enabled...
  i  firestore: reading indexes from firestore.indexes.json...
  i  firestore: deploying indexes...

  Error: Request to https://firestore.googleapis.com/v1/projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a/collectionGroups/ledger_transactions/indexes had HTTP Error: 409, index already exists with index ID = CICAgNiroIEK
  ```

---

## 7. VÉRIFICATION INDÉPENDANTE POST-DÉPLOIEMENT (`firestore_list_indexes`)

| Compteur | Valeur observée |
|---|---:|
| Index déjà présents avant déploiement | `0` |
| Index créés en Production | **`38`** |
| Index à l'état **`READY`** | **`2`** |
| Index à l'état **`CREATING`** | **`36`** |
| Index en erreur (`NEEDS_REPAIR` / `ERROR`) | **`0`** |
| Index uniques locaux encore manquants (après l'arrêt 409) | **`5`** |

### Vérification des index `payroll_cycles` obligatoires (CRÉÉS EN PRODUCTION)
1. `payroll_cycles` (`business_id ASC, status ASC`) — ID **`CICAgJiH2JAK`**, `COLLECTION`, état **`CREATING`**
2. `payroll_cycles` (`businessId ASC, status ASC`) — ID **`CICAgLiIkYMK`**, `COLLECTION`, état **`CREATING`**
3. `payroll_cycles` (`business_id ASC, status ASC, periodKey DESC`) — ID **`CICAgJim14AJ`**, `COLLECTION`, état **`CREATING`**

### 5 index uniques restants non créés (interrompus par le doublon L324–331)
1. `ledger_transactions` (`business_id ASC, branch_id ASC, date DESC`)
2. `attendance_logs` (`business_id ASC, status ASC, date DESC`)
3. `attendance_records` (`business_id ASC, date DESC`)
4. `attendance_records` (`business_id ASC, employeeId ASC, date DESC`)
5. `leave_requests` (`business_id ASC, status ASC, createdAt DESC`)

---

## 8. INTÉGRITÉ DES RULES, DONNÉES & GIT (GATE F)

- **`firestore.rules` SHA-256 :** `8DF60E721E897ECD9F805E5B5B1AEAC45B845C6772D9FE5FEF41A83F97670E16` (identique avant/après ; aucun déploiement Rules lancé).
- **Données métier Production :** aucune lecture/écriture/suppression effectuée.
- **État Git final :** `HEAD` = `9071b320239f84335b7fa8accbb7ac24c08e0cbb`, `main`, `UNSTAGED=0`, `CACHED=0`, aucun commit/push créé.

---

## 9. RISQUES RÉSIDUELS & PROCHAINES ACTIONS RECOMMANDÉES

1. **Doublon dans `firestore.indexes.json` (`L324–331`) :** empêche un déploiement propre jusqu'à suppression de l'entrée dupliquée (`44` → `43` index uniques).
2. **5 index uniques encore absents** (`ledger_transactions/branch_id`, `attendance_logs/status`, `attendance_records` ×2, `leave_requests/status`).
3. **36 index encore en `CREATING`** (dont les 3 `payroll_cycles`) — à surveiller jusqu'à `READY`.
4. **Prochaine action recommandée (sur autorisation explicite) :**
   - Supprimer le doublon aux lignes `324–331` de `firestore.indexes.json`, commiter & pousser ce correctif isolé, puis relancer `npx firebase-tools deploy --only firestore:indexes --project finopsht` pour créer les `5` derniers index et confirmer `43/43 READY`.
