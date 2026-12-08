# P0-3.1 — Production Secrets & WIF Readiness — FINOPS ERP

**Date :** 2026-12-08  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **`FAIL`** *(Secret `FORENSIC_HMAC_SECRET_V2` absent de Vercel Production ; audit GCP IAM/WIF `NOT_VERIFIED` car `gcloud` absent localement).*  
**Modification de configuration effectuée :** **Aucune** (attente d'autorisation explicite de l'utilisateur).

---

## 1. État Git initial et final
- **Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`
- **État inchangé :** aucun fichier applicatif, règle Firestore, `.env*` ou configuration n'a été modifié pendant P0-3.1 (`26` fichiers `M` et `22` entrées `??` issus de P0-1..P0-2.12 + le présent rapport).

## 2. État de la variable HMAC V2 & Environnement Vercel concerné
- **Commande exécutée (lecture seule) :** `vercel env ls production` (projet `tekpounou-labs-projects/finopsht`).
- **Résultat :** **`FORENSIC_HMAC_SECRET_V2` : `MISSING`** (et `FORENSIC_HMAC_SECRET` : `MISSING`) dans Vercel **Production**.
- **Longueur minimale (`>= 32` caractères) :** non applicable tant que la variable est absente en Production (`FAIL`).

## 3. Résultat de l'audit IAM & Configuration WIF
- **Variables Vercel Production (`vercel env ls production` — présentes, valeurs masquées) :**
  - `GCP_PROJECT_NUMBER` : `CONFIGURED` (Production, 11j)
  - `GCP_SERVICE_ACCOUNT_EMAIL` : `CONFIGURED` (Production, 11j)
  - `GCP_WORKLOAD_IDENTITY_POOL_ID` : `CONFIGURED` (Production, 11j)
  - `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` : `CONFIGURED` (Production, 11j)
  - `FIREBASE_ADMIN_PROJECT_ID` : `CONFIGURED` (Production, 12j)
  - `FIREBASE_ADMIN_CLIENT_EMAIL` : `CONFIGURED` (Production, 12j)
- **Audit Google Cloud IAM (`gcloud`) :** `GCLOUD_NOT_INSTALLED` dans cet environnement Windows. L'existence effective du pool `vercel-finops`, du provider OIDC (`https://oidc.vercel.com/tekpounou-labs-projects`), de l'audience (`https://vercel.com/tekpounou-labs-projects`), du mapping `google.subject`, de la fédération sur `finops-backend-sa@finopsht.iam.gserviceaccount.com` et des rôles IAM minimaux sur `finopsht` sont **`NOT_VERIFIED`**.

## 4. Résultat de l'échange OIDC, Initialisation Firebase Admin & Lecture Firestore Production
- **Échange OIDC Production :** **`NOT_VERIFIED`** (aucun déploiement ni appel runtime Production autorisé).
- **Initialisation Firebase Admin (analyse code `src/lib/firebaseAdmin.ts`) :**
  - Cible `projectId: "finopsht"` et `firestoreDatabaseId: "ai-studio-finopserp-ef001fee-dd79-4547-8e51-9e59e365e98a"` (`firebase-applet-config.json`).
  - Utilise `@vercel/oidc` (`getVercelOidcToken`) + `GrpcCompatibleWifAuthClient` (`IdentityPoolClient`) sans clé JSON ni ADC local en mode Vercel WIF.
- **Lecture Firestore Production non destructive :** **`NOT_VERIFIED`** (nécessite redéploiement Vercel après ajout de `FORENSIC_HMAC_SECRET_V2` et vérification IAM/WIF).

## 5. Résultats des tests locaux ciblés

| Suite | Résultat | Preuve / Remarque |
|---|---|---|
| `VercelWifFirebaseAdmin.test.ts` | **PASS — 15/15** | Acquisition OIDC lazy, binding `@google-cloud/firestore` vers base nommée + `GrpcCompatibleWifAuthClient` |
| `EmulatorIsolationFirebaseAdmin.test.ts` | **PASS — 8/8** | Isolation stricte `FINOPS_EMULATOR_ONLY=true` vers `127.0.0.1` |
| `P01AccountingSecurityFoundations.test.ts` | **PASS — 18/18** | Fail-closed `FORENSIC_HMAC_SECRET_V2` (absent → `FORENSIC_SECRET_MISSING`, `< 32` → `FORENSIC_SECRET_TOO_SHORT`, `>= 32` → HMAC V2 OK) |
| `FirebaseAdminSdkP0Integrity.test.ts` | **PARTIAL — 2/5 pass, 3/5 fail** | Échec attendu sur `.env.local` local incomplet (`FIREBASE_ADMIN_INCOMPLETE_ENV` : `FIREBASE_ADMIN_PRIVATE_KEY` présent sans `FIREBASE_ADMIN_CLIENT_EMAIL` ni WIF complet), confirmant l'absence de fallback ADC silencieux |

## 6. Éléments non vérifiables & Blocages restants
1. **`FORENSIC_HMAC_SECRET_V2` absent de Vercel Production (`FAIL` — BLOQUANT).**
2. **Configuration GCP WIF (`vercel-finops`) et permissions IAM sur `finops-backend-sa@finopsht.iam.gserviceaccount.com` (`NOT_VERIFIED` — `gcloud` non installé).**
3. **Validation runtime Vercel Node.js 24 (`NOT_VERIFIED` — dépend d'un redéploiement Vercel après ajout du secret).**

## 7. Actions manuelles / Commandes préparées (à exécuter uniquement après autorisation explicite)

### 7.1 Ajouter `FORENSIC_HMAC_SECRET_V2` en Production Vercel (sans affichage ni historique)
Générer 32 octets aléatoires (64 caractères hexadécimaux) via Node `crypto` et les envoyer directement sur `stdin` de `vercel env add` pour **Production uniquement** :
```powershell
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | vercel env add FORENSIC_HMAC_SECRET_V2 production
```
Puis vérifier la présence uniquement (sans valeur) :
```powershell
vercel env ls production
```

### 7.2 Auditer le Workload Identity Pool & IAM sur Google Cloud (avec `gcloud` authentifié en lecture seule)
```bash
gcloud iam workload-identity-pools describe vercel-finops --location=global --project=finopsht
gcloud iam workload-identity-pools providers list --workload-identity-pool=vercel-finops --location=global --project=finopsht
gcloud iam service-accounts get-iam-policy finops-backend-sa@finopsht.iam.gserviceaccount.com --project=finopsht
gcloud projects get-iam-policy finopsht --flatten="bindings[].members" --filter="bindings.members:finops-backend-sa@finopsht.iam.gserviceaccount.com" --format="table(bindings.role)"
```
Rôles minimaux attendus sur `finopsht` pour `finops-backend-sa@finopsht.iam.gserviceaccount.com` :
- `roles/datastore.user` (lecture/écriture Firestore côté Admin SDK)
- `roles/firebaseauth.admin` (vérification ID tokens / gestion Auth serveur)
- Sur le service account lui-même : `roles/iam.workloadIdentityUser` lié au principal `principalSet://iam.googleapis.com/projects/<GCP_PROJECT_NUMBER>/locations/global/workloadIdentityPools/vercel-finops/*` (restreint à `tekpounou-labs-projects` / environnement Production).

## 8. Verdict final
- **Verdict :** **`FAIL`** (tant que `FORENSIC_HMAC_SECRET_V2` n'est pas configuré dans Vercel Production et que l'audit GCP IAM + validation runtime post-redéploiement ne sont pas effectués).
