# FINOPS ERP — GATE 17D.0-R3 : RBAC ROLE INVENTORY FINAL VERIFICATION REPORT

**Date :** 16 décembre 2026  
**Mode :** STRICT READ-ONLY — aucune modification de code, aucune modification de `firestore.rules`, aucun commit, push ou déploiement.

---

## 1. Verdict final

**VERDICT : `PASS`**

Les deux ensembles de rôles autorisés (`isTenantAnalyticsReader(bizId)` dans `firestore.rules` et `TENANT_ANALYTICS_READER_ROLES` / `isTenantAnalyticsReaderRole(role)` dans `src/services/PermissionService.ts`) sont **strictement identiques (10 / 10 rôles distincts, intersection = 10, différences = 0 / 0)**.

L'écart apparent dans le résumé textuel de Gate 17D.0-R2 (« 14 rôles » dans le texte vs 15 lignes dans le tableau) provenait uniquement d'un décompte rédactionnel n'incluant pas `OWNER_ADMIN` dans la phrase de synthèse, alors que `OWNER_ADMIN` est bien présent de manière cohérente dans **les deux** implémentations.

---

## 2. Inventaire exhaustif extrait directement du code (Section 1)

### 2.1 `firestore.rules` (`isTenantAnalyticsReader(bizId)`, lignes 308–325)
- Voie plateforme : `isSuperAdmin()` (lignes 14–27 : claims `is_super_admin == true`, `super_admin == true`, `role == 'SUPER_ADMIN'`, ou allowlist email vérifié).
- Voie propriétaire légal du document entreprise : `isDocBusinessOwner(b)` (lignes 129–133 : `checkBusinessDocOwnerUid(b)` sur `businesses/{b}`).
- Voie rôle tenant (`hasTokenOrProfileTenant(b)` requis, lignes 318–319) — liste identique sur `request.auth.token.role` et `hasProfileRoleIn(...)` :
  1. `owner`
  2. `admin`
  3. `manager`
  4. `owner_admin`
  5. `accountant`
  6. `auditor`
  7. `director`
  8. `hr_manager`
  9. `hr_payroll`

### 2.2 `src/services/PermissionService.ts` (`TENANT_ANALYTICS_READER_ROLES`, lignes 221–242)
Ensemble `ReadonlySet<string>` évalué par `isTenantAnalyticsReaderRole(role)` (`role.trim().toUpperCase()`, fail-closed sur `null`/`undefined`/chaîne vide/non-string) :
1. `SUPER_ADMIN`
2. `OWNER`
3. `ADMIN`
4. `MANAGER`
5. `OWNER_ADMIN`
6. `ACCOUNTANT`
7. `AUDITOR`
8. `DIRECTOR`
9. `HR_MANAGER`
10. `HR_PAYROLL`

---

## 3. Comparaison ensembliste exacte (Section 2 — calculée par script)

| Métrique | Valeur exacte | Contenu |
|---|---:|---|
| **Rôles distincts côté Firestore** | **10** | `ACCOUNTANT`, `ADMIN`, `AUDITOR`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `MANAGER`, `OWNER`, `OWNER_ADMIN`, `SUPER_ADMIN` |
| **Rôles distincts côté TypeScript** | **10** | `ACCOUNTANT`, `ADMIN`, `AUDITOR`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `MANAGER`, `OWNER`, `OWNER_ADMIN`, `SUPER_ADMIN` |
| **Intersection** | **10** | `ACCOUNTANT`, `ADMIN`, `AUDITOR`, `DIRECTOR`, `HR_MANAGER`, `HR_PAYROLL`, `MANAGER`, `OWNER`, `OWNER_ADMIN`, `SUPER_ADMIN` |
| **Uniquement côté Firestore** | **0** | *(vide)* |
| **Uniquement côté TypeScript** | **0** | *(vide)* |
| **Égalité stricte (`STRICTLY_IDENTICAL`)** | **`True`** | **0 divergence** |

Rôles explicitement exclus des deux côtés (5 rôles opérationnels + tous rôles inconnus) : `EMPLOYEE`, `JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`, ainsi que `null`, `undefined`, `""`, `"UNKNOWN_ROLE"`.

---

## 4. Vérification sémantique par rôle (Section 3)

| Rôle | Condition tenant (`firestore.rules`) | Rôle & justification | Risque / Garde-fou |
|---|---|---|---|
| `SUPER_ADMIN` | Aucune contrainte tenant (`isSuperAdmin()` plateforme) | Administration globale multi-tenant | Strictement distinct des rôles tenant |
| `OWNER` | `hasTokenOrProfileTenant(b)` ou `isDocBusinessOwner(b)` | Propriétaire de l'entreprise (accès complet tenant) | Bloqué hors de son tenant |
| `OWNER_ADMIN` | `hasTokenOrProfileTenant(b)` obligatoire (jamais `isSuperAdmin()`) | Alias historique d'administrateur-propriétaire tenant présent dans 15 règles existantes de `firestore.rules` (L168, L200, L227, L263, L299, L318, L370, L392, L601, L628, L1197, L1292, L1567, L2015, L2033) pour rétrocompatibilité des comptes hérités | Ne confère pas `isDocBusinessOwner(b)` ni `isSuperAdmin()` ; strictement borné au tenant. Pas de confusion avec `OWNER` sur les droits strictement `isBusinessOwner` (L148-152) |
| `ADMIN` | `hasTokenOrProfileTenant(b)` | Administrateur délégué du tenant | Strictement borné au tenant |
| `MANAGER` | `hasTokenOrProfileTenant(b)` | Gestionnaire d'agence / opérations | Verrouillé sur sa succursale côté Dashboard, PIC et `/api/cfo/analyze` |
| `ACCOUNTANT` | `hasTokenOrProfileTenant(b)` | Comptable (lecture financière/analytique + écriture factures) | N'hérite pas des écritures `isTenantAdminOrManager` (`business_snapshots`, `analytics_snapshots`) |
| `AUDITOR` | `hasTokenOrProfileTenant(b)` | Auditeur externe/interne | Strictement lecture seule sur toutes les collections financières et factures |
| `DIRECTOR` | `hasTokenOrProfileTenant(b)` | Direction métier tenant | Lecture analytique tenant uniquement |
| `HR_MANAGER` / `HR_PAYROLL` | `hasTokenOrProfileTenant(b)` | Direction RH / Paie tenant | Lecture analytique RH/paie tenant |
| `EMPLOYEE` & `*_TELLER` | Exclus (`false` des deux côtés) | Opérationnel / caisse / espace personnel | Zéro accès `business_snapshots` ou snapshots globaux ; `employee_*_snapshots` limité au self-only |
| Inconnu / vide / `null` | Exclus (`false` des deux côtés) | Fail-closed | Refus systématique |

---

**Arrêt obligatoire respecté :** aucune modification de code ou de règles, aucun commit, aucun push, aucun déploiement. Gate 17D.1 non démarrée — en attente d'une autorisation explicite.
