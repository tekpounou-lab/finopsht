# FINOPS ERP — P0 IDENTITY, ROLE & INVITATION LIFECYCLE AUDIT REPORT

**Date:** 2026-12-14  
**Scope:** End-to-end audit of user identity, email, role, `operational_profile`, `cash_tills`, Firebase Auth, Custom Claims, Firestore collections (`users`, `employees`, `memberships`, `invitations`, `cash_tills`, `till_assignment_locks`), caches, and frontend UI flows.  
**Methodology:** Static source inspection across backend services, Express routes (`server.ts`), repositories, identity orchestrator/context, and UI components; zero modifications to `firestore.rules` or production data.

---

## 1. Executive Summary of Root Causes

When an `OWNER` or `MANAGER` modified a collaborator's email and/or role from the employee profile, FINOPS suffered from **seven structural desynchronization defects** across Auth, Firestore, Invitations, Custom Claims, Operational Profiles, and Till Assignments:

1. **Client-only role/profile mutations bypassing server synchronization (`EmployeeRepository.ts`, `IdentityResolver.ts`)**  
   While email-only changes called `POST /api/users/change-email`, role, `operational_profile`, `branchId`, and `departmentId` updates were written directly to `employees/{id}` via client `writeBatch`. Because `firestore.rules` strictly forbids direct client writes to `users/{uid}`, `memberships/{biz}_{uid}`, and `invitations/{id}`, changing a role updated ONLY `employees/{id}` — leaving `memberships`, `users`, pending `invitations`, and Firebase Custom Claims permanently stale.
2. **Stale invitation payload reuse (`UserEmailSyncAdminService.ts`)**  
   When an email change replaced a pending invitation, the replacement builder could copy stale `role`, `branchId`, `departmentId`, or `operational_profile` fields from `templateInvite` instead of authoritative target state, and did not version invitations (`identityVersion` / `invitationVersion`).
3. **No invitation version invalidation (`InvitationService.ts`)**  
   `acceptInvitation` verified status (`PENDING`/`SENT`) and expiry, but had no monotonic version guard (`INVITATION_SUPERSEDED`), allowing older or out-of-order links to apply outdated roles/emails if not revoked atomically.
4. **Ghost `operational_profile` & stale permissions on role transitions (`EditEmployeeDialog.tsx`, `InvitationService.ts`, `EnterpriseIdentityOrchestrator.ts`)**  
   - `EditEmployeeDialog` passed `operational_profile: undefined` when transitioning away from `EMPLOYEE` or `TELLER` roles, which `stripUndefinedFields` silently dropped — leaving obsolete `operational_profile: "teller"` or `"vendeur"` persisted on `MANAGER`, `ACCOUNTANT`, `OWNER`, or `AUDITOR` documents.
   - `InvitationService.acceptInvitation` and `reconcileCustomClaims` read stale `users/{uid}` fields instead of prioritizing `memberships/{businessId}_{uid}` as the tenant Single Source of Truth (SSOT) and did not unconditionally recompute canonical permissions.
5. **Orphaned cash till assignments (`cash_tills`, `till_assignment_locks`)**  
   Transitioning a `JUNIOR_TELLER` / `SENIOR_TELLER` / `HEAD_TELLER` / `MASTER_HEAD_TELLER` to a non-teller role (`ACCOUNTANT`, `MANAGER`, `AUDITOR`, `EMPLOYEE`) never unassigned their `cash_tills` or released their `till_assignment_locks`.
6. **Privilege-escalation gaps in UI & service rank tables (`EditEmployeeDialog.tsx`, `InvitationManagement.tsx`, `UserEmailSyncAdminService.ts`)**  
   - UI dropdowns exposed `OWNER`, `ADMIN`, `MASTER_HEAD_TELLER`, and `HEAD_TELLER` even to a `MANAGER`.
   - `ROLE_PRIVILEGE_RANK` in `UserEmailSyncAdminService.ts` diverged from the canonical FINOPS hierarchy (`OWNER > MASTER_HEAD_TELLER > HEAD_TELLER > MANAGER > ACCOUNTANT > SENIOR_TELLER > JUNIOR_TELLER > AUDITOR`).
   - `queryCollectionByField` in `UserEmailSyncAdminService.ts` caught Firestore errors (`permission-denied`, `resource-exhausted`) and returned `[]` (fail-open), risking undetected email collisions under quota exhaustion.
7. **Dishonest delivery status & missing live session/reconciliation mechanics (`IdentityContext.tsx`, `EmployeeTechnicalSheet.tsx`, `InvitationManagement.tsx`)**  
   - Invitations showed "Envoyée" even when only created in Firestore or when email dispatch fell back to simulated/failed delivery.
   - Active logged-in users had no real-time listener on `memberships/{businessId}_{uid}` to detect server-side role/email/version changes and force `getIdToken(true)` + re-orchestration.
   - Administrators had no visible `identitySyncState` / `identityVersion` indicator or one-click reconciliation trigger.

