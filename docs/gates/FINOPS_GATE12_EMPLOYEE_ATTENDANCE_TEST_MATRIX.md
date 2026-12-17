# FINOPS — GATE 12 : MATRICE DE TESTS ET PREUVES DE VALIDATION
## Module : `Employee Space → Ma Présence`

**Date :** 15 décembre 2026  
**Verdict global :** **PARTIAL** (199/199 tests exécutables **PASS**, 0 **FAIL**, 2 tests Firestore Emulator **SKIPPED** faute de Java)

---

## 1. Synthèse par domaine obligatoire

| Domaine Gate 12 | Suites de tests | Cas exécutés | Statut |
|---|---|---:|---|
| 1. Sécurité & RBAC (`EMPLOYEE`, `ACCOUNTANT`, `AUDITOR`, `MANAGER`, `OWNER`, inter-tenant) | `Gate12AttendanceSecurityAndAntiSpoofing.test.ts`, `AttendanceP0RbacRemediation.test.ts`, `AttendanceP02SecurityRemediation.test.ts` | 53 | **PASS** |
| 2. Anti-Spoofing & Horloge Serveur (online + offline contrôlé + lock paie) | `Gate12AttendanceSecurityAndAntiSpoofing.test.ts`, `AttendanceP02SecurityRemediation.test.ts` | 12 | **PASS** |
| 3. Badges QR Cryptographiques (HMAC-SHA256 v2, révocation, expiration, cycle `PENDING->ACTIVE->REVOKED`) | `Gate12AttendanceSecurityAndAntiSpoofing.test.ts`, `BadgeAttendanceProductionFix.test.ts`, `BadgeLifecycleAndScanner.test.ts` | 21 | **PASS** |
| 4. Justificatifs API Serveur (IDOR, validation, idempotence, doublon `PENDING`, Maker-Checker, audit) | `Gate12AttendanceSecurityAndAntiSpoofing.test.ts` | 4 | **PASS** |
| 5. Calculateur SSOT (`attendanceCalculator.ts` : normal, retard, pause, overnight, `IN_PROGRESS`, `INCOMPLETE`, `ABSENT`, `EXCUSED`, `FLAGGED`, `plannedHours=0`) | `Gate12AttendanceCalculatorAndPayroll.test.ts` | 12 | **PASS** |
| 6. Cohérence Paie & Analytics MTD (zéro crédit 8 h factice, verrouillage cycle, pénalités, MTD jour 3) | `Gate12AttendanceCalculatorAndPayroll.test.ts`, `PayrollCalculationEngine.test.ts`, `PayrollCalculationRules.test.ts`, `PayrollLockQuotaAndSecurityOptimization.test.ts` | 47 | **PASS** |
| 7. Mode Hors Ligne (`offlineSync.ts` : zéro `TransactionInactiveError`, ordre `CHECK_IN->CHECK_OUT`, retry idempotent, `CHECK_OUT` orphelin) | `Gate12OfflineSync.test.ts` | 3 | **PASS** |
| 8. Frontend `Ma Présence` & Espace Employé (KPI, périodes, mobile, état vide, profil RH non lié, Auditeur RO, dates FR, badge réel, zéro `onSnapshot` global) | `Gate12MyAttendanceSection.test.tsx`, `MetricsCardsWorkspaceSync.test.tsx` | 15 | **PASS** |
| 9. Non-régression modules connectés (Dérogations manuelles, Ventes & Finances Gate 10, Congés, Shifts) | `ManualAttendanceOverrideFinalGate.test.ts`, `ManualAttendanceOverrideP0.test.ts`, `Gate10SecurityAndPayrollRemediation.test.ts`, `WorkspaceRemediation.test.ts`, `LeaveRequestAndBadgeDownload.test.ts`, `ShiftLock.test.ts` | 62 | **PASS** |
| 10. Firestore Rules Runtime (`@firebase/rules-unit-testing` sur émulateur) | `Gate12FirestoreRulesEmulator.test.ts` | 0 exécutés (2 skippés) | **BLOCKED (NO_JAVA)** |

