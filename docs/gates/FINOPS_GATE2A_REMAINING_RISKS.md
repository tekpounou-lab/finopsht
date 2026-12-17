# FINOPS ERP — GATE 2A : REMAINING RISKS & BUSINESS DECISIONS

**Date :** 2026-12-14  
**SHA de base :** `0cb4cb84b97e24ee565101918abfa4f18e93eb4a`

---

## 1. RISQUES RÉSIDUELS & DÉCISIONS MÉTIER

| ID | Risque / Décision | Statut Gate 2A | Action requise |
|---|---|---|---|
| **G1-03** | Dérive Production `firestore.rules` & `firestore.indexes.json` (`0cb4cb8` vs `52e5ff4`) | **PRÉPARÉ (NON DÉPLOYÉ)** | Validation Emulator au Gate 2B, puis autorisation dédiée pour déployer `firestore:indexes` puis `firestore:rules` sur `--project finopsht`. |
| **G1-02 (Apple OAuth)** | Sign-In with Apple natif (`OAuthProvider("apple.com")`) | **NON IMPLÉMENTÉ (PRÉREQUIS EXTERNES)** | Décision produit requise ; nécessite Apple Developer Program, Services ID, clé `.p8` et configuration Firebase Console. Les adresses `@icloud.com` fonctionnent en Email/Password avec vérification email obligatoire. |
| **G1-04 (COA 1910/2910)** | Partage historique du compte `1910` (Transit virement interne + Excédent de caisse) & présence `1910`/`2910` en Production | **BUG RELEVÉ CORRIGÉ / DÉCISION MÉTIER OUVERTE** | `TillStatementService` distingue désormais les transferts internes des écarts. Option V2 (si souhaitée par la comptabilité) : définir un compte dédié d'excédent distinct de `1910` avec migration COA contrôlée. |
| **G1-05 (Lockfiles)** | `package-lock.json` généré sous Linux x64 sans bindings optionnels Windows/macOS ; coexistence de `bun.lock` | **DOCUMENTÉ (SANS INSTALL EN GATE 2A)** | Tester `npm run lint` / `npm run build` au Gate 2B ; réaligner `package-lock.json` si besoin. |
| **G1-06 (Runtime)** | Aucun test, lint, build, Emulator ni WIF Production exécuté sur `0cb4cb8` + correctifs Gate 2A | **EN ATTENTE GATE 2B** | Exécuter l'intégralité de [`FINOPS_GATE2A_TEST_PLAN.md`](./FINOPS_GATE2A_TEST_PLAN.md) au Gate 2B. |
