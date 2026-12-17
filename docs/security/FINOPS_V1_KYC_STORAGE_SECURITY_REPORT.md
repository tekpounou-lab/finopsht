# FINOPS ERP — RAPPORT DE SÉCURITÉ DU STOCKAGE BINAIRE KYC (FINOPS V1)

**Date :** 2026-12-09  
**Fichiers modifiés / créés :** `src/services/kyc/KycService.ts`, `src/lib/firebaseAdmin.ts`, `server.ts`, `storage.rules`, `firebase.json`, `src/tests/unit/security/KycWorkflow.test.ts`  
**Statut :** **`PASS`**

---

## 1. Implémentation livrée

- **Stockage binaire privé Firebase Storage (`storage.rules`) :** `allow read, write: if false;` sur tout le bucket (`kyc/{businessId}/{allPaths=**}` exclusivement servi par Admin SDK).
- **Endpoints serveur (`server.ts`) :**
  - `POST /api/kyc/upload` (`OWNER` / `SUPER_ADMIN` uniquement) : décode le binaire, vérifie la taille (`<= 10 Mo`), vérifie les **magic bytes réels** (`%PDF-`, `\x89PNG\r\n\x1a\n`, `\xFF\xD8\xFF`) via `detectMagicByteMimeType`, rejette tout MIME falsifié (`KYC_MIME_SPOOF_DETECTED`) ou binaire non autorisé (`INVALID_KYC_BINARY_SIGNATURE`), isole sous `kyc/${businessId}/${docId}_${safeName}`, calcule le hash SHA-256, téléverse dans Storage et écrit atomiquement `kyc_submissions` + `KYC_DOCUMENT_UPLOADED` dans `forensic_logs`.
  - `GET /api/kyc/:businessId/documents/:docId/download` : vérifie `OWNER` du tenant ou `SUPER_ADMIN`, écrit **obligatoirement** `KYC_DOCUMENT_DOWNLOADED` dans `forensic_logs` avant de retourner les octets (`AUDIT_LOG_FAILED` si échec), et renvoie avec `X-Content-Type-Options: nosniff`.

---

## 2. Preuves unitaires & Emulator E2E (`task-4361`, `task-4402`)

- **Vitest (`KycWorkflow.test.ts`) :** **6/6 PASS** (magic bytes, exécutable déguisé en `.pdf`, MIME mismatch, upload/download, échec forensic bloquant, path traversal, self-approval `OWNER` bloqué).
- **Emulator Storage + Firestore + Auth (`node dist/server.cjs`, `task-4402`, exit code `0`) :**
  - `PASS_KYC_SPOOF_EXE_REJECTED: 400 INVALID_KYC_BINARY_SIGNATURE`
  - `PASS_KYC_MANAGER_DENIED: 403`
  - `PASS_KYC_BINARY_UPLOAD: 201`
  - `PASS_STORAGE_RULES_DIRECT_CLIENT_DENIED`
  - `PASS_KYC_BINARY_DOWNLOAD_OWNER: 200` (octets identiques)
  - `PASS_KYC_DOWNLOAD_DENIED_CROSS_TENANT_AND_AUDITOR: 403 403`
  - `PASS_KYC_REVIEW_WORKFLOW: 403 200 APPROVED`
