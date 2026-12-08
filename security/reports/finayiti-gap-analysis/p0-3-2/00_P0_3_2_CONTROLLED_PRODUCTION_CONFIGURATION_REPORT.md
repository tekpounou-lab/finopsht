# P0-3.2 — Controlled Production Configuration Remediation — FINOPS ERP

**Date :** 2026-12-08  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **`FAIL`** *(En attente d'autorisation explicite pour configurer `FORENSIC_HMAC_SECRET_V2` sur Vercel Production et installer/exécuter `gcloud` pour l'audit IAM/WIF).*

---

## 1. État Git initial et final
- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **Node.js :** `v24.11.1` | **Vercel CLI :** `68.6.0` (connecté : `tekpounou-lab`)
- **État Git inchangé :** aucun fichier applicatif, règle Firestore ou `.env*` modifié pendant P0-3.2 (`26` fichiers `M`, `22` entrées `??` + présent rapport).

## 2. Résultat de configuration HMAC V2 & Présence Production
- **Statut étape B :** **`WAITING_FOR_APPROVAL`** (aucune modification Vercel effectuée sans autorisation explicite).
- **Présence actuelle (`vercel env ls production`) :** `FORENSIC_HMAC_SECRET_V2` est **`MISSING`** (et `FORENSIC_HMAC_SECRET` est **`MISSING`**) en Production.
- **Aucune valeur secrète divulguée :** confirmé.
- **Méthode sécurisée prête (Vérifiée sur Vercel CLI `68.6.0` via `vercel env add --help`) :**
  ```powershell
  node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | vercel env add FORENSIC_HMAC_SECRET_V2 --environment production --sensitive --yes
  ```
  *(Génère 32 octets aléatoires = 64 caractères hexadécimaux sur `stdin` sans passer par les arguments ni l'historique shell, exclusivement sur `--environment production` en type `--sensitive`).*

## 3. Disponibilité `gcloud`, Identité GCP, Pool/Provider WIF & Conditions d'attributs
- **Google Cloud CLI (`gcloud`) :** **`GCLOUD_NOT_INSTALLED`** dans cet environnement Windows.
- **Procédure officielle d'installation Windows (attente d'autorisation) :** `winget install Google.CloudSDK` (ou installateur officiel Google Cloud SDK Windows).
- **Identité GCP, Pool `vercel-finops`, Provider OIDC (`https://oidc.vercel.com/tekpounou-labs-projects`), audience (`https://vercel.com/tekpounou-labs-projects`), mapping `google.subject` et conditions d'attributs :** **`NOT_VERIFIED`** tant que `gcloud` n'est pas installé et authentifié.

## 4. Analyse des permissions IAM requises (Least Privilege)

| Permission / Rôle minimal | Ressource | Justification métier | Principal | Condition / Restriction |
|---|---|---|---|---|
| `roles/datastore.user` | Projet `finopsht` | Lectures/écritures Firestore Admin SDK sur `ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a` | `finops-backend-sa@finopsht.iam.gserviceaccount.com` | Aucun rôle `Owner` / `Editor` |
| `roles/firebaseauth.admin` | Projet `finopsht` | Vérification ID tokens (`getAdminAuth().verifyIdToken`) et gestion utilisateurs serveur | `finops-backend-sa@finopsht.iam.gserviceaccount.com` | Périmètre projet `finopsht` |
| `roles/iam.workloadIdentityUser` | Service Account `finops-backend-sa@finopsht.iam.gserviceaccount.com` | Impersonation fédérée depuis Vercel OIDC sans clé JSON | `principalSet://iam.googleapis.com/projects/<GCP_PROJECT_NUMBER>/locations/global/workloadIdentityPools/vercel-finops/*` | Restreint à `tekpounou-labs-projects` / environnement `production` |

- **Permissions réelles actuelles sur GCP :** **`NOT_VERIFIED`** (`gcloud` absent).

## 5. Validation runtime Production & Contrôle fail-closed HMAC
- **Endpoints existants inspectés (`server.ts`) :**
  - `GET /api/health` (`L451`) : répond `status: "ok"` sans appeler Firebase Admin ni Firestore.
  - `GET /api/subscriptions/plans` (`L1948`) : appelle `getAdminFirestore().collection("subscription_plans").get()`, mais avale silencieusement les erreurs Admin (`L1971-1973`) avec fallback `DEFAULT_SUBSCRIPTION_PLANS`.
  - `GET /api/payroll/receivables` (`L1983`) : protégé par `authenticateToken` (exerce `getAdminAuth().verifyIdToken`) puis lecture Firestore sans mutation — meilleur candidat existant en lecture seule après redéploiement.
- **Runtime Production :** **`NOT_VERIFIED`** (aucun déploiement autorisé dans P0-3.2 ; un redéploiement Vercel sera nécessaire pour charger `FORENSIC_HMAC_SECRET_V2` après son ajout).
- **Bundle frontend (`dist/assets/index-BYfckJRR.js:605`) :** ne contient aucun secret (uniquement le libellé d'erreur `FORENSIC_HMAC_SECRET_V2`).

## 6. Résultats des tests ciblés (Étape G)

| Suite | Résultat | Interprétation exacte |
|---|---|---|
| `VercelWifFirebaseAdmin.test.ts` | **PASS — 15/15** | OIDC lazy, WIF authClient et binding `@google-cloud/firestore` vers la base nommée valides |
| `EmulatorIsolationFirebaseAdmin.test.ts` | **PASS — 8/8** | Isolation stricte émulateur (`FINOPS_EMULATOR_ONLY=true`) |
| `P01AccountingSecurityFoundations.test.ts` | **PASS — 18/18** | Fail-closed `FORENSIC_SECRET_MISSING`, `FORENSIC_SECRET_TOO_SHORT` (< 32), HMAC V2 valide |
| `FirebaseAdminSdkP0Integrity.test.ts` | **2/5 PASS, 3/5 FAIL** | **Défaut de configuration `.env.local` locale** (`FIREBASE_ADMIN_PRIVATE_KEY` sans `FIREBASE_ADMIN_CLIENT_EMAIL` ni WIF complet) ; confirme l'absence de fallback ADC silencieux (`FIREBASE_ADMIN_INCOMPLETE_ENV`) |

## 7. Actions nécessitant une autorisation explicite & Blocages restants
1. **Autoriser l'ajout de `FORENSIC_HMAC_SECRET_V2` sur Vercel Production** (`vercel env add FORENSIC_HMAC_SECRET_V2 --environment production --sensitive --yes` via pipe `stdin` Node `crypto.randomBytes(32)`).
2. **Autoriser l'installation de `gcloud`** (`winget install Google.CloudSDK`) et son authentification en lecture seule pour exécuter l'audit WIF/IAM sur `finopsht`.
3. **Planifier un redéploiement Vercel** (mission distincte) une fois le secret ajouté, puis valider `GET /api/payroll/receivables` en lecture seule.

**Verdict final :** **`FAIL`**
