# FINAYITI V1 — RAPPORT D'IMPLÉMENTATION KYC DOCUMENTAIRE (LOT C)

**Statut :** **`PARTIAL`** (backend serveur, règles Firestore, sécurité RBAC/chemins et `5/5` tests unitaires **PASS** ; exécution Emulator Firestore & UI navigateur **`NOT_VERIFIED`**).

---

## 1. Architecture et règles implémentées (`src/services/kyc/KycService.ts`)

- **Collection Firestore :** `kyc_submissions` (ID déterministe `kyc_${businessId}`) + projection `businesses/{businessId}.kycStatus`.
- **Statuts :** `NOT_SUBMITTED` -> `PENDING_REVIEW` -> `APPROVED` | `REJECTED` (resoumission possible depuis `REJECTED` ; réécriture bloquée sur `APPROVED` via `KYC_ALREADY_APPROVED`).
- **Types de documents autorisés :** `BUSINESS_REGISTRATION`, `TAX_ID_NIF`, `OWNER_ID`, `PROOF_OF_ADDRESS`.
- **Contrôles fichiers :**
  - Formats MIME autorisés uniquement : `application/pdf`, `image/png`, `image/jpeg`.
  - Taille maximale : `10 Mo`.
  - Chemin de stockage strictement isolé sous `kyc/${businessId}/...` (blocage path traversal `..` et chemins cross-tenant).
- **RBAC & Séparation OWNER / SUPER_ADMIN :**
  - Consultation (`GET /api/kyc/status`, `GET /api/kyc/:businessId/documents/:docId`) et soumission (`POST /api/kyc/submit`) : `OWNER` (dans son tenant) et `SUPER_ADMIN` uniquement.
  - Revue (`POST /api/kyc/:businessId/review` — `APPROVE` / `REJECT` avec motif obligatoire `>= 5` caractères) : **`SUPER_ADMIN` exclusivement** (`requireSuperAdmin`). `OWNER` ne peut pas auto-approuver son KYC (`FORBIDDEN_SUPER_ADMIN_ONLY`).
- **Traçabilité forensic :** `KYC_SUBMITTED`, `KYC_APPROVED`, `KYC_REJECTED` (atomiques dans `runTransaction`) et `KYC_DOCUMENT_ACCESSED` écrits dans `forensic_logs` via Admin SDK.
- **Règles Firestore (`firestore.rules`) :** `match /kyc_submissions/{kycId}` : `allow get` réservé à `isSuperAdmin()` ou `isBusinessOwner(...)`, `allow list, create, update, delete: if false` (Server Admin SDK uniquement).

---

## 2. Tests et validation

- `src/tests/unit/security/KycWorkflow.test.ts` : **5/5 PASS** (soumission `OWNER`, path traversal/cross-tenant/MIME/taille, refus `MANAGER`/`AUDITOR`/Tellers/rôle inconnu, interdiction auto-approbation `OWNER`, approbation/rejet `SUPER_ADMIN` avec motif, audit `KYC_DOCUMENT_ACCESSED`).
- `node dist/server.cjs` : `POST /api/kyc/submit` -> `401` sans token, `503` *fail-closed* avec jeton invalide.
- **Non exécuté :** Tests Emulator Firestore (`java` absent) et UI navigateur.