---

## 2. Détail des cas de test Gate 12

### A. Sécurité & Isolation (`Gate12AttendanceSecurityAndAntiSpoofing.test.ts`)
| Scénario vérifié | Résultat |
|---|---|
| `EMPLOYEE` ne peut pas lire les présences d'un collègue via `/api/attendance/my-history` (reçoit uniquement ses propres enregistrements) | **PASS** |
| `EMPLOYEE` ne peut pas pointer ni soumettre un justificatif pour un collègue (`403` anti-IDOR) | **PASS** |
| `AUDITOR` strictement bloqué sur toute mutation (`check-in`, `check-out`, `justifications`, `override` -> `403 FORBIDDEN_ATTENDANCE_ROLE`) | **PASS** |
| `ACCOUNTANT` autorisé en self-attendance uniquement (`200` sur soi, `403` sur un collègue) | **PASS** |
| `MANAGER` de succursale `br_1` bloqué sur les employés/justificatifs de `br_2` (`403 BRANCH_SCOPE_VIOLATION`) | **PASS** |
| Accès inter-tenant (`biz_alpha` vs `biz_beta`) bloqué sur tous les endpoints (`403`) | **PASS** |
| Vérification statique de `firestore.rules` : `email_verified`, `canReadTenantAttendance`, `canReadEmployeeBadge`, `allow create, update, delete: if false;` sur `attendance_justifications` & `employee_badges`, `allow read, write: if false;` sur `attendance_idempotency` | **PASS** |
| Vérification statique de `firestore.indexes.json` : présence des 3 index composites | **PASS** |

### B. Anti-Spoofing & Mode Hors Ligne Contrôlé (`Gate12AttendanceSecurityAndAntiSpoofing.test.ts`)
| Scénario vérifié | Résultat |
|---|---|
| `overrideTimestamp` arbitraire en ligne rejeté (`422 TIMESTAMP_SPOOFING_REJECTED`) | **PASS** |
| `deviceDate` arbitraire différente de la date serveur rejetée (`422 DATE_SPOOFING_REJECTED`) | **PASS** |
| `deviceTime` arbitraire dérivant > 15 min de l'heure serveur rejetée (`422 TIME_SPOOFING_REJECTED`) | **PASS** |
| `offlineCaptured: true` avec horodatage futur (> 5 min) rejeté (`422 FUTURE_TIMESTAMP_REJECTED`) | **PASS** |
| `offlineCaptured: true` au-delà de la fenêtre de 72 h rejeté (`422 OFFLINE_WINDOW_EXCEEDED`) | **PASS** |
| `offlineCaptured: true` valide avec dérive > 15 min accepté (`200`) et marqué `requiresSupervisorReview: true` + `record.status = "PENDING_REVIEW"` | **PASS** |
| Période de paie verrouillée (`LOCKED`) bloque également les pointages hors ligne (`423 PAYROLL_PERIOD_LOCKED`) | **PASS** |

### C. Badges QR Cryptographiques (`Gate12AttendanceSecurityAndAntiSpoofing.test.ts`, `BadgeAttendanceProductionFix.test.ts`)
| Scénario vérifié | Résultat |
|---|---|
| Génération d'un badge `securityVersion: 2`, `signatureAlgorithm: "HMAC-SHA256"`, `nonce` aléatoire | **PASS** |
| Signature vérifiée par `verifyBadgeHmacSignature` ; signature falsifiée rejetée (`false`) | **PASS** |
| Pointage QR accepté (`200`) avec badge `ACTIVE` valide ; refusé (`403 BADGE_NOT_ACTIVE`) après révocation | **PASS** |
| `BadgeAdminService.getBadgeStatusByEmployee` distingue `ACTIVE` vs `REVOKED` (sans exposer le payload révoqué) | **PASS** |
| Transition `PENDING -> ACTIVE -> REVOKED` et rotation de badge (incluant nettoyage des badges legacy sans statut) | **PASS** |

