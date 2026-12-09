# FINOPS — AUDIT CIBLÉ DU MODULE PERSONNEL (`/dashboard?tab=personnel`)
## Génération, persistance, affichage profil et scan des badges employés

**Date de l'audit :** 2026-12-08  
**Portée :** Module `/dashboard?tab=personnel` (`ConnectedPersonnel`, `EmployeeDirectory`, `EmployeeProfileDialog`, `EmployeeBadgeCard`, `EmployeeBadgePreviewDialog`, `BadgeRepository`, `useQRScanner`, `CameraQrScanner`, `UnifiedAttendanceKioskModal`, `ServerAttendanceService`, `firestore.rules`)  
**Nature de la mission :** Audit technique et fonctionnel **STRICTEMENT READ-ONLY** (aucun fichier source modifié).

---

## A. Résultat global

- **Verdict global :** **FAIL**
- **État réel de la génération :** **FAIL** — Le bouton d'action ouvre un aperçu visuel avec un identifiant et un QR code synthétiques générés à la volée côté UI (`EmployeeDirectory.tsx:1590-1592`, `EmployeeBadgeCard.tsx:16-24`). `BadgeRepository.generateBadge` (`src/repositories/BadgeRepository.ts:56`) n'est appelé **nulle part** dans l'application.
- **État réel de la persistance :** **FAIL** — Aucun document n'est créé ni mis à jour dans la collection Firestore `employee_badges` lors de la génération ou de la prévisualisation depuis `/dashboard?tab=personnel`.
- **État réel de l'affichage dans le profil :** **FAIL** —
  1. `EmployeeProfileDialog.tsx` (`L35-40`, `L71-76`) affiche une icône statique `<QrCode />` de Lucide non scannable et ne reçoit ni ne lit `employee_badges`.
  2. L'onglet *Badges* du panneau latéral de `ConnectedPersonnel.tsx` (`L429`, `L833-853`) cherche un champ inexistant (`selectedBadge?.badgeNumber`), ne filtre pas `status === "ACTIVE"` et n'affiche pas de QR code ni d'aperçu du badge.
- **État réel du scanner :** **PARTIAL** — L'initialisation caméra (`CameraQrScanner.tsx` + `jsQR`) et la chaîne d'analyse (`useQRScanner.ts`) sont implémentées et fonctionnelles sur le plan technique, mais rejettent systématiquement les QR codes issus de `EmployeeDirectory` car ces derniers ne contiennent ni `signature` valide ni référence persistée dans `employee_badges`.
- **État réel de l'enregistrement après scan :** **PASS (côté backend)** / **FAIL (bout-en-bout depuis un badge généré)** — `ServerAttendanceService.ts` + `attendanceRoutes.ts` (`POST /api/attendance/check-in`, `POST /api/attendance/check-out`) valident correctement RBAC, tenant, branche, statut `ACTIVE`, expiration et signature (`40/40` tests unitaires de sécurité passés), mais bloquent légitimement tout badge non persisté (`BADGE_NOT_FOUND` / `INVALID_BADGE_SIGNATURE`).

---

## B. Tableau des anomalies

