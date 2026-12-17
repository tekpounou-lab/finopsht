# FINOPS — SPRINT SETTINGS P2 : RAPPORT D'IMPLÉMENTATION FONCTIONNELLE

**Périmètre :** `/dashboard?tab=settings` — 4 sous-sections P2 (`DATA`, `INTEGRATIONS`, `AI`, `SECURITY / POLICIES`)  
**Verdict global :** **`PARTIAL`** (toutes les actions réelles disponibles sont implémentées, sécurisées et testées ; les capacités sans backend serveur restent explicitement marquées `NOT_IMPLEMENTED` / `NOT_CONFIGURED` / `NOT_VERIFIED`, sans aucune fausse simulation).

---

## 1. `DATA` — `DataManagementSection.tsx`

- **État initial :** 3 cartes d'export sans `onClick` et un bouton `"DÉMARRER UN ARCHIVAGE MANUEL"` inactif.
- **Fichiers modifiés / créés :**
  - `src/components/admin/settings/utils/settingsP2Utils.ts` (`canExportGovernanceData`, `buildTenantGovernanceExportPayload`, `escapeCsvCellSafe`)
  - `src/components/admin/settings/sections/DataManagementSection.tsx`
- **Fonctionnalités réellement implémentées :**
  - Exports réels **Grand Livre Complet** (`CSV` / `JSON`), **Base Employés** (`CSV` / `JSON`, sans salaires bruts), **Journaux d'Audit** (`JSON`).
  - Isolation stricte par `business_id` (`currentBusiness.id`).
  - Prévention d'injection de formules CSV (`=`, `+`, `-`, `@`).
  - Journalisation d'audit via `ForensicLogRepository.createAndSignLog` (`GOVERNANCE_DATA_EXPORT`) et `finopsEventOrchestrator.emit`.
- **Permissions appliquées :** `OWNER` et `SUPER_ADMIN` uniquement (*fail-closed* pour tous les autres rôles).
- **Restant `NOT_IMPLEMENTED` :** Archivage manuel à froid, purge et restauration destructive (aucun endpoint serveur de rétention dédié ; bouton désactivé et marqué `NOT_IMPLEMENTED`).

---

## 2. `INTEGRATIONS` — `IntegrationSection.tsx`

- **État initial :** Tableau codé en dur affichant faussement `MonCash`, `Twilio` et `Google Workspace` comme `CONNECTED` avec des boutons `"CONFIGURER"` / `"CONNECTER"` inactifs.
- **Fichiers modifiés / créés :**
  - `src/components/admin/settings/utils/settingsP2Utils.ts` (`resolveRealIntegrationsStatus`)
  - `src/components/admin/settings/sections/IntegrationSection.tsx`
- **Fonctionnalités réellement implémentées :**
  - Affichage honnête de l'état réel : `Firebase Auth & Firestore` (`CONNECTED` si session authentifiée + `businessId`, sinon `DISCONNECTED`), `MonCash` / `NatCash` / `Stripe` / `Twilio` (`NOT_CONFIGURED`), `Relais Email` (`NOT_VERIFIED`).
  - Zéro secret, token ou clé API exposé côté client ; zéro bouton factice.
- **Restant `NOT_IMPLEMENTED` :** Connecteurs webhooks/OAuth MonCash, NatCash, Stripe et Twilio côté `server.ts`.

---

## 3. `AI` — `AiAssistantSection.tsx`

- **État initial :** `INSIGHTS` statiques codés en dur et réponses simulées par `setTimeout`.
- **Fichiers modifiés / créés :**
  - `src/components/admin/settings/utils/settingsP2Utils.ts` (`canUseSettingsAiAssistant`)
  - `src/components/admin/settings/sections/AiAssistantSection.tsx`
- **Fonctionnalités réellement implémentées :**
  - Suppression totale de `setTimeout` et des insights fictifs.
  - Appel réel à `POST /api/cfo/analyze` (`server.ts:2669`, protégé par `authenticateToken`, `resolveServerRouteTenant`, `AICFOPermissionEngine`, `AICFOAuditService`) avec repli déterministe `FinancialRatioEngine.calculate` en cas d'indisponibilité de l'API.
  - Distinction visuelle claire entre réponse serveur `/api/cfo/analyze` et calcul déterministe local, avec états `loading`, `error` et `success`.
- **Permissions appliquées :** `SUPER_ADMIN`, `OWNER`, `ADMIN`.

---

## 4. `SECURITY / POLICIES` — `SecurityAuditSection.tsx`

- **État initial :** Toggle `MFA Obligatoire` affiché comme actif, toggle `Rotation des Mots de Passe` et `<textarea>` `Restrictions IP` sans persistance ni application backend.
- **Fichiers modifiés / créés :**
  - `src/components/admin/settings/utils/settingsP2Utils.ts` (`SECURITY_POLICIES_REGISTRY`)
  - `src/components/admin/settings/sections/SecurityAuditSection.tsx`
- **Fonctionnalités réellement implémentées :**
  - Suppression des toggles factices et du champ IP non persisté.
  - Affichage explicite en **`NOT_IMPLEMENTED`** pour `mfa_enforcement`, `password_rotation` et `ip_whitelist`, avec justification technique précise.
  - Conservation intégrale de l'onglet **`JOURNAL D'AUDIT`** réel (`ForensicLogRepository.listByBusiness` + recherche).
