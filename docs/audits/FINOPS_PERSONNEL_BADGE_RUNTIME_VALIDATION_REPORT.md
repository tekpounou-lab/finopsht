# FINOPS — RAPPORT DE VALIDATION RUNTIME DU MODULE PERSONNEL / BADGES

**Date :** 2026-12-08  
**Environnement utilisé :** Serveur Express + Vite local (`http://127.0.0.1:3000`) connecté exclusivement aux émulateurs isolés Firebase Auth (`127.0.0.1:9099`) et Firestore (`127.0.0.1:8088`, projet `demo-finopsht-emulator`, base nommée issue de `firebase-applet-config.json`).  
**Données de test isolées :** `businesses/biz_badge_val_01`, `employees/emp_badge_val_test_1`, 2 succursales (`branch_val_main`, `branch_val_other`), 5 comptes de test (`OWNER`, `MANAGER` autorisé, `MANAGER` hors agence, `AUDITOR`, `SENIOR_TELLER`), nettoyés après validation.

---

## Tableau de résultats

| Fonctionnalité | Statut | Preuve |
|---|---|---|
| **Génération backend** | **PASS** | `POST /api/staff/badges/generate` en tant que `OWNER` → HTTP `201`, `badgeId: "bdg_a00480753ee587a91545c216aacd3649"`, `reused: false`. Un 2e appel sans `forceRegenerate` → HTTP `200`, `reused: true`, même ID. |
| **Persistance Firestore** | **PASS** | Document `employee_badges/bdg_a00480753ee587a91545c216aacd3649` relu directement dans Firestore Emulator (`exists: true`, `status: "ACTIVE"`), et `GET /api/staff/badges/employee/emp_badge_val_test_1?businessId=biz_badge_val_01` → HTTP `200` avec le même ID. |
| **Récupération après actualisation** | **NOT_VERIFIED** | La persistance backend et la relecture via `GET /api/staff/badges/employee/:employeeId` sont prouvées (`PASS`), mais le rechargement réel de `/dashboard?tab=personnel` dans Chrome n'a pas pu être exécuté : le débogage distant Chrome (`DevToolsActivePort` à `C:\Users\yjanvier\AppData\Local\Google\Chrome\User Data\DevToolsActivePort`) est absent (`ENOENT`). |
| **Affichage profil (`EmployeeProfileDialog`)** | **NOT_VERIFIED** | Non vérifié visuellement dans Chrome (`DevToolsActivePort` absent / connexion navigateur impossible). |
| **`ConnectedPersonnel`** | **NOT_VERIFIED** | Non vérifié visuellement dans Chrome (`DevToolsActivePort` absent / connexion navigateur impossible). |
| **Impression PDF** | **NOT_VERIFIED** | Non vérifié visuellement dans Chrome (`DevToolsActivePort` absent / connexion navigateur impossible). |
| **Scan caméra réelle** | **NOT_VERIFIED** | Aucune caméra physique ni session Chrome DevTools disponible dans cet environnement pour capturer un flux vidéo réel. |
| **Pointage entrée** | **PASS** | `POST /api/attendance/check-in` avec `method: "QR"`, `badgeId: "bdg_a00480753ee587a91545c216aacd3649"`, `qrSignature` et `badgePayload` issus du badge généré → HTTP `200`, `success: true`, `recordId: "sess_dac66127c668"`. |
| **Pointage sortie** | **PASS** | `POST /api/attendance/check-out` sur `sessionId: "sess_dac66127c668"` avec le même `badgePayload` signé → HTTP `200`, `success: true`. |
| **Régénération** | **PASS** | `POST /api/staff/badges/generate` avec `forceRegenerate: true` → HTTP `201`, nouveau badge `bdg_780a2582c086e7dd7bfbee6dd2881308` (`status: "ACTIVE"`), et ancien badge `bdg_a00480753ee587a91545c216aacd3649` passé à `status: "REVOKED"` dans Firestore Emulator. |
| **Rejet ancien QR** | **PASS** | `POST /api/attendance/check-in` avec l'ancien `badgeId` (`bdg_a00480753ee587a91545c216aacd3649`) et son `qrPayload` → rejeté HTTP `403`, `code: "BADGE_NOT_ACTIVE"`. |
| **Révocation** | **PASS** | `POST /api/staff/badges/bdg_780a2582c086e7dd7bfbee6dd2881308/revoke` → HTTP `200`, `status: "REVOKED"` vérifié en base, puis `POST /api/attendance/check-in` avec ce badge → rejeté HTTP `403`, `code: "BADGE_NOT_ACTIVE"`. |
| **RBAC et périmètre agence** | **PASS** | `MANAGER` sur `branch_val_main` → HTTP `201` ; `MANAGER` sur `branch_val_other` → HTTP `403` (`FORBIDDEN_BRANCH_ACCESS`) ; `AUDITOR` → HTTP `403` (`FORBIDDEN_ROLE`) ; `SENIOR_TELLER` → HTTP `403` (`FORBIDDEN_ROLE`) ; appel cross-tenant (`businessId: "biz_other_tenant"`) → HTTP `403` (`FORBIDDEN_TENANT_ACCESS`). |

---

## Découvertes et limites

- **Aucune anomalie backend détectée** : la chaîne API complète (génération, réutilisation sans doublon, persistance Firestore, pointage entrée/sortie, rotation atomique, rejet d'un badge révoqué, révocation, RBAC et isolation tenant/agence) a fonctionné du premier coup sur le serveur Express réel connecté aux émulateurs Auth/Firestore.
- **Blocage navigateur & caméra** : la validation visuelle dans Chrome (`/dashboard?tab=personnel`, rafraîchissement, `EmployeeProfileDialog`, `ConnectedPersonnel`, PDF, et scan caméra réelle) reste **NOT_VERIFIED** car Google Chrome n'avait pas le débogage distant activé (`DevToolsActivePort` introuvable) et aucune caméra physique n'était connectée.
- **État du serveur & données** : le serveur applicatif local démarré pour ce test (`task-3488`) a été arrêté et toutes les données de test (`biz_badge_val_01`, `emp_badge_val_test_1`, utilisateurs, badges, pointages) ont été supprimées de l'émulateur. Aucune donnée Production n'a été touchée.