| ID | Gravité | Fichier & Fonction | Comportement attendu | Comportement observé | Cause racine prouvée | Conséquence utilisateur | Correction recommandée |
|---|---|---|---|---|---|---|---|
| **BADGE-01** | **CRITICAL** | `src/components/staff/EmployeeDirectory.tsx` (`action === 'badge'`, `L1119-1120`, `L1582-1594`) | Cliquer sur *QR Badge & ID* doit générer ou récupérer un badge persisté dans `employee_badges` avec `signature` cryptographique et `qrPayload` complet. | Ouvre `EmployeeBadgePreviewDialog` avec des valeurs factices non persistées (`BADGE_${id}`, `SIG_${id}`, `qrPayload: { id, name, role }`). `BadgeRepository.generateBadge` n'est jamais appelé. | Absence totale de câblage entre l'UI Personnel (`EmployeeDirectory` / `ConnectedPersonnel`) et `BadgeRepository.generateBadge` / API backend. | Le badge est purement éphémère, n'existe pas dans Firestore, disparaît au rechargement si aucun badge n'a été créé ailleurs, et échoue au scan. | Créer/utiliser une action backend (Admin SDK) pour émettre/régénérer le badge dans `employee_badges` et ouvrir l'aperçu avec le badge réellement persisté. |
| **BADGE-02** | **CRITICAL** | `EmployeeDirectory.tsx:1592`, `EmployeeBadgeCard.tsx:16-24` vs `useQRScanner.ts:196-205`, `ServerAttendanceService.ts:473-604` | Le QR code imprimé/affiché doit être reconnu par `useQRScanner` et accepté par `/api/attendance/check-in`. | Le scanner rejette systématiquement le badge (`INVALID_BADGE_SIGNATURE` ou `BADGE_NOT_FOUND`). | Le QR de `EmployeeBadgePreviewDialog` encode `{ id, name, role }` (sans `business_id` ni `signature`). Même sur l'onglet interne (`L1284-1311`), le fallback client génère `HMAC::btoa(...)` qui n'existe pas en base `employee_badges`. | Impossible de pointer par scan QR pour un employé dont le badge vient du module Personnel. | Supprimer les payloads synthétiques de fallback pour le scan ; encoder uniquement le `qrPayload` issu du document `employee_badges` persisté (`{ employee_id, business_id, branch_id, role, signature }`). |
| **BADGE-03** | **HIGH** | `src/components/staff/EmployeeProfileDialog.tsx` (`L35-40`, `L71-76`) | Le profil complet de l'employé doit afficher son badge actif réel (QR code scannable, statut, actions d'émission/régénération/PDF). | Affiche une icône statique `<QrCode />` (`L73`), calcule une variable `qrValue` inutilisée (`L35-40`) et ne reçoit aucun `badge` en prop. | Composant conçu uniquement en maquette visuelle statique sans raccordement à `employeeBadges`. | Le badge généré n'apparaît pas dans la fiche modale de l'employé. | Passer le badge `ACTIVE` (ou le charger) à `EmployeeProfileDialog` et afficher `<EmployeeBadgeCard />` / `<QRCodeSVG />` + bouton *Générer / Régénérer / Télécharger PDF*. |
| **BADGE-04** | **HIGH** | `src/components/ConnectedPersonnel.tsx` (`L429`, `L833-853`) & `EmployeeDirectory.tsx` (`L1284`) | L'onglet *Badges* du profil doit afficher le badge `ACTIVE` courant, son vrai identifiant/numéro de série et permettre de l'afficher/imprimer. | 1) `.find(b => b.employeeId === selectedEmployee.id)` ne filtre pas `b.status === "ACTIVE"` (risque de prendre un badge `REVOKED`). 2) Lit `selectedBadge?.badgeNumber` (`L849`), champ absent de `ExtendedEmployeeBadge` (retombe sur `BDG-...`). 3) N'affiche aucun QR code ni bouton d'émission. | Désynchronisation entre le schéma `ExtendedEmployeeBadge` (`id`, `signature`, `qrPayload`, `status`) et les champs lus par `ConnectedPersonnel.tsx`. | Même lorsqu'un badge existe en base, le profil latéral affiche un faux code `BDG-...`, peut afficher un badge révoqué et ne montre pas le QR code. | Filtrer strictement `b.status === "ACTIVE"`, afficher `selectedBadge.id`, statut, date d'expiration, `<QRCodeSVG value={selectedBadge.qrPayload} />` et bouton d'émission/régénération. |
| **BADGE-05** | **HIGH** | `src/repositories/BadgeRepository.ts` (`L56-165`) & `firestore.rules:1631` | La génération, révocation et rotation de badges doivent être exécutées atomiquement côté backend (Admin SDK) avec RBAC et périmètre agence stricts. | `BadgeRepository.generateBadge` écrit directement via Client SDK (`TransactionEngine`) et lit `getDocs(q)` (`L129`) *hors* transaction avant `transaction.update` (`L131`). | Absence de route Express dédiée `/api/staff/badges/*` ; risque de concurrence créant 2 badges `ACTIVE` simultanés, ce qui provoque `AMBIGUOUS_ACTIVE_BADGES` (`409`) côté `ServerAttendanceService.ts:554`. | Contournement potentiel des contrôles serveur et risque de blocage du pointage en cas de double-clic / régénération concurrente. | Déplacer l'émission/révocation/suspension vers un service backend (`BadgeAdminService` + routes `/api/staff/badges/*`) dans une transaction Admin SDK atomique. |

---

## C. Cartographie technique du flux réel

```text
1. Création employé
   └─► EmployeeRepository / provisioning → collection `employees` (id, business_id, branchId, departmentId, role)
        │
2. Action "QR Badge & ID" dans Personnel (`EmployeeTable.tsx:490` → `EmployeeDirectory.tsx:1119`)
   └─► ❌ DYSFONCTIONNEMENT #1 (BADGE-01) :
       N'appelle PAS `BadgeRepository.generateBadge`.
       Ouvre `EmployeeBadgePreviewDialog` avec `badgeToken="BADGE_<id>"`, `signature="SIG_<id>"`,
       et `qrPayload='{"id":...,"name":...,"role":...}'` (aucune écriture dans `employee_badges`).
        │
3. Persistance & Abonnement temps réel (`useEmployeeBadges` → `useRepositories.ts:414`)
   └─► Écoute `employee_badges` (`where("business_id", "==", businessId)`).
       Comme rien n'a été écrit, `employeeBadges` reste vide pour cet employé après actualisation.
        │
4. Affichage dans le Profil Employé
   ├─► `EmployeeProfileDialog.tsx:73` → ❌ DYSFONCTIONNEMENT #2 (BADGE-03) : Icône `<QrCode />` statique, aucune donnée `employee_badges`.
   └─► `ConnectedPersonnel.tsx:429,849` → ❌ DYSFONCTIONNEMENT #2 (BADGE-04) : `find()` sans `status === "ACTIVE"` + lit `badgeNumber` inexistant + aucun QR affiché.
        │
5. Scan Caméra (`CameraQrScanner.tsx` + `jsQR`) → `UnifiedAttendanceKioskModal` / `useQRScanner.ts:132`
   └─► Décode le JSON du QR code :
       - `EmployeeBadgePreviewDialog` fournit `{ id, name, role }` → `signature = ""`, `businessId = ""`.
       - `verifyScannedBadgeSecurity` (`clientActorResolver.ts:120`, `requireSignature: true`) → ❌ REJET (`INVALID_BADGE_SIGNATURE` / `BADGE_NOT_FOUND`).
        │
6. Enregistrement Backend (`attendanceRoutes.ts` → `ServerAttendanceService.ts:473-604`)
   └─► Vérifie `employee_badges` (`ACTIVE`, non expiré, `signature` exacte, `business_id`, `branch_id`).
       Tout badge non persisté est rejeté (`403 INVALID_BADGE_SIGNATURE` ou `404 BADGE_NOT_FOUND`).
```

