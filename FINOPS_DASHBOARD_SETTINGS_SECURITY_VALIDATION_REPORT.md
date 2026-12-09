# FINOPS — RAPPORT DE VALIDATION SÉCURITÉ TRANSVERSALE DASHBOARD + SETTINGS

**Périmètre :** Contrôles RBAC, isolation multi-tenant / succursale, résistance au contournement API, sécurité IA CFO et traçabilité des exports.  
**Verdict sécurité :** **`PARTIAL`** — Les barrières RBAC, l'isolation tenant/succursale, le *fail-closed* des rôles/profils inconnus et la séparation erreurs réseau vs sécurité sont **`PASS`** ; la journalisation des exports `DATA` reste client-side (`PARTIAL`) et les tests Emulator Firestore dédiés n'ont pas été rejoués (`NOT_VERIFIED`).

---

## 1. Matrice RBAC transversale vérifiée

| Rôle | Dashboard Export Exec | Dashboard Export Paie | Settings Admin / `updateSettings` | AI CFO (`/api/cfo/analyze` & Settings AI) | Approbation Transferts Internes | Statut |
|---|---|---|---|---|---|---|
| `SUPER_ADMIN` | `ALLOW` | `ALLOW` | `ALLOW` (global) | `ALLOW` | `ALLOW` (Maker-Checker) | `PASS` |
| `OWNER` | `ALLOW` | `ALLOW` | `ALLOW` (tenant uniquement, `SUPER_ADMIN` protégé) | `ALLOW` | `ALLOW` (Maker-Checker) | `PASS` |
| `MANAGER` | `ALLOW` (succursale) | `ALLOW` (succursale) | `DENY` sur matrices/politiques (`SETTINGS_UNAUTHORIZED`) | `DENY` dans Settings AI | `ALLOW` (Maker-Checker) | `PASS` |
| `ACCOUNTANT` | `ALLOW` | `ALLOW` | `DENY` (`SETTINGS_UNAUTHORIZED`) | `DENY` dans Settings AI | `DENY` | `PASS` |
| `AUDITOR` | `ALLOW` (lecture) | `DENY` (`EXPORT_UNAUTHORIZED`) | `DENY` (lecture seule `AUDIT`) | `DENY` dans Settings AI | `DENY` | `PASS` |
| `MASTER_HEAD_TELLER` | `DENY` | `DENY` | `DENY` | `DENY` | `DENY` (`transfer.approve` interdit) | `PASS` |
| `HEAD_TELLER` | `DENY` | `DENY` | `DENY` | `DENY` | `DENY` | `PASS` |
| `SENIOR_TELLER` | `DENY` | `DENY` | `DENY` | `DENY` | `DENY` | `PASS` |
| `JUNIOR_TELLER` | `DENY` | `DENY` | `DENY` | `DENY` | `DENY` | `PASS` |
| Rôle inconnu | `DENY` | `DENY` | `DENY` | `DENY` | `DENY` | `PASS` |

---

## 2. Points critiques de sécurité vérifiés

### 2.1 Settings AI — Non-contournement des erreurs d'authentification / autorisation
- **Défaut corrigé (`AiAssistantSection.tsx` + `settingsP2Utils.ts`) :** Auparavant, tout échec de `safeFetchJson("/api/cfo/analyze")` déclenchait `FinancialRatioEngine.calculate(payload)` dans le bloc `catch`. Un `401` ou `403` aurait donc pu déclencher un calcul local sur les données en mémoire.
- **Validation actuelle :** `isSecurityOrAuthError` intercepte `HTTP 401`, `HTTP 403`, `UNAUTHENTICATED`, `UNAUTHORIZED`, `FORBIDDEN`, `FORBIDDEN_TENANT_ACCESS`, `IDENTITY_SPOOFING_DETECTED`, `PERMISSION_DENIED`, `AUTHENTICATION_REQUIRED` et `ACCÈS REFUSÉ` (ainsi que `response.metrics.cash_flow === "[ACCÈS REFUSÉ]"`) et **bloque** tout repli local. Seules les erreurs réseau / indisponibilité (`503` / timeout) activent `FinancialRatioEngine.calculate`.

### 2.2 Settings DATA — Risque lié à la journalisation client-side & Correctif serveur minimal proposé
- **Constat honnête (`PARTIAL`) :** Dans `DataManagementSection.tsx`, la génération CSV/JSON est effectuée côté client à partir du `BusinessContext` et la journalisation (`ForensicLogRepository.createAndSignLog`) est un appel Firestore client-side non bloquant (`.catch(() => {})`). Un utilisateur malveillant disposant déjà des données chargées dans le navigateur peut extraire les données sans passer par `ForensicLogRepository`.
- **Correctif serveur minimal recommandé :** Créer un endpoint `POST /api/governance/export` (protégé par `authenticateToken`, `resolveServerRouteTenant` et vérification `OWNER`/`SUPER_ADMIN` côté Admin SDK) qui lit les collections côté serveur, enregistre de manière atomique l'événement `GOVERNANCE_DATA_EXPORT` dans `forensic_logs` via Admin SDK **avant** de renvoyer le fichier CSV/JSON au client.

### 2.3 Settings INTEGRATIONS — Disponibilité Firestore vs Session Auth
- `IntegrationSection.tsx` exécute une sonde réelle (`getDoc(doc(db, "businesses", currentBusiness.id))`) et distingue `AUTHENTICATED` (auth active, sonde en cours), `CONNECTED` (lecture Firestore réussie), `ERROR` (échec Firestore) et `DISCONNECTED` (non authentifié). Aucun secret/token n'est exposé.

### 2.4 Invariants préservés
- `OWNER ≠ SUPER_ADMIN` : vérifié dans `firestore.rules:759-760, 895-963`, `RolesPermissionsSection.tsx` et `BusinessAdministrationRepository.sanitizeSettingsPayloadForActor`.
- `AUDITOR` strictement en lecture seule (`PermissionService.ts:823-848`).
- `MASTER_HEAD_TELLER` sans approbation/rejet de transferts internes (`operationalProfilePolicy.ts:661`, `PermissionService.ts:724-725`).
- Aucune donnée Production modifiée ; aucun déploiement, commit ou push effectué.
