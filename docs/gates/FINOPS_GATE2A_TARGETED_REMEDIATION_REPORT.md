# FINOPS ERP — GATE 2A : TARGETED REMEDIATION REPORT

**Date :** 2026-12-14  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**SHA `HEAD` inchangé :** `0cb4cb84b97e24ee565101918abfa4f18e93eb4a` (aucun commit, aucun push, aucun test/build, aucun déploiement)

## VERDICT GATE 2A

**`REMEDIATION COMPLETE — READY FOR GATE 2B`**

---

## 1. CORRECTIONS EFFECTIVEMENT RÉALISÉES

### 1.1 `G1-01` — Retrait de la spécification AI Studio de `public/`
- **Fichiers modifiés/supprimés :**
  - Supprimé (local non commité) : `public/assets/aistudio/Paste_December_11__2026_-_10_18AM_7c775411`
  - Modifié : `.gitignore` (ajout de `public/assets/aistudio/`)
- **Ancien comportement :** Fichier interne de 884 lignes non référencé par le code mais copié dans `dist/` par Vite et servi publiquement.
- **Nouveau comportement :** Retiré de `public/` et exclu de Git pour empêcher toute réintroduction accidentelle.
- **Justification technique :** Élimine la fuite d'architecture interne sans affecter aucune ressource publique utilisée.

### 1.2 `G1-02` — Parcours d'inscription Email/Password (y compris `@icloud.com`) & Vérification Email
- **Fichiers créés/modifiés :**
  - Créé : `src/services/auth/emailVerificationGate.ts`
  - Modifié : `src/components/UnifiedAuthPortal.tsx`
  - Créé (tests prêts pour Gate 2B) : `src/tests/unit/security/EmailVerificationGateG102.test.ts`
- **Ancien comportement :** Lors d'une inscription manuelle (`createUserWithEmailAndPassword`, y compris avec `@icloud.com`), aucun `sendEmailVerification` n'était envoyé et l'utilisateur était immédiatement redirigé via `onLoginSuccess` avec `emailVerified: false`, provoquant un refus serveur lors de l'acceptation d'invitation.
- **Nouveau comportement :**
  - `sendEmailVerification` est appelé immédiatement après `createUserWithEmailAndPassword` (sans perdre l'UID ni le contexte d'invitation).
  - Un écran dédié `#email-verification-gate` bloque la poursuite tant que `emailVerified !== true` (inscription ET connexion manuelle non vérifiée).
  - Renvoi limité côté UI (`60s` de cooldown + max `5` tentatives/session via `canResendVerificationEmail`).
  - Bouton « J'ai vérifié mon email » exécutant `user.reload()` puis `user.getIdToken(true)` (`verifyAndReloadEmailState`) pour propager `email_verified: true` avant ré-orchestration et reprise du flux d'invitation.
- **Distinction Email/Password `@icloud.com` vs Apple Sign-In OAuth natif :**
  - **Parcours Email/Password avec `@icloud.com` :** corrigé et opérationnel via la porte de vérification email ci-dessus.
  - **Parcours Apple Sign-In natif (`OAuthProvider("apple.com")`) :** volontairement **non ajouté** dans ce Gate (nécessite un Apple Developer Account, un Services ID, une clé privée `.p8` et l'activation du provider Apple dans Firebase Console — prérequis externes non configurés).

### 1.3 `G1-04` — Clarification comptable `1910` / `2910` dans les relevés de caisse
- **Fichiers modifiés/créés :**
  - Modifié : `src/domains/cash/services/TillStatementService.ts` (`L365-L386`)
  - Créé (tests prêts pour Gate 2B) : `src/tests/unit/cash/TillStatementVarianceVsTransferG104.test.ts`
- **Ancien comportement :** Toute écriture GL touchant `1910` était classée en `VARIANCE` (`VARIANCE_OVERAGE_1910`), même lorsqu'il s'agissait d'un virement interne (`INTERNAL_TRANSFER` / `TRF-*` / `metadata.transferId`).
- **Nouveau comportement :** `TillStatementService` détecte en priorité les transferts internes explicites (`INTERNAL_TRANSFER`, `meta.transferId`/`transferType`, référence `TRF-`/`INT-TRF-`) et les classe en `TRANSFER` (`STT`/`TTS`), réservant `VARIANCE_OVERAGE_1910` et `VARIANCE_SHORTAGE_2910` aux véritables écarts de caisse — **sans inventer de nouveaux numéros de comptes et sans casser la compatibilité COA existante**.

---

## 2. POINTS DOCUMENTÉS & PRÉPARÉS SANS MODIFICATION RISQUÉE

### 2.1 `G1-05` — Réconciliation des dépendances (sans `npm install`/`ci` en Gate 2A)
- **Gestionnaire de référence :** **`npm`** (`vercel.json` exécute `"buildCommand": "npm run build"`).
- **Constat corrigé :** `package.json` déclare bien `"firebase": "^12.19.0"`, donc `bun.lock` (`^12.19.0`) est aligné avec `package.json`. En revanche, `package-lock.json` a perdu les bindings optionnels Windows/macOS (`@rolldown/binding-win32-x64-msvc`) lors d'une régénération sous Linux x64.
- **Actions Gate 2B :** vérifier `npm run lint` et `npm run build` sur Windows ; si un binding optionnel manque, régénérer proprement `package-lock.json` via `npm install --package-lock-only` (et décider si `bun.lock` est conservé ou retiré).

### 2.2 `G1-03` — Préparation `firestore.rules` & `firestore.indexes.json` (SANS DÉPLOIEMENT)
- **Règles intégrées dans `0cb4cb8` (non modifiées, non déployées) :**
  - `cash_movements/{id}` : `allow create, update, delete: if false;`
  - `cash_closures/{id}` : `allow create, update, delete: if false;`
  - `till_assignment_locks/{id}` : `allow read, write: if false;`
- **Index intégrés dans `0cb4cb8` (non déployés) :**
  - `payroll_cycles` (`business_id ASC, status ASC`)
  - `payroll_cycles` (`businessId ASC, status ASC`)
- **Ordre de déploiement recommandé (après validation Emulator en Gate 2B + autorisation explicite) :**
  1. Valider les 3 nouvelles règles + index sur Firebase Emulator (`demo-finopsht-emulator`).
  2. Déployer d'abord les index : `npx firebase-tools deploy --only firestore:indexes --project finopsht` (attendre l'état `READY` des index).
  3. Déployer ensuite les règles : `npx firebase-tools deploy --only firestore:rules --project finopsht`.
