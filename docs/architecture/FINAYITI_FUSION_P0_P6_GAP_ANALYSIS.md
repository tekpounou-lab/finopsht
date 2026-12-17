# FINAYITI FUSION — ANALYSE DES ÉCARTS P0–P6

**Date :** 2026-12-08  
**Référence :** `FINAYITI_FUSION_PRODUCT_COVERAGE_MATRIX.md`

---

## P0 — Blocages de mise en service / Environnement

### GAP-P0-01 : Validation E2E authentifiée `POST /api/governance/export` & Firestore Rules sur Emulator (`BLOCKED` — Environnement)
- **Description :** L'environnement d'exécution actuel ne dispose pas de Java JDK/JRE (`Error: Could not spawn java -version`), empêchant le démarrage de Firestore Emulator (`127.0.0.1:8088`).
- **Risque produit :** La preuve HTTP authentifiée de bout en bout (`OWNER` / `MANAGER` / `AUDITOR`, écriture réelle `forensic_logs` sur Admin SDK) et la revalidation des `firestore.rules` restent `NOT_VERIFIED` sur cet hôte.
- **Dépendances :** Installation Java JRE/JDK 17+ (ou exécution CI/CD avec émulateur configuré).
- **Preuve :** `FINOPS_GOVERNANCE_EXPORT_RUNTIME_E2E_REPORT.md` (`task-4126`, `task-4131`).
- **Critère d'acceptation :** Exécution réussie de `firebase emulators:exec --only auth,firestore` avec `e2e_governance_export.mjs` (`OWNER` = 200 × 5, `MANAGER`/`AUDITOR` = 403, 5 logs `GOVERNANCE_DATA_EXPORT` vérifiés).

### GAP-P0-02 : Validation visuelle navigateur absente sur l'ensemble des modules (`NOT_VERIFIED` — Environnement)
- **Description :** Chrome DevTools (`DevToolsActivePort` ENOENT), Edge et Playwright ne sont pas disponibles sur cet hôte.
- **Risque produit :** Les rendus UI, états loading/empty/error visuels, responsive mobile/desktop et téléchargements navigateur réels ne sont pas démontrés visuellement.
- **Dépendances :** Navigateur Chrome/Playwright disponible localement ou en CI.
- **Preuve :** `FINOPS_DASHBOARD_FINAL_FUNCTIONAL_VALIDATION_REPORT.md`, `FINOPS_PERSONNEL_BADGE_RUNTIME_VALIDATION_REPORT.md`, `FINOPS_GOVERNANCE_EXPORT_RUNTIME_E2E_REPORT.md`.
- **Critère d'acceptation :** Parcours E2E navigateur sur `/dashboard?tab=dashboard`, `/dashboard?tab=settings`, `/dashboard?tab=personnel` et `/dashboard?tab=cash`.

---

## P1 — Fondations produit

### GAP-P1-01 : Parcours Auth, Récupération de compte & Responsive non vérifiés en navigateur réel (`NOT_VERIFIED`)
- **Description :** `UnifiedAuthPortal.tsx`, `AccountRecovery.tsx`, `AcceptInvitation.tsx` et `Sidebar.tsx` sont implémentés et testés unitairement (`PhaseD1AuthMultiTenant.test.ts`, `P02BootstrapAndDeduplication.test.ts`), mais sans parcours UI navigateur.
- **Risque produit :** Régressions visuelles ou de navigation mobile/desktop non détectées.
- **Dépendances :** Navigateur E2E.
- **Critère d'acceptation :** Connexion, acceptation d'invitation, récupération de compte et menus vérifiés sur desktop et mobile.

---

## P2 — Organisation

### GAP-P2-01 : Module KYC documentaire absent (`NOT_IMPLEMENTED`)
- **Description :** Aucune fonctionnalité de soumission, vérification, validation ou rejet de documents KYC n'existe dans le codebase (`0` occurrence dans `src/` et `server.ts`). Seule l'approbation/activation d'entreprise par Super Admin (`/api/provisioning/activate-business`) est présente.
- **Risque produit :** Impossibilité de mener une conformité KYC documentaire automatisée avant activation commerciale.
- **Dépendances :** Spécification métier KYC, stockage sécurisé (`Firebase Storage`), règles Firestore et workflow Super Admin.
- **Preuve :** Recherche `kyc` / `KycDocument` dans `src/` et `server.ts`.
- **Critère d'acceptation :** Workflow complet soumission documents -> revue -> validation/rejet tracé et isolé par tenant.

---

## P3 — Comptabilité

