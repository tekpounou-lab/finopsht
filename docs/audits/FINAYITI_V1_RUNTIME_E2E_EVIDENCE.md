# FINAYITI V1 — PREUVES RUNTIME & E2E (LOTS A & D)

**Statut global :** **`PARTIAL`** (`node dist/server.cjs` validé en HTTP local ; Emulator Firestore et Navigateur E2E **`NOT_VERIFIED`**).

---

## 1. Preuves HTTP réelles sur `node dist/server.cjs` (exécutées)

- **Environnement :** Serveur compilé `node dist/server.cjs` sur `http://127.0.0.1:3000` (sans clé privée Production).
- **Résultats observés :**
  - `GET /api/health` -> **`200`**
  - `POST /api/accounting/periods/2026-03/close` -> **`401`** (sans token), **`503`** (jeton invalide, Admin SDK non initialisé — *fail-closed*)
  - `POST /api/kyc/submit` -> **`401`** (sans token), **`503`** (jeton invalide — *fail-closed*)
  - `POST /api/governance/export` -> **`401`** (sans token), **`503`** (jeton invalide — *fail-closed*)

---

## 2. Blocages environnementaux documentés (`NOT_VERIFIED`)

1. **LOT A — Java & Firestore Emulator absents :**
   - Commande `java -version` : `java : The term 'java' is not recognized...`
   - Conséquence : `firebase emulators:exec --only auth,firestore` ne peut pas démarrer Firestore Emulator sur cet hôte. Les tests Emulator des `firestore.rules` et les requêtes HTTP authentifiées de bout en bout (`POST /api/governance/export`, `POST /api/accounting/periods/:periodKey/close`, `POST /api/kyc/*`) restent **`NOT_VERIFIED`**.
2. **LOT D — Navigateur automatisable absent :**
   - Chrome DevTools (`DevToolsActivePort` ENOENT), Edge et Playwright sont absents de cet hôte.
   - Conséquence : tous les parcours UI navigateur desktop/mobile (Auth, Invitations, Personnel/Badges, Caisses/Transferts, Dashboard, Paie/Settings, Super Admin) restent **`NOT_VERIFIED`**.
