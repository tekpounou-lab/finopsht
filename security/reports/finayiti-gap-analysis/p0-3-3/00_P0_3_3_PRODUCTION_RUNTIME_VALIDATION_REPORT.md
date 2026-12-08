# P0-3.3 — Déploiement Vercel Contrôlé et Validation Runtime — FINOPS ERP

**Date :** 2026-12-08  
**Branche :** `main` | **HEAD actuel :** `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4` (`31c91b8 fix(rbac): allow supervisor role in invitations`)  
**Verdict :** **`BLOCKED`** *(Arrêt obligatoire à la Gate Pré-Déploiement §3 — aucun déploiement Vercel exécuté).*

---

## 1. Résultat de la Gate Pré-Déploiement (§3)

| Critère pré-déploiement | Résultat | Preuve |
|---|---|---|
| 1. Dépôt, branche, HEAD | `main` / `31c91b8eafcb8fe206f9503f72eb64f5d651b5f4` | `git branch --show-current`, `git rev-parse HEAD` |
| 2. Variables Vercel Production (`FORENSIC_HMAC_SECRET_V2` + 6 variables WIF/Admin) | **PASS** (7/7 présentes, valeurs masquées) | `vercel env ls production` |
| 3. **Commit `HEAD` contient P0-2.12 et les correctifs P0-1..P0-2 (§3.8)** | **FAIL (BLOQUANT)** | `git cat-file -e 31c91b8eafcb8fe206f9503f72eb64f5d651b5f4:src/domains/payroll/services/PayrollSealingAdminService.ts` → absent du commit `HEAD` ; l'ensemble P0-1.2..P0-2.12 se trouve uniquement dans les **48** entrées locales non commitées (`git status --short`). |
| 4. Périmètre propre sans déploiement depuis un working tree non commité (§3.9) | **FAIL (BLOQUANT)** | La mission autorise uniquement le déploiement du **commit déjà présent sur `main`** et interdit tout `git commit`/`git push` ainsi que `vercel --prod` depuis un état local non commité. |

---

## 2. Conséquence & Déploiement

- **Déploiement Vercel :** **NON EXÉCUTÉ** (aucun identifiant de déploiement créé).
- **Validation runtime (`GET /api/health`, `GET /api/payroll/receivables`, logs WIF, HMAC V2 runtime) :** **`NOT_VERIFIED`** (en attente d'un commit de release sur `main` puis autorisation de déploiement).
- **Intégrité :** aucune modification de code, aucun changement IAM, aucun changement `firestore.rules`, aucune écriture métier Production, aucun `git commit` ni `git push`.

---

## 3. Action exacte requise pour débloquer P0-3.3

1. **Revue & Commit de release sur `main`** (avec autorisation explicite de commit/push) regroupant les correctifs validés P0-1..P0-2.12 (y compris l'attribution propre des modifications préexistantes `package.json`/`package-lock.json`).
2. **Relancer P0-3.3** sur le nouveau `HEAD` commité et poussé sur `main` afin de déployer ce commit exact sur Vercel Production (`vercel --prod` / CI) et d'exécuter les validations runtime en lecture seule (`GET /api/health`, `GET /api/payroll/receivables`, logs `vercel_wif`, vérification chargement `FORENSIC_HMAC_SECRET_V2`).