---

## D. Plan de correction priorisé

1. **Priorité 1 (Backend atomique — `BadgeAdminService` + `server.ts`)** :
   - Créer `src/domains/staff/services/BadgeAdminService.ts` (ou étendre `server.ts`) avec les endpoints authentifiés `POST /api/staff/badges/generate` et `POST /api/staff/badges/:badgeId/revoke` utilisant `getAdminFirestore().runTransaction(...)` :
     - Vérification RBAC (`OWNER`, `ADMIN`, `MANAGER` scopé par `branch_id`, `SUPER_ADMIN`) et appartenance de l'employé au tenant.
     - Révocation atomique de tout badge `ACTIVE` existant avant création du nouveau document `employee_badges` (garantit l'unicité `ACTIVE` et évite `AMBIGUOUS_ACTIVE_BADGES`).
     - Journalisation d'audit HMAC.
   - Mettre à jour `src/repositories/BadgeRepository.ts` pour déléguer `generateBadge` et `revokeBadge` à ces routes backend (suppression de l'écriture Client SDK directe).
2. **Priorité 2 (Câblage génération dans `EmployeeDirectory.tsx` & `EmployeeBadgePreviewDialog.tsx`)** :
   - Lors de l'ouverture/génération depuis `EmployeeTable.tsx` / `EmployeeDirectory.tsx`, vérifier si un badge `ACTIVE` existe déjà dans `employeeBadges` ; sinon appeler `BadgeRepository.generateBadge(...)` (et ajouter un bouton explicite « Régénérer le badge » avec confirmation qui révoque l'ancien et émet un nouveau badge persisté).
   - Passer strictement `badge.id`, `badge.signature` et `badge.qrPayload` persistés à `EmployeeBadgePreviewDialog` et `EmployeeBadgeCard` (supprimer les payloads factices `{ id, name, role }` et `SIG_${id}`).
3. **Priorité 3 (Affichage réel dans le Profil Employé)** :
   - Dans `ConnectedPersonnel.tsx` (`L429`, `L833-853`) : filtrer `b.employeeId === selectedEmployee.id && b.status === "ACTIVE"`, afficher le vrai `selectedBadge.id`, son statut, sa date d'expiration, son QR code scannable (`<QRCodeSVG value={selectedBadge.qrPayload} />`) et des boutons *Générer / Régénérer / Imprimer PDF*.
   - Dans `EmployeeProfileDialog.tsx` : recevoir `activeBadge` (ou le résoudre via `employeeBadges`) et remplacer l'icône statique `<QrCode />` par le QR code réel du badge actif (ou un état « Aucun badge actif » avec action de génération si autorisé).
4. **Priorité 4 (Tests E2E / Unitaires)** :
   - Ajouter des tests unitaires et d'intégration couvrant : émission atomique d'un badge → unicité `ACTIVE` après régénération → résolution du QR payload généré par `verifyScannedBadgeSecurity` et `ServerAttendanceService.checkInWithAdmin` → refus des anciens badges `REVOKED`, des badges expirés, cross-tenant et cross-branch.

---

## E. État des validations

- **Tests exécutés et réussis :**
  - `npx vitest run src/tests/unit/security/AttendanceP02SecurityRemediation.test.ts src/tests/unit/security/AttendanceP0RbacRemediation.test.ts --maxWorkers=1` : **2 fichiers, 40/40 tests passés** (valident `ServerAttendanceService`, `verifyBadgeIfProvided`, `attendanceRoutes.ts`, RBAC, isolation tenant/branche et atomique check-in/out sur `adminDb` mocké).
- **Tests exécutés et échoués :** Aucun.
- **Tests non disponibles :** Aucun test unitaire ou E2E existant ne couvre le parcours UI `EmployeeDirectory` → `BadgeRepository.generateBadge` → `EmployeeProfileDialog` → `useQRScanner`.
- **Vérifications réellement effectuées dans le navigateur :** Non effectuées dans le cadre de cet audit statique read-only.
- **Vérifications caméra ou scanner physique :** Non réalisées (pas d'accès matériel caméra/scanner physique).

---
*Audit arrêté conformément aux instructions. En attente d'autorisation explicite avant toute implémentation de correctif.*
