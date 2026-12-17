# FINOPS ERP — RAPPORT DE SÉCURITÉ FIRESTORE & STORAGE RULES (FINOPS V1)

**Date :** 2026-12-09  
**Environnement :** Firebase Auth (`127.0.0.1:9099`), Firestore (`127.0.0.1:8088`), Storage (`127.0.0.1:9199`) Emulators (`demo-finopsht-emulator`) exécutés avec le JDK 21 local (`C:\Users\yjanvier\AppData\Local\Programs\jdk-21\bin\java.exe`, sans modification du `PATH` système).  
**Statut :** **`PASS`**

---

## 1. Preuves d'exécution réelle sur Emulators (`task-4402`, exit code `0`)

| Règle / Collection testée | Scénario exécuté | Résultat observé | Statut |
|---|---|---|---|
| `accounting_periods` (`firestore.rules:1436-1440`) | `OWNER` `biz-a` lit `biz-a_2026-03` (`getDoc`) | Autorisé (`exists: true`) | `PASS` |
| `accounting_periods` (isolation tenant) | `OWNER` `biz-b` tente de lire `biz-a_2026-03` | Rejeté (`PERMISSION_DENIED`) | `PASS` |
| `accounting_periods` (écriture client interdite) | `OWNER` `biz-a` tente `setDoc` direct | Rejeté (`PERMISSION_DENIED` `@ L1439`) | `PASS` |
| `kyc_submissions` (`firestore.rules:1442-1445`) | `OWNER` `biz-a` lit `kyc_biz-a` (`getDoc`) | Autorisé (`exists: true`) | `PASS` |
| `kyc_submissions` (isolation tenant & RBAC) | `OWNER` `biz-b` et `MANAGER` `biz-a` tentent `getDoc(kyc_biz-a)` | Rejetés (`PERMISSION_DENIED`) | `PASS` |
| `kyc_submissions` (écriture client interdite) | `OWNER` `biz-a` tente `setDoc` direct (`status: "APPROVED"`) | Rejeté (`PERMISSION_DENIED` `@ L1444`) | `PASS` |
| `storage.rules` (`kyc/{businessId}/{allPaths=**}`) | Client SDK `getBytes` et `uploadBytes` directs sur `kyc/biz-a/...` | Rejetés (`storage/unauthorized`) | `PASS` |