### D. Justificatifs API (`Gate12AttendanceSecurityAndAntiSpoofing.test.ts`)
| Scénario vérifié | Résultat |
|---|---|
| Note vide / espaces rejetée (`422 REASON_REQUIRED`) | **PASS** |
| Pointage appartenant à un autre employé rejeté (`403` IDOR) | **PASS** |
| Soumission valide créée (`201`, statut `PENDING`) et rejeu avec même `idempotencyKey` retourne le même document (`200`, `idempotentReplay: true`) sans doublon | **PASS** |
| Deuxième soumission `PENDING` sur la même journée avec nouvelle clé rejetée (`409 DUPLICATE_PENDING_JUSTIFICATION`) | **PASS** |
| `GET /api/attendance/my-justifications` isole strictement chaque employé | **PASS** |
| Maker-Checker : un employé ou un manager ne peut pas approuver/rejeter son propre justificatif (`403 MAKER_CHECKER_VIOLATION` / `403`) | **PASS** |
| Approbation par un Manager dans sa branche (`200`, `status: "APPROVED"`, `reviewedBy`, `reviewNote`) + trace dans `audit_logs` (`ATTENDANCE_JUSTIFICATION_APPROVED`) | **PASS** |

### E. Calculateur SSOT, Paie & Analytics (`Gate12AttendanceCalculatorAndPayroll.test.ts`, `PayrollCalculationRules.test.ts`)
| Scénario vérifié | Résultat |
|---|---|
| Journée normale (08:00–17:00, pause 60 min) -> `8h` travaillées, `NORMAL`, `variance: 0` | **PASS** |
| Retard dans tolérance (`lateToleranceMinutes: 15`) -> `0` min de retard, `NORMAL` ; retard au-delà -> `LATE` + minutes exactes | **PASS** |
| Shift de nuit (`22:00–06:00`) -> `8h` positives, `isOvernightShift: true`, `NORMAL` | **PASS** |
| Heures supplémentaires au-delà du seuil -> `overtimeMinutes` exact et statut `OVERTIME` | **PASS** |
| `plannedHours = 0` préservé sans fallback à `8h` (`variance = actualHours - 0`) | **PASS** |
| Durée > `maxShiftHours` (18 h > 16 h) -> `FLAGGED`, `actualHours: 0`, `paidHours: 0` | **PASS** |
| Session ouverte aujourd'hui -> `IN_PROGRESS`, `isAnomaly: false` vs session ouverte hier -> `INCOMPLETE`, `isAnomaly: true` | **PASS** |
| `resolvePayrollAttendanceDay` : `0` heure payée sur sortie manquante, `FLAGGED`, `INCOMPLETE`, `ABSENT`, `EXCUSED` non payée ; `8h` payées uniquement si `EXCUSED` + `excusedPaid: true` | **PASS** |
| Pénalités de retard historiques (`variance: -1` sans `lateMinutes`) préservées dans `PayrollService` | **PASS** |
| `findEmployeeByQrPayload` : résolution par identifiant canonique uniquement (aucun match ambigu par nom homonyme) | **PASS** |
| `AnalyticsEngine.generateSnapshot` sur MTD jour 3 (`2026-12-01..2026-12-03`) -> 100 % d'assiduité (pas de fausse sous-performance) | **PASS** |
| `formatDateOnlyFR` sans décalage UTC (`"2026-12-01"` -> `"01/12/2026"`, `""` -> `"Non disponible"`) | **PASS** |
| `computeAttendancePeriodRange("THIS_QUINZAINE")` aligné sur le `PayrollCycle` actif | **PASS** |

