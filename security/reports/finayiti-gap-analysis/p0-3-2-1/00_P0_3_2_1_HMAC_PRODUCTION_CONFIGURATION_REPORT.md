# P0-3.2.1 — Configuration HMAC V2 Production — FINOPS ERP

**Date :** 2026-12-08  
**Branche :** `main` | **HEAD :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4`  
**Verdict :** **PASS** *(Variable configurée dans Vercel Production uniquement ; redéploiement Vercel ultérieur requis pour activation dans le runtime).*

---

## 1. Opération exécutée (sur autorisation explicite)

- **Génération :** 32 octets cryptographiquement aléatoires (64 caractères hexadécimaux) générés via Node.js `crypto.randomBytes(32).toString('hex')` et transmis directement sur `stdin` à Vercel CLI `68.6.0` sans affichage ni passage en argument :
  ```powershell
  node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | vercel env add FORENSIC_HMAC_SECRET_V2 --environment production --sensitive --yes
  ```
- **Sortie observée (sans valeur secrète) :**
  - `Added FORENSIC_HMAC_SECRET_V2`
  - `Project: tekpounou-labs-projects/finopsht`
  - `Environments: Production`
  - `Type: Secret`

## 2. Vérifications post-configuration

1. **Présence & type dans Vercel Production (`vercel env ls production`) :**
   - `FORENSIC_HMAC_SECRET_V2` | `value: Hidden` | `type: Secret` | `environments: Production` (`PASS`).
2. **Périmètre environnement :** ajouté exclusivement à `Production` (non ajouté à `Preview` ni `Development`) ; aucune autre variable modifiée ou supprimée.
3. **Confidentialité :** aucune valeur, aucun hash et aucun extrait n'a été affiché, journalisé ou écrit dans un fichier.
4. **Intégrité du dépôt & `.env*` :**
   - `.env.local` et `.env.example` inchangés (`ABSENT_FROM_LOCAL_ENV`).
   - `git diff --check` propre ; aucun fichier applicatif modifié ; aucun commit, push ou déploiement exécuté.

## 3. Dépendance restante pour le runtime Production

- Le secret est désormais configuré dans Vercel Production (`PASS`), mais **un redéploiement Vercel ultérieur** (hors périmètre P0-3.2.1) sera nécessaire pour qu'il soit chargé dans les fonctions Serverless actives, et l'audit GCP IAM/WIF (`gcloud`) reste à réaliser séparément.
