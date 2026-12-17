# FINOPS V1 — DIAGNOSTIC DE SÉCURITÉ DU STOCKAGE KYC

**Date :** 2026-12-08  
**Fichiers inspectés :** `src/services/kyc/KycService.ts`, `server.ts`, `firebase.json`, `firestore.rules`, `src/lib/firebase.ts`  
**Statut global :** **`PARTIAL`** (contrôles métadonnées/RBAC/isolation `businessId` implémentés et testés ; **stockage binaire Firebase Storage non utilisé à ce jour**).

---

## 1. Réponses factuelles aux 7 points d'audit

1. **Mécanisme stockant les documents KYC :**
   - Firestore collection `kyc_submissions` (document `kyc_${businessId}`), via `KycService.submitKycDocuments` (`Admin SDK` uniquement).
2. **Les fichiers binaires sont-ils réellement téléversés ou uniquement leurs métadonnées ?**
   - **Uniquement les métadonnées et le chemin logique** (`id`, `docType`, `fileName`, `mimeType`, `sizeBytes`, `storagePath`, `sha256Checksum`, `uploadedAt`, `uploadedBy`). Aucun flux binaire (`multipart/form-data`, `uploadBytes` ou `bucket.file(...)`) n'est téléversé.
3. **Firebase Storage est-il utilisé ?**
   - **Non** pour le KYC. `src/lib/firebase.ts:27, 207` exporte `storage = getStorage(app)`, mais aucune référence à `uploadBytes`, `getDownloadURL`, `storage.bucket` ou `admin.storage` n'existe dans `src/` ni `server.ts`.
4. **Un contrôle d'accès serveur protège-t-il les téléchargements ?**
   - `GET /api/kyc/:businessId/documents/:docId` protège l'accès aux métadonnées du document (RBAC `OWNER` du tenant ou `SUPER_ADMIN` + écriture `KYC_DOCUMENT_ACCESSED` dans `forensic_logs`), mais retourne l'objet JSON de métadonnées et non un binaire ou une URL signée.
5. **Les règles `storage.rules` sont-elles nécessaires ?**
   - Pas tant que Firebase Storage ne reçoit pas de binaires ; **obligatoires dès l'activation d'un téléversement binaire réel** via Firebase Storage. Conformément à la consigne, `storage.rules` n'a **pas** été créé avant confirmation de l'usage de Firebase Storage.
6. **Les fichiers peuvent-ils être accessibles directement sans autorisation ?**
   - Dans Firestore : **Non**, `firestore.rules` interdit `list, create, update, delete` (`if false`) sur `kyc_submissions` et limite `get` à `isSuperAdmin()` ou `isBusinessOwner(getBusinessId(resource.data))`.
   - Dans Firebase Storage : non applicable tant que les binaires ne sont pas stockés dans un bucket.
7. **Les documents sont-ils isolés par `businessId` ?**
   - **Oui**, `assertSafeStoragePath` impose strictement le préfixe `kyc/${businessId}/`, rejette `..` et `\`, et toutes les requêtes passent par `resolveServerRouteTenant`.

---

## 2. Règles Storage cibles recommandées (lorsque l'upload binaire sera activé)

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /kyc/{businessId}/{allPaths=**} {
      allow read, write: if false; // Flux binaire géré exclusivement via Server Admin SDK (/api/kyc/*)
    }
  }
}
```
