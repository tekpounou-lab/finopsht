# FINOPS ERP — GATE 4C2B-R2B : PRODUCTION INDEX RECONCILIATION & CONTROLLED DEPLOYMENT REPORT

**Verdict principal :** `GATE 4C2B-R2B PARTIAL — DEPLOYMENT ACCEPTED, INDEXES STILL CREATING`  
**Résultat du déploiement :** `DEPLOYMENT SUCCESS` (code de sortie `0`)  
**État de disponibilité des index :** `INDEXES STILL CREATING` (`38 READY`, `5 CREATING`, `0 ERROR`)

---

## 1. Identité, horodatage et contexte

| Paramètre | Valeur vérifiée |
|---|---|
| 1. Date et heure (avant déploiement) | `2026-12-14T22:27:47-05:00` |
| 1b. Date et heure (post-déploiement) | `2026-12-14T22:29:15-05:00` |
| 2. Compte Firebase authentifié | `tekpounou@gmail.com` |
| 3. Project ID / Project Number | `finopsht` / `231531725507` |
| 4. Database ID | `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` |
| 5. SHA Git vérifié (`HEAD == origin/main`) | `d7408d11a87592a98c3a417bf7167fc1c1e084d7` (`main`, `https://github.com/tekpounou-lab/finopsht.git`) |
| 6. Version Firebase CLI | `15.38.1` |
| Dépôt local | `C:\Users\yjanvier\Documents\finopsht\finopsht` (`UNSTAGED=0`, `CACHED=0` avant et après) |

---

## 2. Validation locale (`firebase.json` et `firestore.indexes.json`) — Gates A & B

### 7. Validation de `firebase.json`
- `firestore[0].database` = `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`
- `firestore[0].rules` = `firestore.rules`
- `firestore[0].indexes` = `firestore.indexes.json`

### 8. Validation des 43 index locaux (`firestore.indexes.json`)
- JSON valide : `Oui`
- Total définitions composites : `43`
- Index uniques : `43`
- Doublons : `0`
- `fieldOverrides` : `0` (vide)
- Aucune modification depuis le commit `d7408d11a87592a98c3a417bf7167fc1c1e084d7`
- Index `payroll_cycles` vérifiés :
  - `payroll_cycles | COLLECTION | business_id ASCENDING, status ASCENDING` : **Présent**
  - `payroll_cycles | COLLECTION | businessId ASCENDING, status ASCENDING` : **Présent**
- Les 5 définitions cibles (Gate B) : **Toutes présentes (5/5)**

---

## 3. Inventaire Production AVANT déploiement — Gate C

Interrogation directe en lecture seule via l'API Firestore Admin (`firestore_list_indexes` sur `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a/collectionGroups/-`).

### Synthèse avant déploiement
- **Total index Production :** `38`
- **États :** `38 READY`, `0 CREATING`, `0 ERROR` / `NEEDS_REPAIR`
- **Correspondant aux 43 définitions locales :** `38`
- **Index Production absents du fichier local :** `0` (aucun risque de suppression ou de remplacement)
- **Définitions locales réellement absentes de Production :** `5` (exactement les 5 index cibles)

### 9. Liste complète des 38 index Production avant déploiement (tous `READY`)

