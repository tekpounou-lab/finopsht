# FINOPS ERP — P0 IDENTITY, ROLE & INVITATION LIFECYCLE REMEDIATION REPORT

**Date:** 2026-12-14  
**Scope:** Full backend, domain policy, repository, session orchestrator, frontend UI, and automated security test remediation for FINOPS ERP identity, email, role, operational profile, till cleanup, and versioned invitation consistency.

---

## 1. Root Causes Identified & Resolved

1. **Client-only role/profile writes bypassing server sync** → Routed all role, `operational_profile`, `branchId`, `departmentId`, and combined email+role mutations through the new server-authoritative `POST /api/users/change-identity-role` endpoint and stripped server-synced identity fields from follow-up client batches.
2. **Stale invitation payloads & missing versioning** → Introduced monotonic `identityVersion` / `invitationVersion`, atomic revocation of superseded pending invitations, and strict rejection (`409 INVITATION_SUPERSEDED` / `409 INVITATION_REVOKED`) on acceptance.
3. **Residual `operational_profile` & inherited ghost permissions** → Enforced explicit `null` cleanup (`operational_profile: null, operationalProfile: null`) whenever a user leaves `EMPLOYEE` or `TELLER` roles, and always recomputed canonical permissions from `CANONICAL_ROLE_PERMISSIONS`.
4. **Orphaned cash till assignments** → Automatically unassigned `cash_tills` (`assigned_teller_id: null`, preserving `previous_teller_id`, balances, and transaction history + surfacing open-session warnings) and released `till_assignment_locks` when transitioning away from TELLER roles.
5. **Fail-open Firestore queries & RBAC hierarchy drift** → Removed silent `catch { return []; }` fallbacks (all Firestore `permission-denied` / `resource-exhausted` errors fail closed with HTTP `503`), aligned all server & UI checks to `CANONICAL_ROLE_HIERARCHY`, and filtered UI role dropdowns via `getAssignableRolesForActor`.
6. **Stale active user sessions** → Added a real-time Firestore listener on `memberships/{businessId}_{uid}` in `IdentityContext.tsx` to detect `role`, `operational_profile`, `email`, or `identityVersion` changes, refresh ID tokens (`getIdToken(true)`), and re-orchestrate immediately.
7. **Dishonest delivery status & invisible sync state** → Separated Firestore persistence from email delivery (`CREATED_IN_FIRESTORE` | `SENT` | `SIMULATED` | `FAILED`) and added an Admin Sync State & Reconciliation panel (`SYNCED` / `PENDING` / `SYNCING` / `FAILED` / `REQUIRES_RECONCILIATION`) in `EmployeeTechnicalSheet.tsx`.

---

## 2. Files Created & Modified

### Created
- `src/domains/rbac/identityLifecyclePolicy.ts` — Pure shared domain SSOT for `CANONICAL_ROLE_HIERARCHY`, `CANONICAL_ROLE_PERMISSIONS`, `canActorManageTargetIdentity`, `resolveTargetOperationalProfile`, `getAssignableRolesForActor`, and `detectIdentityDivergences`.
- `src/services/identity/IdentityLifecycleAdminService.ts` — Server-authoritative orchestration for `changeUserIdentityAndRole` and `reconcileUserIdentity` (Auth + atomic Firestore transaction + Custom Claims + till cleanup + versioned invitations + forensic audit logs).
- `src/tests/unit/security/IdentityRoleInvitationLifecycleP0.test.ts` — 21-test comprehensive security & resilience suite (Groups A–G).
- `FINOPS_IDENTITY_ROLE_INVITATION_LIFECYCLE_AUDIT_REPORT.md` — Detailed technical audit report.
- `FINOPS_IDENTITY_ROLE_INVITATION_LIFECYCLE_REMEDIATION_REPORT.md` — This remediation report.

