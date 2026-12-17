# FINOPS ERP — GATE 15D : EMPLOYEE WORKSPACE RUNTIME ERROR & MOBILE QR BADGE EXPORT REMEDIATION REPORT

**Date :** 15 décembre 2026  
**Dépôt :** `C:\Users\yjanvier\Documents\finopsht\finopsht`  
**Branche :** `main`  
**SHA de référence :** `412bbde5ccba53f52ba6f0406cb820608faa3d19`  
**Projet Firebase :** `finopsht` (`231531725507`)  
**Base Firestore :** `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a`  
**Périmètre :** Remédiation locale contrôlée (Incident A + Incident B), tests unitaires et Firestore Emulator. Aucun commit, aucun push, aucun déploiement Production, aucune modification de `firestore.rules` ou `firestore.indexes.json`.

---

## 1. Verdict final

**VERDICT : `PARTIAL`**

- **Remédiation locale Incident A (Employee Workspace) :** `PASS`
- **Remédiation locale Incident B (Mobile QR Badge Export) :** `PASS`
- **Tests automatisés unitaires + sécurité + badges (53/53) :** `PASS`
- **Tests Firestore Security Rules Emulator (11/11, OpenJDK 21) :** `PASS`
- **TypeScript (`npx tsc --noEmit`) :** `PASS`
- **Build Production (`npm run build` : Vite + `dist/server.cjs` + `api/_server.cjs`) :** `PASS`
- **Intégrité diff (`git diff --check`) :** `PASS`
- **Validation sur terminaux physiques réels (Android Chrome / iOS Safari + scan caméra réel) :** `BLOCKED` (aucun terminal physique Android/iOS connecté à l'environnement local).

> Conformément aux règles de Gate 15D, les vérifications sur appareils physiques non réalisables localement sont explicitement déclarées `BLOCKED` ; le verdict global est donc **`PARTIAL`** en attente d'une validation physique supervisée après une future Gate de déploiement autorisée.

---

## 2. Diagnostic — Incident A (Employee Workspace Runtime Error)

### Symptôme observé en Production
Après authentification réussie, certains utilisateurs voyaient la bannière `EnterpriseErrorBoundary` (`src/components/ui/ErrorBoundary.tsx:84`) :
> *« Anomalie d'affichage de la section. Un composant interne a rencontré une interruption contrôlée. Les données du système restent intègres. »*

### Causes racines identifiées (Phase 1 READ-ONLY)

1. **Absence totale d'isolation par section dans `MyWorkspace.tsx` :**
   - `DashboardShell.tsx:242` enveloppait l'intégralité de `<MyWorkspace>` dans un seul `<EnterpriseErrorBoundary sectionName="WORKSPACE_TAB">`.
   - Aucune des 13 sections internes de `MyWorkspace.tsx` (`dashboard`, `profile`, `employment`, `payroll`, `sales`, `schedule`, `attendance`, `badge`, `leaves`, `documents`, `notifications`, `activity`, `supervisor`) ne disposait de son propre `EnterpriseErrorBoundary`.
   - Une exception non capturée dans une seule section ou métrique faisait basculer **tout l'Employee Workspace** dans le fallback d'erreur, bloquant la navigation vers les autres onglets.
2. **Appel `AnalyticsEngine.generateSnapshot()` non protégé au montage (`MyWorkspace.tsx:718-759`) :**
   - `empSnapshot` était calculé dans `useMemo` sans `try/catch` et déréférencé directement (`empSnapshot.employeeScorecards[0]`). Toute donnée malformée ou cas limite déclenchait un crash complet avant même le rendu des onglets.
3. **Déréférencements non sécurisés et dépendance stricte au contexte dans les sous-sections :**
   - `MyPayrollSection.tsx:53` appelait `useBusinessContext()` au lieu de `useOptionalBusinessContext()`, lançant une exception fatale si rendu hors/avant initialisation du `BusinessProvider`.
   - `MyBadgeSection.tsx:193` : `employee.id.toUpperCase()` sans garde sur `employee.id`.
   - `MyEmploymentSection.tsx:200` : `c.status.toUpperCase()` et `new Date(c.generatedAt)` sans garde sur champs optionnels.
   - `MyActivitySection.tsx:63` : `log.action.toLowerCase()` et `log.actionDesc.toLowerCase()` sans garde.
   - `MyDocumentsSection.tsx:294` : `doc.title.toLowerCase()` et `doc.reference.toLowerCase()` sans garde.
4. **Gestion d'erreur silencieuse et fuite PII en console :**
   - `refreshWorkspaceContext` (`MyWorkspace.tsx:317-353`) avalait les erreurs HTTP (`/api/workspace/context`) dans un `console.warn` sans exposer d'état d'erreur explicite avec bouton « Réessayer » (créant une confusion entre erreur et état vide).
   - `MyWorkspace.tsx:392` journalisait `resolvedEmployee.email` dans `console.debug`.

---

## 3. Diagnostic — Incident B (Mobile QR Badge Export → Fichier Blanc)

### Symptôme observé en Production
- Le badge QR s'affiche correctement sur laptop.
- Sur mobile (iOS Safari / Android Chrome), le téléchargement se déclenche mais le fichier téléchargé apparaît **totalement blanc**.

### Causes racines identifiées (Phase 1 READ-ONLY)

1. **Bug `<foreignObject>` de `html-to-image` (`toPng`) sur navigateurs mobiles (`src/lib/generateBadgePdf.ts:255-310`) :**
   - `MyBadgeSection.tsx:136` rend la carte d'export avec `display: "none"`. `exportEmployeeBadgePdf` la déplaçait temporairement en `position: fixed; left: -9999px; display: flex` puis appelait `toPng(element, { pixelRatio: 2, backgroundColor: "#ffffff", skipFonts: true })`.
   - Sur iOS Safari (WebKit) et Android Chrome/WebView, la sérialisation SVG `<foreignObject>` d'un nœud hors écran contenant un `<QRCodeSVG>` imbriqué produit fréquemment un **PNG entièrement blanc** (~4 à 8 Ko).
   - La vérification `dataUrl.length > 500` (`generateBadgePdf.ts:289`) validait à tort ce PNG blanc et l'intégrait dans le PDF téléchargé.
2. **Fallback SVG-to-PNG fragile et sans vérification de contraste pixel (`generateBadgePdf.ts:43-89, 163-170`) :**
   - `renderSvgElementToPng()` ne vérifiait ni `viewBox`, ni `img.decode()`, ni la présence réelle de pixels sombres (`#000000`) sur fond blanc opaque (`#ffffff`) via `ctx.getImageData()`.
   - Si le rendu SVG échouait, le fallback dessinait silencieusement le texte `"QR SIGNÉ HMAC"` sans aucun QR code scannable.
3. **Cycle de vie `Blob` / `URL.revokeObjectURL` sur mobile (`pdf.save(fileName)`) :**
   - `jsPDF.save()` révoque l'URL objet de manière synchrone/précoce sur certains navigateurs mobiles, provoquant des téléchargements tronqués ou blancs.

---

## 4. Corrections implémentées

### 4.1 Incident A — Durcissement Employee Workspace
- **`src/pages/employee/MyWorkspace.tsx`** :
  - Isolation de la zone de contenu par onglet dans `<EnterpriseErrorBoundary key={activeTab} sectionName={...} onReset={() => refreshWorkspaceContext()}>` : un crash dans une section ne fait plus tomber l'en-tête, la barre de navigation ni les autres onglets.
  - Protection `try/catch` autour de `AnalyticsEngine.generateSnapshot(...)` avec état `scorecardError` explicite.
  - Ajout des états `workspaceContextLoading` et `workspaceContextError` + bannière d'alerte `#workspace-context-error-banner` (`role="alert"`) avec bouton **« Réessayer »** et messages sanitizés (sans secrets, tokens ni traces internes).
  - Suppression de `resolvedEmployee.email` du `console.debug`.
- **`src/pages/employee/components/MyPayrollSection.tsx`** :
  - Remplacement de `useBusinessContext()` par `useOptionalBusinessContext()`.
- **`src/pages/employee/components/MyEmploymentSection.tsx`**, **`MyActivitySection.tsx`**, **`MyDocumentsSection.tsx`**, **`MyBadgeSection.tsx`** :
  - Normalisation sécurisée (`String(... || "")`) sur tous les appels `.toUpperCase()`, `.toLowerCase()` et dates optionnelles.

### 4.2 Incident B — Pipeline d'export QR Badge déterministe & anti-fichier-blanc
- **`src/lib/generateBadgePdf.ts`** :
  - `isMobileBrowser()` : détection fiable iOS Safari, iPadOS desktop-UA (`Macintosh` + `maxTouchPoints > 1`), Android Chrome et pointeurs tactiles.
  - **Contournement mobile déterministe** : sur mobile, `exportEmployeeBadgePdf()` n'appelle plus `html-to-image` (`<foreignObject>`) et génère directement le PDF vectoriel `jsPDF` avec QR rasterisé vérifié. Sur desktop, le PNG `html-to-image` est vérifié par `verifyPngDataUrlHasDarkPixels()` avant intégration.
  - `renderSvgElementToVerifiedQrPng()` :
    - **Stratégie 1 (Canvas 2D `Path2D` / `<rect>` direct)** sur fond opaque `#ffffff` avec zone de silence 4 % et modules `#000000` (100 % immunisé contre le blanking SVG/WebKit).
    - **Stratégie 2 (SVG sérialisé avec `xmlns` + `viewBox` + `img.decode()`)** en secours.
    - **Vérification de contraste (`verifyCanvasHasQrContrast`)** : exige des pixels sombres (`darkRatio >= 0.01`) ET un fond clair opaque (`lightRatio >= 0.15`). Lève une erreur explicite (`"Échec de génération du QR code : l'image générée est vide ou blanche"`) au lieu d'émettre un fichier blanc.
  - `deliverBlobDownload()` : téléchargement `Blob` via `URL.createObjectURL` + `<a download rel="noopener">` avec révocation différée `setTimeout(..., 60_000)` (jamais synchrone).
  - `exportEmployeeBadgePng()` : export haute définition `800×1120` Canvas 2D pur, fond opaque `#ffffff`, QR vérifié `#000000`, empreinte `HMAC:xxxxxxxx`, vérification finale non-blanc et téléchargement mobile-safe.
  - Préservation intégrale du `badge.qrPayload` et de la signature HMAC-SHA256 (aucun secret exposé).
- **`src/pages/employee/components/MyBadgeSection.tsx`** :
  - Ajout du bouton **« Image PNG »** (optimisé mobile) utilisant `exportEmployeeBadgePng`, en complément du téléchargement PDF durci.

---

## 5. Fichiers modifiés et créés (8 fichiers)

| Statut | Fichier | Rôle |
|---|---|---|
| Modifié | `src/pages/employee/MyWorkspace.tsx` | Isolation per-section `EnterpriseErrorBoundary`, `try/catch` analytics, état erreur + retry explicite, suppression PII log |
| Modifié | `src/pages/employee/components/MyPayrollSection.tsx` | `useOptionalBusinessContext()` |
| Modifié | `src/pages/employee/components/MyEmploymentSection.tsx` | Gardes sûres sur `status` et `generatedAt` |
| Modifié | `src/pages/employee/components/MyActivitySection.tsx` | Gardes sûres sur `action` et `actionDesc` |
| Modifié | `src/pages/employee/components/MyDocumentsSection.tsx` | Gardes sûres sur `title` et `reference` |
| Modifié | `src/pages/employee/components/MyBadgeSection.tsx` | Garde sûre sur `employee.id` + bouton export `Image PNG` mobile |
| Modifié | `src/lib/generateBadgePdf.ts` | Moteur d'export PDF/PNG mobile-safe, `Path2D` QR rasterizer, vérification contraste non-blanc, `deliverBlobDownload` différé 60s |
| Créé | `src/tests/unit/security/Gate15DEmployeeWorkspaceAndQrExport.test.ts` | 12 tests unitaires couvrant Incidents A & B |

Fichiers protégés confirmés **intacts** : `firestore.rules`, `firestore.indexes.json`, `firebase.json`, `server.ts`, `BadgeAdminService.ts`.

---

## 6. Résultats des validations exécutées

| Validation | Commande | Résultat |
|---|---|---|
| Tests Gate 15D (Incident A + B) | `npx vitest run src/tests/unit/security/Gate15DEmployeeWorkspaceAndQrExport.test.ts` | **PASS (12/12)** |
| Tests Badge Download & Leave | `npx vitest run src/tests/unit/staff/LeaveRequestAndBadgeDownload.test.ts` | **PASS (6/6)** |
| Tests Badge HMAC Hardening | `npx vitest run src/tests/unit/security/Gate13BBadgeHmacHardening.test.ts` | **PASS (10/10)** |
| Tests Attendance Anti-Spoofing & HMAC | `npx vitest run src/tests/unit/security/Gate12AttendanceSecurityAndAntiSpoofing.test.ts` | **PASS (9/9)** |
| Tests Gate 15A Reliability | `npx vitest run src/tests/unit/security/Gate15AFinancialDataReliability.test.ts` | **PASS (11/11)** |
| Tests P025 Financial Rules | `npx vitest run src/tests/unit/security/P025FirestoreFinancialRules.test.ts` | **PASS (5/5)** |
| Firestore Emulator Rules (Gate 12 + 14B/14C) | `firebase-tools emulators:exec --only firestore --project demo-finopsht-emulator "npx vitest run Gate12FirestoreRulesEmulator Gate14BFirestoreRulesRbacMatrix"` (OpenJDK 21) | **PASS (11/11)** |
| Vérification TypeScript | `npx tsc --noEmit` | **PASS (0 erreur)** |
| Build Production | `npm run build` (Vite + `dist/server.cjs` + `api/_server.cjs`) | **PASS** |
| Intégrité diff Git | `git diff --check` | **PASS** |
| Test physique Android Chrome + scan caméra | Terminal physique non disponible localement | **BLOCKED** |
| Test physique iOS Safari + scan caméra | Terminal physique non disponible localement | **BLOCKED** |

**Total tests automatisés exécutés : 64/64 PASS.**

---

## 7. Sécurité, RBAC et non-régression

- Aucune modification des règles Firestore (`firestore.rules`), des index (`firestore.indexes.json`), du protocole HMAC (`BadgeAdminService.ts`), des rôles RBAC ni des comptes Production.
- Isolation multi-tenant et données personnelles strictement préservées (confirmée par les 11/11 tests Firestore Emulator).
- Aucune donnée sensible (email, token, secret HMAC) exposée dans les erreurs UI ou logs console.

---

## 8. État Git et conformité aux interdictions

- **Commit :** AUCUN
- **Push :** AUCUN
- **Déploiement Vercel / Firebase :** AUCUN
- **Migration de données :** AUCUNE
- **Modifications locales prêtes pour revue :** 7 fichiers modifiés + 1 fichier de test créé (+ ce rapport).

---

## 9. Prochaines étapes recommandées

1. **Gate d'intégration & déploiement contrôlé** (après autorisation explicite) pour intégrer les 8 fichiers Gate 15D sur `main` et déployer sur Vercel Production.
2. **Validation physique supervisée** sur un téléphone Android (Chrome) et un iPhone (Safari) :
   - Ouvrir `/dashboard?tab=employeeSpace`, vérifier l'absence de la bannière `EnterpriseErrorBoundary`.
   - Télécharger le badge en **PDF** et en **Image PNG**, vérifier que le fichier n'est plus blanc.
   - Scanner le badge téléchargé avec un second appareil / lecteur QR pour confirmer la lisibilité et le pointage HMAC.