### GAP-P3-01 : Clôture comptable périodique du Grand Livre incomplète (`NOT_IMPLEMENTED` partiel)
- **Description :** `PermissionService` déclare `accounting.period.close`, mais `server.ts` ne possède pas d'endpoint dédié de clôture/verrouillage de période comptable du Grand Livre (seules les clôtures de caisse et rapprochements bancaires existent).
- **Risque produit :** Risque de modification ou ajout d'écritures sur des périodes comptables déjà arrêtées.
- **Dépendances :** Modèle `accounting_periods` + règle Firestore + endpoint serveur.
- **Preuve :** Inventaire des routes `server.ts`.
- **Critère d'acceptation :** Endpoint serveur de clôture périodique verrouillant les écritures antérieures avec audit forensic.

### GAP-P3-02 : Validation runtime E2E Comptabilité / Rapprochement / FX non exécutée (`NOT_VERIFIED`)
- **Description :** Les modules Grand Livre, Taux centraux et Rapprochement bancaire ont des tests unitaires, mais pas encore de campagne runtime E2E équivalente à `FINOPS_TILLS_RUNTIME_VALIDATION_REPORT.md`.
- **Risque produit :** Divergence possible entre UI et persistance serveur sur scénarios multi-devises complexes.
- **Dépendances :** Firestore Emulator (Java).
- **Critère d'acceptation :** Scénarios E2E HTTP + Firestore Emulator pour écritures, conversions et rapprochement bancaire.

---

## P4 — Opérations financières

### GAP-P4-01 : Rendu UI navigateur Cash & Tills non vérifié (`NOT_VERIFIED`)
- **Description :** Le backend Tills/Safes/Transfers est **`RUNTIME_VALIDATED`** sur Emulator (`FINOPS_TILLS_RUNTIME_VALIDATION_REPORT.md`), mais le rendu UI dans `CashConsole.tsx` reste `NOT_VERIFIED` en navigateur réel.
- **Risque produit :** Faible côté sécurité/métier (déjà validé côté serveur), modéré côté ergonomie UI.
- **Dépendances :** Navigateur E2E.
- **Critère d'acceptation :** Ouverture/clôture de session et transfert validés dans Chrome.

---

## P5 — Pilotage

### GAP-P5-01 : Sous-sections Settings explicitement `NOT_IMPLEMENTED` (`DATA` archivage froid, `INTEGRATIONS` webhooks, `SECURITY / POLICIES`)
- **Description :** L'archivage manuel à froid (`DataManagementSection`), les connecteurs MonCash/NatCash/Stripe/Twilio (`IntegrationSection`), et l'enforcement MFA/rotation 90j/IP Whitelist (`SecurityAuditSection`) n'ont pas d'implémentation serveur. Ils sont désormais affichés honnêtement comme `NOT_IMPLEMENTED` / `NOT_CONFIGURED`.
- **Risque produit :** Fonctionnalités avancées d'automatisation et de durcissement sécurité non disponibles en self-service.
- **Dépendances :** Endpoints serveur dédiés + configuration secrets/webhooks + Firebase Auth MFA.
- **Preuve :** `FINOPS_SETTINGS_P2_FUNCTIONAL_IMPLEMENTATION_REPORT.md`.
- **Critère d'acceptation :** Soit implémentation serveur réelle, soit maintien assumé hors périmètre MVP.

---

## P6 — Écosystème

### GAP-P6-01 : Module Job Board totalement absent (`NOT_IMPLEMENTED`)
- **Description :** Aucune fonctionnalité de publication d'offres d'emploi, consultation publique des offres, dépôt de candidatures ou gestion des candidatures n'existe dans FINAYITI Fusion.
- **Risque produit :** Lot P6 incomplet si le Job Board fait partie du périmètre contractuel de lancement.
- **Dépendances :** Modèle de données `job_postings` / `job_applications`, pages publiques, RBAC employeur/candidat.
- **Preuve :** Recherche `jobBoard`, `candidat`, `offre` dans `src/`, `server.ts`, `AppRouter.tsx` (`0` résultat).
- **Critère d'acceptation :** CRUD offres par organisation autorisée, consultation/candidature publique, suivi candidatures.

### GAP-P6-02 : Formulaires publics (`ContactSales`, `DemoPage`) sans backend dédié (`NOT_VERIFIED` / `PARTIAL`)
- **Description :** Les pages publiques existent (`LandingPage.tsx`, `PricingPage.tsx`, `DemoPage.tsx`, `ContactSales.tsx`, `EnterprisePage.tsx`), mais aucun endpoint dédié de soumission/gestion des demandes publiques n'est exposé dans `server.ts`.
- **Risque produit :** Demandes commerciales potentiellement non persistées ou non routées vers le Super Admin.
- **Dépendances :** Endpoint public sécurisé (anti-spam/rate-limit) + console de traitement Super Admin.
- **Preuve :** Inventaire des routes `server.ts`.
- **Critère d'acceptation :** Soumission persistée et consultable par Super Admin.
