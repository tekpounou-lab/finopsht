# FINOPS — RAPPORT DE VALIDATION RUNTIME E2E DES EXPORTS DE GOUVERNANCE

**Endpoint cible :** `POST /api/governance/export` (`node dist/server.cjs` + `DataManagementSection.tsx`)  
**Verdict global :** **`PARTIAL`** — Le bundle `dist/server.cjs` démarre réellement sans erreur `import.meta.env`, répond `200` sur `/api/health`, rejette `401`/`503` sur `/api/governance/export`, et les 6 suites Vitest (`71/71`) + `npm run lint` sont **`PASS`**. En revanche, le parcours HTTP authentifié complet sur Firestore Emulator (`OWNER` / `MANAGER` / `AUDITOR`) et la navigation navigateur restent **`NOT_VERIFIED`** en raison de l'absence de Java sur l'hôte (empêchant le démarrage de Firestore Emulator) et de l'absence de navigateur automatisable.

---

## 1. Tableau détaillé des contrôles exécutés

| Contrôle | Commande / Action exécutée | Environnement | Résultat exact observé | Statut | Limitation |
|---|---|---|---|---|---|
| Démarrage réel `node dist/server.cjs` + `GET /api/health` | `Start-Process node dist/server.cjs` -> `GET http://127.0.0.1:3000/api/health` | Local Node (`dist/server.cjs`) | `200` (`{"status":"ok","offlineReady":true,"service":"FinOps Enterprise ERP Engine"}`) ; aucune erreur `import.meta.env` | `PASS` | — |
| `POST /api/governance/export` sans token | `POST http://127.0.0.1:3000/api/governance/export` (sans header `Authorization`) | Local Node (`dist/server.cjs`) | HTTP `401` | `PASS` | — |
| `POST /api/governance/export` avec jeton invalide | `POST` avec `Authorization: Bearer invalid-token` | Local Node (`dist/server.cjs`) | HTTP `503` (*fail-closed* lorsque Admin SDK n'est pas initialisé) | `PASS` | — |
| Démarrage Firebase Auth + Firestore Emulator | `npx firebase-tools emulators:exec --only auth,firestore --project demo-finopsht-emulator ...` | Émulateur local isolé | Échec démarrage : `Error: Could not spawn java -version` (Java absent du `PATH` et des répertoires standard) | `NOT_VERIFIED` | Java JRE/JDK requis pour Firestore Emulator |
| Tests HTTP authentifiés `OWNER` / `MANAGER` / `AUDITOR`, spoofing tenant, 5 exports & écriture réelle `forensic_logs` sur émulateur | Script E2E prêt (`e2e_governance_export.mjs`) | Émulateur + `dist/server.cjs` | Non exécuté suite au blocage Java ci-dessus | `NOT_VERIFIED` | Dépend de Firestore Emulator ou d'un projet test Admin SDK isolé |
| Validation UI `/dashboard?tab=settings` section `DATA` | Parcours navigateur | Hôte Windows | Chrome DevTools MCP, Edge et Playwright absents de l'hôte | `NOT_VERIFIED` | Aucun navigateur automatisable disponible |
| Suite non-régression Vitest (6 fichiers) | `npx vitest run GovernanceExportServer.test.ts SettingsP2Sections.test.ts SettingsRbacAndGovernance.test.ts DashboardSixTabsAudit.test.ts PermissionService.test.ts FinancialRatioEngineCanonical.test.ts` | Vitest local isolé (mocks Admin SDK) | **6 fichiers, 71/71 tests PASS** (dont 6/6 dans `GovernanceExportServer.test.ts`) | `PASS` | Couvre la logique serveur avec `adminDb` mocké, ne remplace pas l'HTTP authentifié |
| Compilation TypeScript | `npm run lint` (`tsc --noEmit`) | Local | Code de sortie **0** | `PASS` | — |

---

## 2. Verdict et conditions pour passer à `PASS` complet

**Verdict global :** **`PARTIAL`**

Pour clôturer les deux seuls points `NOT_VERIFIED` sur un poste complet :
1. Installer Java (JRE/JDK 17+) et exécuter la commande déjà préparée :
   `npx firebase-tools emulators:exec --only auth,firestore --project demo-finopsht-emulator "node <scratch>/e2e_governance_export.mjs"`
2. Vérifier visuellement `/dashboard?tab=settings` (section `DATA`) dans Chrome avec DevTools actif.