---

## 2. Inspected Architecture & Collection Inventory

| Layer / Collection | File(s) Inspected | Role in Lifecycle | Pre-Fix Defect |
|---|---|---|---|
| **Firebase Auth & Claims** | `src/services/identity/UserEmailSyncAdminService.ts`, `src/services/business/InvitationService.ts`, `server.ts` | Canonical UID & signed JWT claims (`role`, `business_id`, `branch_id`) | No server endpoint for role changes; Custom Claims drifted from `memberships`; Auth errors sometimes masked |
| **`memberships/{biz}_{uid}`** | `src/services/business/InvitationService.ts`, `src/modules/identity/EnterpriseIdentityOrchestrator.ts`, `src/modules/identity/IdentityContext.tsx` | Authoritative tenant RBAC SSOT | Not updated on role edits from employee profile; `EnterpriseIdentityOrchestrator` & `reconcileCustomClaims` fell back to stale `users` data; no live session listener |
| **`users/{uid}`** | `src/services/business/InvitationService.ts`, `src/services/auth/IdentityResolver.ts` | Global user profile & login cache | Retained stale `role`, `operational_profile`, and `permissions` after employee edits |
| **`employees/{employeeId}`** | `src/repositories/EmployeeRepository.ts`, `src/components/staff/EditEmployeeDialog.tsx`, `src/components/EmployeeTechnicalSheet.tsx` | HR / Payroll / Org directory record | Client-side `writeBatch` mutated `role` locally without syncing Auth/memberships/users/invitations/tills; `undefined` dropped profile cleanup |
| **`invitations/{id}`** | `src/services/business/InvitationService.ts`, `src/components/organization/InvitationManagement.tsx`, `src/services/identity/UserEmailSyncAdminService.ts` | Onboarding & access activation tokens | Unversioned; stale role/profile copied on email change; no `deliveryStatus` separation (`CREATED_IN_FIRESTORE` vs `SENT` vs `FAILED`) |
| **`cash_tills` & `till_assignment_locks`** | `src/services/cash/CashContainerAdminService.ts` | Teller operational till assignments | Never unassigned or lock-released when moving away from TELLER roles |
| **RBAC Policy** | `src/domains/rbac/operationalProfilePolicy.ts`, `src/domains/rbac/invitationRolePolicy.ts`, `src/repositories/index.ts` | Role/profile validation & canonical permission matrix | Fragmented across client/server; no unified hierarchy & divergence detector |

---

## 3. Security, RBAC & Multi-Tenancy Risk Classification

| Risk ID | Severity | Description |
|---|---|---|
| **R1** | **P0 — Critical** | Stale pending invitations carry outdated email/role, allowing an invited user to activate a superseded role or wrong profile. |
| **R2** | **P0 — Critical** | Active user role downgrade (`TELLER -> ACCOUNTANT`, `MANAGER -> EMPLOYEE`) leaves old Custom Claims, old `memberships` permissions, residual `operational_profile`, and assigned `cash_tills` active. |
| **R3** | **P0 — Critical** | Fail-open `catch { return []; }` on Firestore queries could allow duplicate email assignment during quota exhaustion or transient permission errors. |
| **R4** | **P0 — Critical** | Privilege escalation risk if `MANAGER` is not blocked both server-side and client-side from modifying/promoting `OWNER`, `ADMIN`, `MASTER_HEAD_TELLER`, `HEAD_TELLER`, or `SUPER_ADMIN`. |
| **R5** | **P1 — High** | Partial failure (e.g., Auth updated, Custom Claims failed) without explicit `identitySyncState` (`REQUIRES_RECONCILIATION`) and idempotent retry leads to silent split-brain identity. |
| **R6** | **P1 — High** | Plaintext invitation tokens must never appear in `audit_logs`, `forensic_logs`, or UI audit modals. |
| **R7** | **P2 — Medium** | Dishonest delivery messaging conflates Firestore document creation with actual email provider delivery. |

---

## 4. Target SSOT & Reconciliation Matrix

To resolve all seven root causes durably without modifying `firestore.rules` or creating duplicate Firebase Auth UIDs:

- **Primary Tenant SSOT:** `memberships/{businessId}_{uid}` (with `employees/{employeeId}` for pre-activation invited collaborators before UID binding).
- **Primary Auth Identity:** Firebase Auth `uid` (immutable; updated via `adminAuth.updateUser`, NEVER `createUser`).
- **Derived Synchronized Projections:** `users/{uid}`, `employees/{employeeId}`, Firebase Custom Claims, versioned `invitations/{id}` (`identityVersion` / `invitationVersion`), and `cash_tills` / `till_assignment_locks`.
- **State Machine:** `PENDING` → `SYNCING` → `SYNCED` (or `FAILED` / `REQUIRES_RECONCILIATION` with idempotent `operationId` retry and explicit admin reconciliation via `POST /api/users/reconcile-identity`).