### F. Mode Hors Ligne (`Gate12OfflineSync.test.ts`)
| Scénario vérifié | Résultat |
|---|---|
| Synchronisation de file avec appels HTTP asynchrones : transaction `readonly` fermée avant `fetch`, aucune `TransactionInactiveError` possible | **PASS** |
| Ordre déterministe : `CHECK_IN` synchronisé avant `CHECK_OUT` même si enfilé dans le désordre | **PASS** |
| Transmission explicite de `offlineCaptured: true`, `offlineEventId`, `localCapturedAt` et `idempotencyKey` | **PASS** |
| Échec réseau conserve l'élément en file avec `retryCount` et `lastErrorType` (zéro perte silencieuse) | **PASS** |
| `CHECK_OUT` orphelin sans session active marqué en conflit sans suppression silencieuse | **PASS** |

### G. Frontend `Ma Présence` & Espace Employé (`Gate12MyAttendanceSection.test.tsx`, `MetricsCardsWorkspaceSync.test.tsx`)
| Scénario vérifié | Résultat |
|---|---|
| Rendu des 7 cartes KPI, sélecteur de périodes (`Cette quinzaine`, `Ce mois`, `Personnalisée`, etc.), panneau « Règles de calcul », bouton « Actualiser » | **PASS** |
| Séparation stricte entre « Masquer le tableau » et « Vue étendue » | **PASS** |
| Journée du jour ouverte rendue en `En cours` (non anomalie) avec dates FR sans décalage UTC (`15 déc. 2026`, `14 déc. 2026`) | **PASS** |
| État vide explicite + bannière « Profil RH non lié » si fiche employé absente | **PASS** |
| Bannière « Mode lecture seule (Auditeur) » pour le rôle `AUDITOR` | **PASS** |
| `RecentClockIns` utilise `formatDateOnlyFR` (`01/12/2026`) et `evaluateAttendanceRecordForDisplay(r, todayStr)` | **PASS** |
| `InteractiveQrBadge` affiche la vraie date d'expiration (`30/06/2028`), distingue `REVOKED` et n'affiche plus `Expire: 2027` | **PASS** |
| `WelcomeBanner` corrigé (`Synchronisation...`) | **PASS** |
| Absence confirmée de `onSnapshot` dans `MyAttendanceSection.tsx`, de `workspace_attendance_logs:`, de `|| "emp_owner_self"`, de `BRANCH-001` et de `RÉFÉRANCE EMPLOYE` dans `MyWorkspace.tsx` | **PASS** |
| Synchronisation Cartes KPI Dashboard (`MetricsCardsWorkspaceSync.test.tsx`, incluant commissions Q1 + Q2 non clôturées) | **PASS** |

### H. Firestore Emulator Runtime (`Gate12FirestoreRulesEmulator.test.ts`)
| Scénario préparé | Statut actuel | Motif |
|---|---|---|
| Isolation cross-employé en lecture sur `attendance_records`, `attendance_logs`, `attendance_sessions`, `employee_badges`, `attendance_justifications` | **SKIPPED** | `NO_JAVA` dans le conteneur (`FIRESTORE_EMULATOR_HOST` absent) |
| Rejet des écritures client directes sur `attendance_justifications`, `employee_badges`, `attendance_idempotency` | **SKIPPED** | `NO_JAVA` dans le conteneur (`FIRESTORE_EMULATOR_HOST` absent) |

---

## 3. Build & Vérification Statique

| Vérification | Commande | Résultat |
|---|---|---|
| Build de production Vite | `compile_applet` (`npm run build`) | **PASS** |
| TypeScript (`tsc --noEmit`) sur tout le périmètre Gate 12 | `lint_applet` (`tsc --noEmit`) | **0 erreur sur le périmètre Gate 12** *(1 erreur pré-existante hors périmètre dans `VercelWifFirebaseAdmin.test.ts:204`)* |
| Tests unitaires / API / UI / Non-régression | `npx vitest run` (19 suites) | **18/18 suites exécutées PASS — 199/199 tests verts, 2 skippés** |
