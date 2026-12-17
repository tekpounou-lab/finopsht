# FINOPS ERP — GATE 4A : VERCEL PRODUCTION READ-ONLY AUDIT REPORT

**Date et heure :** 2026-12-14 16:35 (UTC-05:00)  
**Mode :** Audit STRICTEMENT READ-ONLY (aucun déploiement, aucun rollback, aucune modification Vercel/Git/Firebase)

## VERDICT OBLIGATOIRE

**`GATE 4A PARTIAL — DEPLOYMENT FOUND, HEALTH NOT FULLY VERIFIED`**

Le push du commit `681d5addff5accb4d7083e69b9164936845b0e84` a bien déclenché un déploiement automatique Vercel Production (`dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE`, statut `● Ready`, alias `https://finopsht.vercel.app`), le build a réussi sans erreur, `/` et `/api/health` retournent HTTP `200`, `/api/kyc/status` non authentifié retourne `401`, et le fichier `Paste_December_11...` n'est plus servi. Le verdict reste **`PARTIAL`** car la santé métier authentifiée (WIF/Firestore runtime sous session authentifiée, logs runtime détaillés et Browser E2E) n'est pas vérifiable dans un audit strictement lecture seule sans compte de test Production, et les règles/index Firestore `0cb4cb8` ne sont pas encore déployés.

---

## 1. EXECUTIVE SUMMARY

- **Projet Vercel :** `tekpounou-labs-projects/finopsht` (`prj_mQ0Wlw631P9V6ScJ5pBDs8E5hlWr`)
- **Déploiement Production actif :** `dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE` (`https://finopsht-8dfcsgjpg-tekpounou-labs-projects.vercel.app`), créé le `2026-12-14 16:31:22 GMT-0500`, statut **`● Ready`**.
- **Preuve directe du SHA dans les build logs :** `Cloning github.com/tekpounou-lab/finopsht (Branch: main, Commit: 681d5ad)`.
- **Alias Production :** `https://finopsht.vercel.app` pointe sur `dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE`.

---

## 2. PROJET VERCEL IDENTIFIÉ

- **Compte CLI (`vercel whoami`) :** `tekpounou-lab`
- **Projet (`vercel project inspect finopsht`) :**
  - ID : `prj_mQ0Wlw631P9V6ScJ5pBDs8E5hlWr`
  - Nom : `finopsht` | Owner : `tekpounou-lab's projects`
  - Node.js : `24.x` | Framework : `Vite` | Region : `iad1`
  - Build Command : `npm run build` (depuis `vercel.json`)

---

## 3. GIT INTEGRATION

- **Repository connecté :** `tekpounou-lab/finopsht` (GitHub)
- **Branche Production :** `main`
- **Intégration automatique :** **OUI (confirmée)** — le push de `681d5ad` à `16:30` a déclenché automatiquement `dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE` à `16:31:22`.

---

## 4. HISTORIQUE DES 10 DERNIERS DÉPLOIEMENTS (`vercel ls finopsht`)

| # | Âge | URL | Environnement | Statut | Durée | Utilisateur |
|---:|---|---|---|---|---|---|
| 1 | `1m` | `finopsht-8dfcsgjpg-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `1m` | `tekpounou-lab` |
| 2 | `33m` | `finopsht-kk15tore2-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `1m` | `tekpounou-lab` |
| 3 | `48m` | `finopsht-7blqd6at4-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `2m` | `tekpounou-lab` |
| 4 | `2d` | `finopsht-i6oywhmbl-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `1m` | `tekpounou-lab` |
| 5 | `2d` | `finopsht-ivmk6tl7w-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `1m` | `tekpounou-lab` |
| 6 | `2d` | `finopsht-34c6pn41d-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `1m` | `tekpounou-lab` |
| 7 | `3d` | `finopsht-3887ce20e-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `3m` | `tekpounou-lab` |
| 8 | `3d` | `finopsht-50iy3zvkb-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `2m` | `tekpounou-lab` |
| 9 | `3d` | `finopsht-hdtcklf13-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `2m` | `tekpounou-lab` |
| 10 | `6d` | `finopsht-o8nsjzqc8-tekpounou-labs-projects.vercel.app` | Production | `● Ready` | `1m` | `tekpounou-lab` |

*(Les 3 déploiements du 14 déc. correspondent à `0cb4cb8` [48m], `dbc4721` [33m] et `681d5ad` [1m].)*

---

## 5. DÉPLOIEMENT LIÉ AU COMMIT `681d5add`

- **ID :** `dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE`
- **Target :** `production` | **Status :** `● Ready`
- **Créé le :** `Mon Dec 14 2026 16:31:22 GMT-0500`
- **Durée :** build `1m 30s`, post-build `44s`
- **Fonction serverless générée :** `λ api/index (15.83MB) [iad1]`
- **Aliases :** `https://finopsht.vercel.app`, `https://finopsht-tekpounou-labs-projects.vercel.app`, `https://finopsht-git-main-tekpounou-labs-projects.vercel.app`

