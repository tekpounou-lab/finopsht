# FINOPS V1 — VALIDATION ENVIRONNEMENT & FIRESTORE EMULATOR (LOTS 1 & 2)

**Date :** 2026-12-08  
**Statut global :** **`BLOCKED`** (environnement) / **`NOT_VERIFIED`** (Firestore Rules & Storage Rules sur Emulator)

---

## 1. Diagnostic réel de l'environnement (LOT 1)

| Composant | Commande exécutée | Résultat exact | Statut |
|---|---|---|---|
| **Java (JRE / JDK 17+)** | `java -version` | `java : The term 'java' is not recognized...` (`CommandNotFoundException`) | **`BLOCKED`** |
| **Firebase CLI** | `npx firebase-tools --version` | `15.38.1` (exit code `0`) | `PASS` |
| **Configuration Emulators** | `firebase.json` | Auth (`127.0.0.1:9099`), Firestore (`127.0.0.1:8088`), `FINOPS_EMULATOR_ONLY=true` | `PASS` |
| **Règles Storage (`storage.rules`)** | `Test-Path storage.rules` | `False` — aucun fichier `storage.rules` présent dans le dépôt | **`NOT_IMPLEMENTED`** |

- **Conformité Stop-Gate :** Conformément aux règles d'intervention (aucune modification globale du système, `PATH` ou installation non autorisée), aucun JDK n'a été installé globalement sur cet hôte.

---

## 2. État des tests Firestore Rules & Storage Rules (LOT 2)

| Cible | Statut | Raison exacte |
|---|---|---|
| `accounting_periods` (`firestore.rules`) | **`NOT_VERIFIED`** / **`BLOCKED`** | Firestore Emulator impossible à démarrer sans Java. |
| `kyc_submissions` (`firestore.rules`) | **`NOT_VERIFIED`** / **`BLOCKED`** | Firestore Emulator impossible à démarrer sans Java. |
| Isolation multi-tenant & permissions `OWNER` / `SUPER_ADMIN` / `MANAGER` / `AUDITOR` sur Emulator | **`NOT_VERIFIED`** / **`BLOCKED`** | Firestore Emulator impossible à démarrer sans Java. |
| Firebase Storage Rules (téléversement/téléchargement binaire KYC) | **`NOT_IMPLEMENTED`** / **`NOT_VERIFIED`** | Aucun fichier `storage.rules` ni Firebase Storage Emulator configuré dans `firebase.json`. |

---

## 3. Actions exactes requises pour débloquer sur un poste ou CI adapté

1. Installer **Temurin / OpenJDK 17+** (ex. `winget install EclipseAdoptium.Temurin.17.JDK` ou image CI `ubuntu-latest` avec `actions/setup-java@v4` java-version `17`).
2. Exécuter en environnement isolé (projet `demo-finopsht-emulator`) :
   ```bash
   npx firebase-tools emulators:exec --only auth,firestore --project demo-finopsht-emulator "npx vitest run src/tests/integration/FirestoreRulesIntegrity.test.ts src/tests/integration/Phase20FirestoreRuntimeSecurity.test.ts"
   ```
3. Ajouter `storage.rules` et configurer l'émulateur `storage` dans `firebase.json` si le stockage binaire KYC est géré via Firebase Storage client/Admin.