| # | Index ID | Collection | Scope | Champs (ordre & direction) | État avant |
|---|---|---|---|---|---|
| 1 | `CICAgJiUpsMI` | `notifications` | `COLLECTION` | `business_id ASCENDING, created_at DESCENDING` | `READY` |
| 2 | `CICAgNi47sMI` | `workflow_instances` | `COLLECTION` | `businessId ASCENDING, entityId ASCENDING, status ASCENDING` | `READY` |
| 3 | `CICAgNiav4AJ` | `attendance_logs` | `COLLECTION` | `business_id ASCENDING, employee_id ASCENDING, clockIn DESCENDING` | `READY` |
| 4 | `CICAgJim14AJ` | `payroll_cycles` | `COLLECTION` | `business_id ASCENDING, status ASCENDING, periodKey DESCENDING` | `READY` |
| 5 | `CICAgNiroIEJ` | `workflow_instances` | `COLLECTION` | `businessId ASCENDING, status ASCENDING, updatedAt DESCENDING` | `READY` |
| 6 | `CICAgJj7z4EJ` | `leave_requests` | `COLLECTION` | `business_id ASCENDING, employeeId ASCENDING` | `READY` |
| 7 | `CICAgLjRyYIJ` | `invitations` | `COLLECTION` | `email ASCENDING, status ASCENDING` | `READY` |
| 8 | `CICAgJjF9oIJ` | `event_outbox` | `COLLECTION` | `business_id ASCENDING, createdAt ASCENDING` | `READY` |
| 9 | `CICAgJiUpoMJ` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, type ASCENDING, status ASCENDING` | `READY` |
| 10 | `CICAgNi47oMJ` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, createdAt DESCENDING` | `READY` |
| 11 | `CICAgJiH2JAJ` | `notifications` | `COLLECTION` | `businessId ASCENDING, createdAt DESCENDING` | `READY` |
| 12 | `CICAgJjmiJEJ` | `notifications` | `COLLECTION` | `business_id ASCENDING, read ASCENDING, created_at DESCENDING` | `READY` |
| 13 | `CICAgLiIjZIJ` | `leave_approvals` | `COLLECTION` | `business_id ASCENDING, leaveId ASCENDING` | `READY` |
| 14 | `CICAgJiUsZIJ` | `employees` | `COLLECTION` | `business_id ASCENDING, departmentId ASCENDING` | `READY` |
| 15 | `CICAgJjFqZMJ` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, department_id ASCENDING, date DESCENDING` | `READY` |
| 16 | `CICAgNiav4AK` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, departmentId ASCENDING, date DESCENDING` | `READY` |
| 17 | `CICAgJim14AK` | `attendance_logs` | `COLLECTION` | `business_id ASCENDING, date DESCENDING` | `READY` |
| 18 | `CICAgLjy8IAK` | `approval_policies` | `COLLECTION` | `businessId ASCENDING, entityType ASCENDING` | `READY` |
| 19 | `CICAgOjXh4EK` | `transactions` | `COLLECTION` | `business_id ASCENDING, date DESCENDING` | `READY` |
| 20 | `CICAgNiroIEK` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, status ASCENDING, date DESCENDING` | `READY` |
| 21 | `CICAgJj7z4EK` | `audit_logs` | `COLLECTION` | `business_id ASCENDING, timestamp DESCENDING` | `READY` |
| 22 | `CICAgNjpgYIK` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, credit_account ASCENDING, date DESCENDING` | `READY` |
| 23 | `CICAgLjRyYIK` | `invitations` | `COLLECTION` | `normalizedEmail ASCENDING, status ASCENDING` | `READY` |
| 24 | `CICAgJjF9oIK` | `events` | `COLLECTION` | `business_id ASCENDING, timestamp DESCENDING` | `READY` |
| 25 | `CICAgLiIkYMK` | `payroll_cycles` | `COLLECTION` | `businessId ASCENDING, status ASCENDING` | `READY` |
| 26 | `CICAgJiUpoMK` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, date DESCENDING` | `READY` |
| 27 | `CICAgNi47oMK` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, branchId ASCENDING, date DESCENDING` | `READY` |
| 28 | `CICAgJiH2JAK` | `payroll_cycles` | `COLLECTION` | `business_id ASCENDING, status ASCENDING` | `READY` |
| 29 | `CICAgJjmiJEK` | `approval_instances` | `COLLECTION` | `businessId ASCENDING, workflowInstanceId ASCENDING` | `READY` |
| 30 | `CICAgLiIjZIK` | `workflow_dead_letters` | `COLLECTION` | `businessId ASCENDING, resolved ASCENDING` | `READY` |
| 31 | `CICAgJiUsZIK` | `transactions` | `COLLECTION` | `business_id ASCENDING, type ASCENDING, status ASCENDING, commission_claimed ASCENDING` | `READY` |
| 32 | `CICAgJjFqZMK` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, type ASCENDING, date DESCENDING` | `READY` |
| 33 | `CICAgNjp5ZMK` | `employees` | `COLLECTION` | `business_id ASCENDING, status ASCENDING` | `READY` |
| 34 | `CICAgNi47sMK` | `employees` | `COLLECTION` | `firebase_uid ASCENDING, status ASCENDING` | `READY` |
| 35 | `CICAgJiUpoML` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, debit_account ASCENDING, date DESCENDING` | `READY` |
| 36 | `CICAgNi47oML` | `attendance_logs` | `COLLECTION` | `business_id ASCENDING, employeeId ASCENDING, clockIn DESCENDING` | `READY` |
| 37 | `CICAgJiH2JAL` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, cost_center_id ASCENDING` | `READY` |
| 38 | `CICAgJjFqZML` | `leaves` | `COLLECTION` | `business_id ASCENDING, employeeId ASCENDING` | `READY` |

---

## 4. Matrice de réconciliation (Gates D & E)

### 10. Matrice des cinq index cibles avant déploiement

| Index | Collection & définition complète | Local | Production avant | État avant | Action décidée |
|---|---|---|---|---|---|
| Index 1 | `ledger_transactions` (`COLLECTION`) : `business_id ASCENDING, branch_id ASCENDING, date DESCENDING` | Présent | Absent | N/A | `CREATE — MISSING` |
| Index 2 | `attendance_logs` (`COLLECTION`) : `business_id ASCENDING, status ASCENDING, date DESCENDING` | Présent | Absent | N/A | `CREATE — MISSING` |
| Index 3 | `attendance_records` (`COLLECTION`) : `business_id ASCENDING, date DESCENDING` | Présent | Absent | N/A | `CREATE — MISSING` |
| Index 4 | `attendance_records` (`COLLECTION`) : `business_id ASCENDING, employeeId ASCENDING, date DESCENDING` | Présent | Absent | N/A | `CREATE — MISSING` |
| Index 5 | `leave_requests` (`COLLECTION`) : `business_id ASCENDING, status ASCENDING, createdAt DESCENDING` | Présent | Absent | N/A | `CREATE — MISSING` |

### 11. Liste des index manquants avant déploiement
1. `ledger_transactions | COLLECTION | business_id ASCENDING, branch_id ASCENDING, date DESCENDING`
2. `attendance_logs | COLLECTION | business_id ASCENDING, status ASCENDING, date DESCENDING`
3. `attendance_records | COLLECTION | business_id ASCENDING, date DESCENDING`
4. `attendance_records | COLLECTION | business_id ASCENDING, employeeId ASCENDING, date DESCENDING`
5. `leave_requests | COLLECTION | business_id ASCENDING, status ASCENDING, createdAt DESCENDING`

### 12. Répartition `READY` / `CREATING` (avant vs après)
- **Avant déploiement :** `38 READY`, `0 CREATING`, `0 ERROR`
- **Après déploiement :** `38 READY`, `5 CREATING`, `0 ERROR`

### 13. Preuve de conservation des 38 index existants
- Avant déploiement : `EXTRA_IN_PROD = 0` (les 38 index Production étaient un sous-ensemble strict des 43 définitions locales).
- Déploiement exécuté **sans `--force`**.
- Après déploiement : comparaison par `Index ID` exact entre l'inventaire avant et l'inventaire après : **`PRESERVED_38_COUNT = 38/38`**, **`DELETED_IDS_COUNT = 0`**.

---

## 5. Exécution du déploiement contrôlé — Gate F

### 14. Commande exécutée
```powershell
npx firebase-tools deploy --only firestore:indexes --project finopsht
```

### 15. Code de sortie et logs complets
- **Code de sortie :** `0`
- **Durée :** `14s`
- **Sortie complète :**
```text
=== Deploying to 'finopsht'...

