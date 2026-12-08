# P0-3.2.2 — Audit READ-ONLY GCP IAM / Workload Identity Federation — FINOPS ERP

**Date :** 2026-12-08  
**Mode :** Audit strictement READ-ONLY (`gcloud` 594.0.1 en lecture seule ; aucun changement IAM, aucun déploiement, aucun commit/push)  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict global :** **`PASS_WITH_LIMITATIONS`** *(Audit GCP IAM & WIF **PASS** sur preuves réelles ; validation runtime Production post-redéploiement `NOT_VERIFIED`).*

---

## 1. Identité GCP active et projet

- **Outil :** Google Cloud SDK `594.0.1` (`gcloud.cmd`)
- **Compte actif :** `tekpounou@gmail.com` (aucun token ni credential affiché)
- **Projet :** `finopsht` (`projectNumber: 231531725507`, `lifecycleState: ACTIVE`)
- **Statut :** **PASS**

---

## 2. Résultats Pool et Provider WIF

- **Workload Identity Pool :** `projects/231531725507/locations/global/workloadIdentityPools/vercel-finops`
  - `state`: `ACTIVE`
- **OIDC Provider :** `projects/231531725507/locations/global/workloadIdentityPools/vercel-finops/providers/vercel-finops`
  - `state`: `ACTIVE`
  - `issuerUri`: `https://oidc.vercel.com/tekpounou-labs-projects` (**conforme** à l'issuer attendu)
  - `allowedAudiences`: `['https://vercel.com/tekpounou-labs-projects']` (**conforme** à l'audience attendue)
- **Statut :** **PASS**

---

## 3. Résultats mappings et conditions OIDC

- **`attributeMapping` :** `google.subject: assertion.sub`
- **`attributeCondition` :** `assertion.sub == 'owner:tekpounou-labs-projects:project:finopsht:environment:production'`
- **Analyse Zero Trust :** restreint strictement la fédération à l'équipe `tekpounou-labs-projects`, au projet `finopsht` et à l'environnement `production` (exclut tout déploiement Preview ou autre projet).
- **Statut :** **PASS**

---

## 4. Résultats IAM du Service Account (`finops-backend-sa@finopsht.iam.gserviceaccount.com`)

- **Service Account :** `projects/finopsht/serviceAccounts/finops-backend-sa@finopsht.iam.gserviceaccount.com` (`uniqueId: 107343458214930801298`) — actif.
- **IAM Policy sur le Service Account (`get-iam-policy`) :**
  - Rôle `roles/iam.workloadIdentityUser` attribué **exclusivement** au principal exact :
    `principal://iam.googleapis.com/projects/231531725507/locations/global/workloadIdentityPools/vercel-finops/subject/owner:tekpounou-labs-projects:project:finopsht:environment:production`
- **Statut :** **PASS**

---

## 5. Permissions nécessaires versus permissions disponibles (Moindre privilège)

| Besoin code backend | Code source | Rôle accordé sur `finopsht` | Permissions incluses | Évaluation |
|---|---|---|---|---|
| Lectures / écritures / transactions Firestore (`getAdminFirestore`) | `src/lib/firebaseAdmin.ts`, `LedgerAdminService`, `CashContainerAdminService`, `PayrollSealingAdminService`, `PayrollReversalAdminService` | `roles/datastore.user` | Accès Cloud Datastore / Firestore | **PASS** (adapté) |
| Vérification révocation ID token + mise à jour Custom Claims | `serverAuthMiddleware.ts:115` (`verifyIdToken(token, true)`), `InvitationService.ts:672,763`, `ServerProvisioningService.ts:342` (`setCustomUserClaims`) | `projects/finopsht/roles/finopsBackendAuthManager` (`stage: GA`) | `firebaseauth.users.get`, `firebaseauth.users.update` | **PASS** (moindre privilège strict ; aucune permission excessive comme `firebaseauth.admin`, `users.create` ou `users.delete`) |
| Échange OIDC & impersonation SA depuis Vercel | `src/lib/firebaseAdmin.ts` (`IdentityPoolClient` / `generateAccessToken`) | `roles/iam.workloadIdentityUser` (sur le SA) | `iam.serviceAccounts.getAccessToken` (via principal exact `environment:production`) | **PASS** (aucun `Owner` / `Editor`) |

- **Aucune permission manquante ni excessive détectée.**

---

## 6. Anomalies et risques

- **Aucune anomalie IAM ou WIF détectée** dans la configuration Google Cloud auditée.
- **Limitation opérationnelle :** l'audit IAM/WIF confirme que la configuration statique GCP est correcte, mais **ne prouve pas à lui seul l'exécution runtime end-to-end sur Vercel Production** (qui nécessite un redéploiement pour charger `FORENSIC_HMAC_SECRET_V2` et un contrôle lecture seule après déploiement).

---

## 7. Commandes exécutées et résultats expurgés

1. `gcloud --version`, `gcloud auth list`, `gcloud config get-value project` → SDK `594.0.1`, compte `tekpounou@gmail.com`, projet `finopsht`.
2. `gcloud projects describe finopsht --format="yaml(projectId,projectNumber,lifecycleState)"` → `ACTIVE`, `231531725507`.
3. `gcloud iam workload-identity-pools describe vercel-finops --location=global --project=finopsht` → `ACTIVE`.
4. `gcloud iam workload-identity-pools providers list --workload-identity-pool=vercel-finops --location=global --project=finopsht --format=yaml` → provider `vercel-finops` `ACTIVE`, issuer/audience/condition exacts.
5. `gcloud iam service-accounts describe finops-backend-sa@finopsht.iam.gserviceaccount.com --project=finopsht` → actif (`uniqueId: 107343458214930801298`).
6. `gcloud iam service-accounts get-iam-policy finops-backend-sa@finopsht.iam.gserviceaccount.com --project=finopsht --format=yaml` → `roles/iam.workloadIdentityUser` sur principal `subject/owner:tekpounou-labs-projects:project:finopsht:environment:production`.
7. `gcloud projects get-iam-policy finopsht --flatten="bindings[].members" --filter="bindings.members:finops-backend-sa@finopsht.iam.gserviceaccount.com" --format=yaml` → `roles/datastore.user` + `projects/finopsht/roles/finopsBackendAuthManager`.
8. `gcloud iam roles describe finopsBackendAuthManager --project=finopsht --format=yaml` → `firebaseauth.users.get`, `firebaseauth.users.update`.

---

## 8. Éléments non vérifiables & Corrections recommandées

- **Éléments `NOT_VERIFIED` :** échange réel de jeton OIDC depuis le runtime Node.js 24 de Vercel Production et lecture Firestore effective après chargement de `FORENSIC_HMAC_SECRET_V2`.
- **Corrections IAM nécessaires :** **Aucune** (configuration GCP conforme au moindre privilège ; aucune modification IAM à appliquer).

---

## 9. Verdict final

- **Verdict :** **`PASS_WITH_LIMITATIONS`**
- L'audit GCP IAM & Workload Identity Federation est **PASS** sur preuves réelles ; seule la validation runtime post-redéploiement Vercel reste à exécuter lors de la phase de déploiement contrôlé.
