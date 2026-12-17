# FINOPS V1 — VALIDATION RUNTIME AUTHENTIFIÉE KYC (LOT 4)

**Date :** 2026-12-08  
**Statut global :** **`BLOCKED`** (Emulator Firestore/Storage indisponibles) / **`NOT_VERIFIED`**

---

## 1. État des contrôles LOT 4

| Contrôle | Statut | Détail / Preuve |
|---|---|---|
| Parcours HTTP authentifié `OWNER` (soumission), `SUPER_ADMIN` (revue `APPROVE`/`REJECT`), refus auto-approbation `OWNER`, refus `MANAGER`/`ACCOUNTANT`/`AUDITOR`/Tellers sur Emulator | **`BLOCKED`** / **`NOT_VERIFIED`** | `java` absent sur l'hôte -> Firestore Emulator non démarrable. |
| Téléversement & téléchargement binaire réel dans Firebase Storage Emulator | **`NOT_IMPLEMENTED`** / **`BLOCKED`** | Aucun fichier `storage.rules` ni émulateur `storage` dans `firebase.json` ; `KycService` valide uniquement les métadonnées et chemins `kyc/${businessId}/...` dans Firestore `kyc_submissions`. |
| Preuves antérieures déjà vérifiées (hors Emulator) | `TESTED` (unitaires) | `KycWorkflow.test.ts` (**5/5 PASS**), `POST /api/kyc/submit` sur `dist/server.cjs` = `401` sans token / `503` *fail-closed* sans Admin SDK. |

---

## 2. Recommandation technique avant mise en service KYC

1. Ajouter `storage.rules` restreignant `match /kyc/{businessId}/{allPaths=**}` à `false` en accès client direct (lecture/écriture via URL signée serveur ou `isSuperAdmin()` / `isBusinessOwner(businessId)`).
2. Exécuter les tests HTTP authentifiés sur Auth + Firestore + Storage Emulators (avec Java 17+).