i  deploying firestore
i  firestore: ensuring required API firestore.googleapis.com is enabled...
i  firestore: ensuring required API firestore.googleapis.com is enabled...
i  firestore: reading indexes from firestore.indexes.json...
i  firestore: deploying indexes...
+  firestore: deployed indexes in firestore.indexes.json successfully for ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a database

+  Deploy complete!

Project Console: https://console.firebase.google.com/project/finopsht/overview
```

---

## 6. Vérification post-déploiement — Gate G

Interrogation directe indépendante via `firestore_list_indexes` sur `projects/finopsht/databases/ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a/collectionGroups/-` à `2026-12-14T22:29:15-05:00`.

### 16 & 17. Inventaire Production après déploiement et comparaison avant/après

| Métrique | Avant déploiement | Après déploiement | Écart |
|---|---|---|---|
| Total index Production | `38` | `43` | `+5` |
| Index `READY` | `38` | `38` | `0` |
| Index `CREATING` | `0` | `5` | `+5` |
| Index en `ERROR` / `NEEDS_REPAIR` | `0` | `0` | `0` |
| Index existants conservés (par ID) | `38/38` | `38/38` | `0 supprimé` |
| Correspondant aux 43 définitions locales | `38` | `43` | `+5` (`43/43`) |
| Index Production hors fichier local | `0` | `0` | `0` |
| Définitions locales absentes de Production | `5` | `0` | `-5` (`0 manquant`) |

### 18. Statut final des cinq index cibles (nouvellement créés)

| Index | Index ID Production | Collection | Scope | Champs vérifiés (ordre & direction) | État post-déploiement |
|---|---|---|---|---|---|
| Index 1 | `CICAgLjy8IAJ` | `ledger_transactions` | `COLLECTION` | `business_id ASCENDING, branch_id ASCENDING, date DESCENDING` | `CREATING` |
| Index 2 | `CICAgJiH2NAI` | `attendance_logs` | `COLLECTION` | `business_id ASCENDING, status ASCENDING, date DESCENDING` | `CREATING` |
| Index 3 | `CICAgNjp5ZMJ` | `attendance_records` | `COLLECTION` | `business_id ASCENDING, date DESCENDING` | `CREATING` |
| Index 4 | `CICAgLiIkYMJ` | `attendance_records` | `COLLECTION` | `business_id ASCENDING, employeeId ASCENDING, date DESCENDING` | `CREATING` |
| Index 5 | `CICAgJim14AL` | `leave_requests` | `COLLECTION` | `business_id ASCENDING, status ASCENDING, createdAt DESCENDING` | `CREATING` |

Les 38 index précédemment `READY` demeurent tous présents et `READY` avec leurs identifiants inchangés.

---

## 7. Contrôle de non-régression (§11)

### 19. Confirmation de non-modification
- `firestore.rules` : inchangé, aucun déploiement de Rules effectué.
- Aucune collection supprimée, aucun document métier modifié.
- Aucun index existant supprimé (`38/38` conservés, `0` suppression).
- Aucune modification de code applicatif, `firebase.json` ou `firestore.indexes.json` (`POST_UNSTAGED=0`, `POST_CACHED=0`, `HEAD=d7408d11a87592a98c3a417bf7167fc1c1e084d7`).
- Aucun déploiement manuel Vercel.
- Aucun changement de facturation ou d'autre configuration Firebase.

---

## 8. Limites, risques résiduels et verdict final

### 20. Limites et risques résiduels
- **Construction asynchrone Firestore :** Les 5 nouveaux index sont actuellement en état `CREATING` côté Google Cloud Firestore. Tant qu'ils ne sont pas passés à `READY`, les requêtes composites qui en dépendent spécifiquement (`ledger_transactions` par `branch_id`, `attendance_logs` par `status`, `attendance_records` par `date` / `employeeId`, `leave_requests` par `status` + `createdAt`) ne sont pas encore servies par ces index.
- Conformément au §14, aucune boucle d'attente active n'a été exécutée. Une vérification ponctuelle ultérieure en lecture seule (`firestore_list_indexes`) confirmera le passage des 5 index à `READY` (43/43 `READY`).

### 21. Verdict final

- **Verdict principal :** `GATE 4C2B-R2B PARTIAL — DEPLOYMENT ACCEPTED, INDEXES STILL CREATING`
- **Résultat du déploiement :** `DEPLOYMENT SUCCESS`
- **État de disponibilité des index :** `INDEXES STILL CREATING` (`38 READY`, `5 CREATING`, `0 ERROR`, `43/43` alignés avec `firestore.indexes.json`)
