# FINOPS ERP V1 — KYC STORAGE-OPTIONAL READINESS REPORT

**Date :** 2026-12-09  
**Décision d'architecture :** Aucun passage au plan Blaze, aucune initialisation de Firebase Storage, aucun déploiement Storage Rules.  
**Verdict :** **`PARTIAL`** *(le workflow administratif KYC est complet, sécurisé et opérationnel sans Firebase Storage ; le dépôt/téléchargement binaire de justificatifs est volontairement désactivé en fail-closed `503` tant que Firebase Storage n'est pas provisionné ; les changements locaux ne sont pas encore commités/déployés).*

---

## 1. ARCHITECTURE AVANT / APRÈS

### Avant
- `getAdminStorageBucket()` dans `src/lib/firebaseAdmin.ts` retournait toujours un objet bucket construit depuis la config SDK / variable d'environnement, sans vérifier si Firebase Storage existait réellement.
- En absence de Firebase Storage (comme en Production sur `finopsht`), `POST /api/kyc/upload` et `GET /api/kyc/:businessId/documents/:docId/download` échouaient tardivement en `500` lors de l'appel GCS `.save()` / `.download()` (et `downloadKycBinaryDocument` écrivait un log `KYC_DOCUMENT_DOWNLOADED` avant même de savoir si le bucket existait).
- `submitKycDocuments` exigeait un tableau `documents` non vide avec `storagePath`, empêchant toute soumission administrative KYC sans fichier binaire.
- Aucun composant UI Settings ne séparait le dossier administratif KYC et l'état réel de disponibilité Storage.

### Après
- **Détection Storage fiable, cachée (TTL 5 min) et fail-closed** dans `src/lib/firebaseAdmin.ts` (`checkAdminStorageAvailability`, `invalidateStorageAvailabilityCache`) :
  - Ne se fie jamais à la seule présence de `storageBucket`, d'une variable d'environnement ou d'un nom de bucket.
  - Exécute une sonde réelle (`bucket.exists()` en Production, ou requête HTTP légère sur `FIREBASE_STORAGE_EMULATOR_HOST` en mode `FINOPS_EMULATOR_ONLY=true`) et met en cache le résultat pour éviter les erreurs répétées et les coûts inutiles.
  - Échoue toujours en fail-closed (`available: false`) sans impacter Firestore.
- **Séparation administratif vs documentaire** dans `src/services/kyc/KycService.ts` :
  - Nouvelle méthode `KycService.submitAdministrativeKyc` permettant à `OWNER` / `SUPER_ADMIN` de soumettre et resoumettre les informations administratives KYC (`legalName`, `nif`, `registrationNumber`, `address`, `notes`) sans Firebase Storage, avec journalisation `KYC_SUBMITTED`, verrouillage `APPROVED`, et revue `SUPER_ADMIN` inchangée.
  - `uploadKycBinaryDocument` et `downloadKycBinaryDocument` retournent explicitement `KYC_STORAGE_UNAVAILABLE` (`503`) si Storage est indisponible ou échoue à l'exécution, **sans écrire de faux document dans `kyc_submissions`** ni de faux log `KYC_DOCUMENT_DOWNLOADED`.
- **Interface frontend** (`src/components/admin/settings/sections/KycCompliancePanel.tsx` intégré dans `BusinessProfileSection.tsx`) :
  - Sépare clairement « 1. Informations Administratives KYC » et « 2. Justificatifs Documentaires ».
  - Désactive les actions d'upload et de téléchargement lorsque `storageAvailable === false` et affiche :
    > « Le dépôt de documents KYC est temporairement indisponible. Les opérations administratives restent accessibles. »

---

## 2. ENDPOINTS CONCERNÉS (`server.ts`)

| Endpoint | Rôle / Sécurité | Comportement sans Firebase Storage |
|---|---|---|
| `GET /api/kyc/status` | `OWNER` / `SUPER_ADMIN` (tenant isolé) | **200 OK** — retourne le dossier `kyc` + `storageAvailable: false` + `storageMessage`. |
| `POST /api/kyc/submit` | `OWNER` / `SUPER_ADMIN` (tenant isolé) | **200 OK** — accepte `administrativeInfo` sans `documents` via `KycService.submitAdministrativeKyc` (`PENDING_REVIEW`, `mode: "ADMINISTRATIVE_ONLY"`). |
| `POST /api/kyc/:businessId/review` | `SUPER_ADMIN` uniquement | **200 OK** — `APPROVE` ou `REJECT` (motif obligatoire ≥ 5 caractères) + forensic log. |
| `GET /api/kyc/:businessId/documents/:docId` | `OWNER` / `SUPER_ADMIN` | **200 / 404** — consultation métadonnées Firestore (sans Storage). |
| `POST /api/kyc/upload` | `OWNER` / `SUPER_ADMIN` (RBAC + tenant + MIME/taille vérifiés d'abord) | **503 SERVICE_UNAVAILABLE** (`KYC_STORAGE_UNAVAILABLE`) — aucun écriture Firestore. |
| `GET /api/kyc/:businessId/documents/:docId/download` | `OWNER` / `SUPER_ADMIN` | **503 SERVICE_UNAVAILABLE** (`KYC_STORAGE_UNAVAILABLE`) — aucun log `KYC_DOCUMENT_DOWNLOADED`. |

---

## 3. FONCTIONNALITÉS CONSERVÉES VS INDISPONIBLES

### Conservées sans régression
- Statuts `NOT_SUBMITTED`, `PENDING_REVIEW`, `APPROVED`, `REJECTED`.
- Soumission administrative KYC par `OWNER` (et `SUPER_ADMIN`).
- Resoumission après `REJECTED` avec motif affiché.
- Verrouillage strict après `APPROVED` (`KYC_ALREADY_APPROVED`).
- Revue exclusivement réservée à `SUPER_ADMIN` (`FORBIDDEN_SUPER_ADMIN_ONLY` pour `OWNER` et `MANAGER`).
- Motif obligatoire pour `REJECT` (`KYC_REJECTION_REASON_REQUIRED`).
- Isolation multi-tenant et règles Firestore `kyc_submissions` déjà déployées inchangées.
- Journalisation forensic atomique (`KYC_SUBMITTED`, `KYC_APPROVED`, `KYC_REJECTED`).

### Indisponibles (volontairement, sans plan Blaze)
- Téléversement binaire de pièces justificatives (`POST /api/kyc/upload` → `503`).
- Téléchargement binaire de pièces justificatives (`GET /api/kyc/:businessId/documents/:docId/download` → `503`).

---

## 4. TESTS, LINT & BUILD (RÉSULTATS RÉELS)

- **Vitest ciblé (`task-4632`) :**
  `npx vitest run src/tests/unit/security/KycWorkflow.test.ts src/tests/unit/security/GovernanceExportServer.test.ts src/tests/unit/security/SettingsP2Sections.test.ts src/tests/unit/security/SettingsRbacAndGovernance.test.ts`
  - Résultat : **Code de sortie `0` — `4 passed (4)` fichiers, `39 passed (39)` tests PASS**, dont `KycWorkflow.test.ts` : **`8 passed (8)`** (incluant le cycle administratif complet sans Storage, refus `OWNER`/`MANAGER`, resoumission après `REJECTED`, verrouillage après `APPROVED`, upload/download `KYC_STORAGE_UNAVAILABLE` `503` sans faux enregistrement documentaire ni faux log).
- **`npm run lint` (`tsc --noEmit`, `task-4641`) :** **Code de sortie `0` — PASS**.
- **`npm run build` (`task-4641`) :** **Code de sortie `0` — PASS** (`vite build` `4548` modules, `dist\server.cjs` `1.1mb`, `api\_server.cjs` `1.1mb`).

---

## 5. RISQUES RÉSIDUELS & STATUT PRODUCTION

1. **État local non déployé :** les modifications apportées dans `firebaseAdmin.ts`, `KycService.ts`, `server.ts`, `KycCompliancePanel.tsx`, `BusinessProfileSection.tsx` et `KycWorkflow.test.ts` sont locales et n'ont pas encore été commitées, poussées ni déployées sur Vercel.
2. **KYC documentaire en Production :** reste volontairement désactivé (`503`) sans plan Blaze / Firebase Storage.
3. **Browser E2E (Lot 5) :** reste `NOT_VERIFIED`.
