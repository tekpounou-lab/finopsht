# FINOPS ERP — GATE 2B : FIREBASE EMULATOR VALIDATION REPORT

**Date :** 2026-12-14  
**Environnement isolé exclusif :**
- Projet Emulator : `demo-finopsht-emulator` (aucune connexion au projet Production `finopsht`)
- Auth Emulator : `127.0.0.1:9099`
- Firestore Emulator : `127.0.0.1:8088` (base nommée `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`)
- JDK : OpenJDK `21.0.13.1` (`C:\Users\yjanvier\AppData\Local\Programs\jdk-21\bin\java.exe`)

**Commande exacte :**
```powershell
npx firebase-tools emulators:exec --only auth,firestore --project demo-finopsht-emulator "node C:\Users\yjanvier\.gemini\antigravity\brain\c29d0bc2-2cb9-4467-badf-7baf406d6f1c\scratch\gate2b_emulator_verify.mjs"
```
**Code de sortie :** **`0`** (`GATE2B_EMULATOR_ALL_PASS`)

---

## 1. VALIDATION FIRESTORE RULES (ACCÈS CLIENT AUTHENTIFIÉ OWNER — HORS ADMIN SDK)

| Collection | Opération client | Résultat attendu | Résultat réel | Statut |
|---|---|---|---|---|
| `cash_movements` | `create` | `permission-denied` (403) | `403` | **PASS** |
| `cash_movements` | `update` | `permission-denied` (403) | `403` | **PASS** |
| `cash_movements` | `delete` | `permission-denied` (403) | `403` | **PASS** |
| `cash_closures` | `create` | `permission-denied` (403) | `403` | **PASS** |
| `cash_closures` | `update` | `permission-denied` (403) | `403` | **PASS** |
| `cash_closures` | `delete` | `permission-denied` (403) | `403` | **PASS** |
| `till_assignment_locks` | `read` | `permission-denied` (403) | `403` | **PASS** |
| `till_assignment_locks` | `write` | `permission-denied` (403) | `403` | **PASS** |
| `cash_movements` | `read` (OWNER tenant) | `200 OK` | `200` | **PASS** |
| `cash_closures` | `read` (OWNER tenant) | `200 OK` | `200` | **PASS** |

---

## 2. VALIDATION FIRESTORE INDEXES (`payroll_cycles`)

| Index / Requête | Schéma testé | Résultat réel | Statut |
|---|---|---|---|
| `payroll_cycles` (`business_id ASC + status ASC`) | `business_id == "biz_gate2b_demo" && status == "LOCKED"` (`limit: 101`) | `HTTP 200`, `1` doc retourné | **PASS** |
| `payroll_cycles` (`businessId ASC + status ASC`) | `businessId == "biz_gate2b_demo" && status == "SEALED"` (`limit: 101`) | `HTTP 200`, `1` doc retourné | **PASS** |

*(Le comportement fail-closed de `PayrollLockService` en cas d'index manquant, permission-denied, quota ou troncature >100 docs est également couvert et validé en `17/17` dans `PayrollLockQuotaAndSecurityOptimization.test.ts`.)*
