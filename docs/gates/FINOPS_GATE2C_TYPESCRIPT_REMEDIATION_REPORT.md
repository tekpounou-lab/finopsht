# FINOPS ERP — GATE 2C : TYPESCRIPT REMEDIATION REPORT

**Date :** 2026-12-14  
**Fichier modifié :** `src/tests/unit/security/VercelWifFirebaseAdmin.test.ts` (`L202-L205`)

## 1. Cause racine
La définition officielle de `CallMetadataOptions` dans `node_modules/@grpc/grpc-js/build/src/call-credentials.d.ts` (`L2-L4`) est strictement :
```ts
export interface CallMetadataOptions {
    service_url: string;
}
```
L'appel dans le test `5b` passait une propriété inexistante `method_name: "GetDocument"`, déclenchant `TS2353`.

## 2. Correction appliquée
Suppression de la propriété invalide `method_name` uniquement dans l'objet passé à `grpcCredentials.generateMetadata({ service_url: "https://firestore.googleapis.com" })`.
- Aucun `any`, aucun `@ts-ignore`, aucune assertion forcée.
- Aucun changement au code métier WIF.
- Intention initiale du test `5b` intégralement préservée (`authorization: ["Bearer mock-wif-access-token"]`).

## 3. Validation
- `npx vitest run src/tests/unit/security/VercelWifFirebaseAdmin.test.ts` → **PASS (`15/15` tests, exit `0`)**.
- `npm run lint` (`tsc --noEmit`) → **PASS (exit `0`, `0` erreur TypeScript sur tout le projet)**.