### Modified
- `src/types.ts` & `src/modules/identity/types.ts` — Added `identityVersion`, `identitySyncState`, `identitySyncError`, `lastIdentitySyncAt`, `lastOperationId`, `invitationVersion`, `deliveryStatus`, `deliveryError`, and `permissions` types.
- `server.ts` — Added `POST /api/users/change-identity-role`, `POST /api/employees/:employeeId/change-identity-role`, `POST /api/users/reconcile-identity` (all behind `authenticateToken`), and HTTP `409` mapping for `INVITATION_SUPERSEDED`.
- `src/services/identity/UserEmailSyncAdminService.ts` — Aligned rank hierarchy to `CANONICAL_ROLE_HIERARCHY`, hardened `queryCollectionByField` to fail closed, prioritized authoritative target role/profile/org over `templateInvite`, stamped `identityVersion`/`invitationVersion` and `deliveryStatus: "CREATED_IN_FIRESTORE"`.
- `src/services/business/InvitationService.ts` — Added `identityVersion`/`invitationVersion` and `deliveryStatus` on creation, `INVITATION_SUPERSEDED` rejection on acceptance, explicit `operational_profile: null` cleanup, canonical permission recomputation, `identitySyncState` tracking, and `memberships`-first SSOT reads in `reconcileCustomClaims`.
- `src/modules/identity/EnterpriseIdentityOrchestrator.ts` — Prioritized `memberships/{businessId}_{uid}` SSOT for `role`, `operational_profile`, `branchId`, `departmentId`, `identityVersion`, and `identitySyncState`, recomputing permissions when role diverges from stale caches.
- `src/modules/identity/IdentityContext.tsx` — Added real-time `onSnapshot` listener on `memberships/{businessId}_{uid}` to force token refresh and immediate re-orchestration on server-side role/email/version changes.
- `src/services/identity/UserEmailSyncClient.ts` — Added `changeUserIdentityAndRole` and `reconcileUserIdentity` client methods while preserving `changeUserEmail`.
- `src/repositories/EmployeeRepository.ts` — Routed role, operational profile, branch, department, and combined email+role updates through `UserEmailSyncClient.changeUserIdentityAndRole`, preserving `changeUserEmail` for email-only edits and stripping server-synced fields from client batches.
- `src/services/auth/IdentityResolver.ts` — Aligned `processEmployeeUpdate` to delegate role/profile/org/combined changes to `UserEmailSyncClient.changeUserIdentityAndRole` and avoid stale client overwrites.
- `src/components/staff/EditEmployeeDialog.tsx` — Filtered selectable roles by `getAssignableRolesForActor(currentRole)`, displayed explicit email/role sync notices, and passed explicit `null` for cleared operational profiles.
- `src/components/staff/EmployeeDirectory.tsx` — Passed `currentRole` to `EditEmployeeDialog` and surfaced unified `identitySyncResult` messages and open-session till warnings.
- `src/components/EmployeeTechnicalSheet.tsx` — Passed `currentRole` to `EditEmployeeDialog` and added the **Synchronisation Identité, Rôle & Invitations** panel with `identityVersion`, `identitySyncState` badge, `operational_profile`, and **Réconcilier l'identité** action.
- `src/components/organization/InvitationManagement.tsx` — Filtered invite modal roles by `getAssignableRolesForActor(currentRole)` and added version (`v1`, `v2`, ...) and honest `deliveryStatus` badges while keeping redacted audit tokens (`•••••••• (Protégé)`).

*(Unchanged by design: `firestore.rules`, Firebase Storage, production database documents, git history.)*

---

## 3. Single Source of Truth (SSOT) Architecture

- **Identity Anchor:** Firebase Auth `uid` is immutable. Existing accounts are updated via `adminAuth.updateUser(uid, ...)`; `createUser` is never invoked during identity/email/role transitions.
- **Tenant RBAC SSOT:** `memberships/{businessId}_{uid}` is authoritative for active tenant members (`role`, `operational_profile`, `permissions`, `branchId`, `departmentId`, `identityVersion`, `identitySyncState`).
- **Synchronized Projections:** Within a single atomic Firestore transaction, `memberships`, `users/{uid}`, `employees/{employeeId}`, versioned `invitations/{id}`, and `cash_tills`/`till_assignment_locks` are updated together, followed by Firebase Custom Claims and `revokeRefreshTokens`.

---

## 4. Email, Role & Simultaneous Change Lifecycles

- **Email Change (Pending User):** Atomically revokes old pending invitation(s), records `replacedByInvitationId` & `supersededByVersion`, creates a single versioned replacement invitation (`v+1`) with the new email and authoritative role/profile/branch/department, and updates `employees` (plus Auth if UID-bound).
- **Email Change (Active User):** Updates Firebase Auth (`emailVerified: false`, `revokeRefreshTokens`), aligns `memberships`/`users`/`employees`, updates `email_history`, and creates **no** duplicate invitation.
- **Role Change:** Validates actor rank and anti-escalation server-side, validates/clears `operational_profile`, recomputes canonical `permissions`, deactivates ineligible `cash_tills` + `till_assignment_locks` without deleting balances/history, refreshes Custom Claims, and replaces pending invitations (Scenario A) or updates active session immediately (Scenario B).
- **Simultaneous Email + Role Change:** Executed in a single logical operation (`POST /api/users/change-identity-role`) producing **one** versioned invitation containing both the new email and new role. Partial failure (e.g., Custom Claims failure after Firestore commit) marks `REQUIRES_RECONCILIATION` and supports idempotent retry via `operationId` with zero duplicate invitations.

---

## 5. Invitation Versioning & Honest Delivery Status

- Every invitation carries `identityVersion` / `invitationVersion` and `deliveryStatus`.
- `InvitationService.acceptInvitation` rejects:
  - Superseded invitations (`identityVersion < currentTargetVersion`) → `409 INVITATION_SUPERSEDED`
  - Revoked invitations → `409 INVITATION_REVOKED`