---

## 6. BUILD LOGS ET ANOMALIES (`vercel inspect ... --logs`)

- **Clone :** `Cloning github.com/tekpounou-lab/finopsht (Branch: main, Commit: 681d5ad)` (`1.266s`)
- **Install :** `npm` (`up to date in 5s`, build cache restauré `130.18 MB`)
- **Vite build :** `✓ built in 27.81s` (`dist/assets/index-BSz_xxVE.js` `1,507.55 kB`)
- **Server bundles :** `dist/server.cjs` (`1.4mb`, `122ms`), `api/_server.cjs` (`1.4mb`, `131ms`)
- **TypeScript :** `Using TypeScript 5.8.3 (local user-provided)` — **0 erreur**
- **Warnings non bloquants :** `npm warn Unknown env config "cache-dir"`, `npm warn install-scripts` (7 paquets standards), chunks > 1200 kB.

---

## 7. VÉRIFICATIONS HTTP PRODUCTION (`https://finopsht.vercel.app`)

| Requête GET | Statut | Temps | Preuve observable |
|---|---|---|---|
| `GET /` | **200** | `795 ms` | `3348` octets, `id="root"` présent, `x-vercel-id: iad1::drdmr-1797284060877-0a0d8e903bcd` |
| `GET /api/health` | **200** | `1368 ms` | `{"status":"ok","timestamp":"2026-12-14T21:34:22.360Z","offlineReady":true,"service":"FinOps Enterprise ERP Engine"}` |
| `GET /api/kyc/status` (sans auth) | **401** | — | Refus fail-closed confirmé |
| `GET /assets/aistudio/Paste_December_11__2026_-_10_18AM_7c775411` | **200 (SPA fallback)** | — | `IS_HTML_FALLBACK=True`, `HAS_PASTE_TEXT=False` (le fichier interne supprimé n'est plus servi) |

---

## 8. RUNTIME LOGS ET ERREURS

- **Build logs :** `0` erreur confirmée (uniquement warnings npm/Rollup non bloquants).
- **Runtime / Function logs (sous trafic authentifié WIF / Firestore) :** **`NOT VERIFIED`** (aucun appel métier authentifié exécuté dans ce gate READ-ONLY ; `vercel logs` en streaming temps réel non lancé).

---

## 9. COHÉRENCE GITHUB / VERCEL / PRODUCTION

- **GitHub `origin/main` :** `681d5addff5accb4d7083e69b9164936845b0e84`
- **Vercel Production (`dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE`) :** `Commit: 681d5ad` (`Branch: main`)
- **Domaine `https://finopsht.vercel.app` :** alias confirmé sur `dpl_DYCf2ckNPGfu617MGbvdb9H3LUgE`, corroboré par l'absence du fichier `Paste_December_11...` sur l'URL publique.

---

## 10. RISQUES ET ÉLÉMENTS NON VÉRIFIÉS

1. **Firebase Production Rules & Indexes (`G1-03`) :** `firestore.indexes.json` (2 index `payroll_cycles`) et `firestore.rules` (`cash_movements`, `cash_closures`, `till_assignment_locks` en `0cb4cb8`) ne sont **pas encore déployés** sur `--project finopsht`.
2. **Parcours authentifié Production & WIF live :** `NOT VERIFIED` dans ce gate READ-ONLY.
3. **Browser E2E (desktop/mobile) :** `NOT VERIFIED`.

---

## 11. RECOMMANDATIONS POUR GATE 4B

1. Sur autorisation explicite, déployer **dans l'ordre** vers `--project finopsht` :
   - `npx firebase-tools deploy --only firestore:indexes --project finopsht` (attendre l'état `READY`),
   - `npx firebase-tools deploy --only firestore:rules --project finopsht`.
2. Exécuter ensuite une vérification manuelle authentifiée sur `https://finopsht.vercel.app` (connexion, WIF/Firestore, relevé caisse, vérification email).