- `deliveryStatus` accurately distinguishes `CREATED_IN_FIRESTORE`, `SENT`, `SIMULATED`, and `FAILED` (if an email provider throws, the persisted invitation remains intact with `deliveryStatus: "FAILED"` and explicit `deliveryError` rather than falsely claiming delivery).
- Plaintext invitation tokens are never written to `audit_logs` / `forensic_logs` (only SHA-256 hashes where needed) and remain redacted in UI audit modals.

---

## 6. Operational Profile & Cash Till Cleanup

- **Strict Matrix Enforced:**
  - `TELLER` roles (`JUNIOR_TELLER`, `SENIOR_TELLER`, `HEAD_TELLER`, `MASTER_HEAD_TELLER`) → `"teller"` only.
  - `EMPLOYEE` → `"vendeur"` or `"polyvalent"` only (rejects `"teller"`, missing, or retired profiles such as `"barber_only"`).
  - Executive / Oversight / Accounting / Audit (`OWNER`, `ADMIN`, `MANAGER`, `ACCOUNTANT`, `AUDITOR`, `SUPERVISOR`) → `null` (`operational_profile: null, operationalProfile: null`).
- **Till Cleanup:** Leaving any TELLER role automatically sets `assigned_teller_id: null`, preserves `previous_teller_id`, balances, and ledger history, sets `deactivatedAssignmentReason: "ROLE_CHANGED"`, releases `till_assignment_locks`, and emits an `openSessionWarnings` notice if a till was `OPEN`.

---

## 7. Active User Session, Claims & Real-Time Propagation

- `EnterpriseIdentityOrchestrator` resolves `memberships/{businessId}_{uid}` first and recalculates `PermissionRepository.getRolePermissions` if the authoritative role changed.
- `IdentityContext.tsx` subscribes to `memberships/{businessId}_{uid}` via `onSnapshot` so active users receive updated roles, permissions, operational profiles, and refreshed JWT claims (`user.getIdToken(true)`) without stale UI/RBAC state.

---

## 8. Reconciliation & Sync State UX

- `IdentityLifecycleAdminService.reconcileUserIdentity` (`POST /api/users/reconcile-identity`) inspects Auth, `memberships`, `users`, `employees`, active `invitations`, Custom Claims, and `cash_tills` using `detectIdentityDivergences`, repairs all detected drift atomically, revokes stale invitations, unassigns ineligible tills, re-syncs Custom Claims, and restores `identitySyncState: "SYNCED"`.
- `EmployeeTechnicalSheet.tsx` exposes `identityVersion`, `identitySyncState`, `operational_profile`, and a **Réconcilier l'identité** button for `OWNER`, `ADMIN`, `MANAGER`, and `SUPER_ADMIN`.

---

## 9. Automated Verification Results

Executed locally with Vitest (`--maxWorkers=1`, zero real emails or production writes):

| Suite | Result | Count |
|---|---|---|
| `src/tests/unit/security/IdentityRoleInvitationLifecycleP0.test.ts` (New — Groups A–G) | PASS | 21 / 21 |
| `src/tests/unit/security/UserEmailChangeAndInvitationSync.test.ts` | PASS | 12 / 12 |
| `src/tests/unit/security/InvitationAcceptanceP0.test.ts` | PASS | 16 / 16 |
| `src/tests/unit/security/InvitationPostAcceptResolution.test.ts` | PASS | 6 / 6 |
| `src/tests/unit/security/P0FinalHardeningInvitationClaims.test.ts` | PASS | 9 / 9 |
| `src/tests/unit/security/P0RbacOperationalRolesVerification.test.ts` | PASS | 12 / 12 |
| **Total Targeted Security & Lifecycle Suites** | **PASS** | **76 / 76** |

---

## 10. Lint & Build Verification

- Executed `npm run lint` (`lint_applet`) and `npm run build` (`compile_applet`) after all code and report changes (verified clean — zero TypeScript or bundler errors).

---

## 11. Local Validation vs. Production Validation Boundary

| Verified Locally (Automated) | Requires Staging / Production Verification (Human Gate) |
|---|---|
| All 76 unit & security tests across Groups A–G and existing P0 suites | Live Firebase Auth `updateUser` / `setCustomUserClaims` / `revokeRefreshTokens` latency & token refresh in browser |
| TypeScript typecheck (`lint_applet`) & Vite production build (`compile_applet`) | Live Firestore security rules interaction on real tenant documents (`memberships`, `users`, `employees`, `invitations`, `cash_tills`) |
| Fail-closed handling of mocked `permission-denied`, `resource-exhausted`, Auth, Claims, and email provider failures | Real SMTP/Resend/SendGrid provider delivery status (`SENT` vs `FAILED`) with configured API keys |
| Zero changes to `firestore.rules`, git commits, or production data | End-to-end manual walkthrough by `OWNER` and `MANAGER` on staging before production deployment |

---

## 12. Final Verdict

**VERDICT: `READY FOR VALIDATION`**
