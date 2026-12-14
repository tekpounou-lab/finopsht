import { auth } from "../../lib/firebase";
import {
  IdentityDivergence,
  IdentitySyncState,
  InvitationDeliveryStatus
} from "../../domains/rbac/identityLifecyclePolicy";

export type ClientSyncPhaseStatus = "SYNCED" | "SKIPPED" | "NOT_APPLICABLE" | "FAILED";

export type ClientInvitationSyncAction =
  | "REPLACED_PENDING_INVITATIONS"
  | "REVOKED_STALE_PENDING_ACTIVE_ACCESS_PRESERVED"
  | "ACTIVE_ACCESS_PRESERVED_NO_NEW_INVITE"
  | "CREATED_NEW_INVITATION"
  | "NO_PENDING_INVITATIONS_UNCHANGED";

export interface ChangeUserEmailClientRequest {
  targetUid?: string;
  employeeId?: string;
  businessId?: string;
  newEmail: string;
  issueNewInvitationIfNonePending?: boolean;
}

export interface ChangeUserEmailClientResult {
  success: boolean;
  unchanged: boolean;
  partialFailure: boolean;
  requiresRetry: boolean;
  targetUid: string | null;
  employeeId: string | null;
  businessId: string;
  oldEmail: string;
  newEmail: string;
  preservedRole: string | null;
  preservedBranchId: string | null;
  preservedDepartmentId: string | null;
  preservedOperationalProfile: string | null;
  authSyncStatus: ClientSyncPhaseStatus;
  firestoreSyncStatus: ClientSyncPhaseStatus;
  claimsSyncStatus: ClientSyncPhaseStatus;
  invitationSyncStatus: ClientSyncPhaseStatus;
  invitationSyncAction: ClientInvitationSyncAction;
  revokedInvitationIds: string[];
  createdInvitationId: string | null;
  preservedAcceptedInvitationCount: number;
  untouchedHistoricalInvitationCount: number;
  requiresEmailVerification: boolean;
  reconnectionRequired: boolean;
  message: string;
}

export class UserEmailSyncClientError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly partialFailure: boolean;
  public readonly requiresRetry: boolean;
  public readonly details: Record<string, any>;

  constructor(
    code: string,
    status: number,
    message: string,
    details: Record<string, any> = {}
  ) {
    super(message);
    this.name = "UserEmailSyncClientError";
    this.code = code;
    this.status = status;
    this.partialFailure = Boolean(details.partialFailure || code === "PARTIAL_SYNC_FAILURE");
    this.requiresRetry = Boolean(details.requiresRetry);
    this.details = details;
  }
}

export interface ChangeUserIdentityRoleClientRequest {
  targetUid?: string;
  employeeId?: string;
  businessId?: string;
  newEmail?: string;
  newRole?: string;
  newOperationalProfile?: string | null;
  hasOperationalProfileInput?: boolean;
  newBranchId?: string;
  newDepartmentId?: string;
  displayName?: string;
  position?: string;
  operationId?: string;
}

export interface ChangeUserIdentityRoleClientResult {
  success: boolean;
  unchanged?: boolean;
  requiresRetry?: boolean;
  operationId: string;
  identityVersion?: number;
  identitySyncState?: IdentitySyncState;
  targetUid?: string | null;
  employeeId?: string | null;
  businessId?: string;
  oldEmail?: string;
  newEmail?: string;
  oldRole?: string;
  newRole?: string;
  oldOperationalProfile?: string | null;
  newOperationalProfile?: string | null;
  permissions?: string[];
  branchId?: string | null;
  departmentId?: string | null;
  authSyncStatus?: "UPDATED" | "UNCHANGED" | "NOT_APPLICABLE" | "FAILED";
  firestoreSyncStatus?: "UPDATED" | "UNCHANGED" | "FAILED";
  claimsSyncStatus?: "SYNCED" | "SKIPPED" | "FAILED";
  invitationSyncStatus?: "REPLACED" | "REVOKED_ONLY" | "NONE" | "FAILED";
  emailDeliveryStatus?: InvitationDeliveryStatus;
  emailDeliveryError?: string | null;
  revokedInvitationIds?: string[];
  newInvitationId?: string | null;
  deactivatedTillIds?: string[];
  openSessionWarnings?: string[];
  emailVerificationRequired?: boolean;
  message: string;
}

export interface ReconcileUserIdentityClientRequest {
  targetUid?: string;
  employeeId?: string;
  businessId?: string;
}

export interface ReconcileUserIdentityClientResult {
  success: boolean;
  operationId: string;
  targetUid?: string | null;
  employeeId?: string | null;
  businessId?: string;
  identityVersion?: number;
  identitySyncState?: IdentitySyncState;
  detectedDivergences: IdentityDivergence[];
  repairedFields: string[];
  revokedInvitationIds: string[];
  deactivatedTillIds: string[];
  claimsSynced: boolean;
  message: string;
}

export class UserEmailSyncClient {
  /**
   * Calls the server-authoritative email change & invitation synchronization endpoint.
   * Never fakes success on failure or partial sync failure.
   */
  static async changeUserEmail(
    payload: ChangeUserEmailClientRequest
  ): Promise<ChangeUserEmailClientResult> {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new UserEmailSyncClientError(
        "AUTH_REQUIRED",
        401,
        "Session administrateur requise pour modifier l'adresse email d'un utilisateur.",
        { requiresRetry: false }
      );
    }

    const idToken = await currentUser.getIdToken();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch("/api/users/change-email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({
          targetUid: payload.targetUid || undefined,
          employeeId: payload.employeeId || undefined,
          businessId: payload.businessId || undefined,
          newEmail: payload.newEmail,
          issueNewInvitationIfNonePending: Boolean(payload.issueNewInvitationIfNonePending)
        }),
        signal: controller.signal
      });

      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.success !== true) {
        const code = String(body?.error || body?.code || "EMAIL_SYNC_FAILED");
        const message = String(
          body?.message ||
            "La synchronisation de l'adresse email a échoué. Aucune modification silencieuse n'a été validée."
        );
        throw new UserEmailSyncClientError(code, response.status, message, body || {});
      }

      return body as ChangeUserEmailClientResult;
    } catch (err: any) {
      if (err instanceof UserEmailSyncClientError) {
        throw err;
      }
      if (err?.name === "AbortError") {
        throw new UserEmailSyncClientError(
          "REQUEST_TIMEOUT",
          504,
          "Délai d'attente dépassé lors de la synchronisation de l'adresse email. Veuillez réessayer.",
          { requiresRetry: true }
        );
      }
      throw new UserEmailSyncClientError(
        "NETWORK_ERROR",
        503,
        err?.message || "Erreur réseau lors de la synchronisation de l'adresse email.",
        { requiresRetry: true }
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Calls the unified server-authoritative identity, role, operational_profile,
   * org affiliation, till cleanup, and versioned invitation synchronization endpoint.
   */
  static async changeUserIdentityAndRole(
    payload: ChangeUserIdentityRoleClientRequest
  ): Promise<ChangeUserIdentityRoleClientResult> {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new UserEmailSyncClientError(
        "AUTH_REQUIRED",
        401,
        "Session administrateur requise pour modifier l'identité ou le rôle d'un utilisateur.",
        { requiresRetry: false }
      );
    }

    const idToken = await currentUser.getIdToken();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    try {
      const response = await fetch("/api/users/change-identity-role", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({
          targetUid: payload.targetUid || undefined,
          employeeId: payload.employeeId || undefined,
          businessId: payload.businessId || undefined,
          newEmail: payload.newEmail || undefined,
          newRole: payload.newRole || undefined,
          ...(payload.hasOperationalProfileInput
            ? {
                operational_profile: payload.newOperationalProfile ?? null,
                operationalProfile: payload.newOperationalProfile ?? null
              }
            : {}),
          newBranchId: payload.newBranchId || undefined,
          newDepartmentId: payload.newDepartmentId || undefined,
          displayName: payload.displayName || undefined,
          position: payload.position || undefined,
          operationId: payload.operationId || undefined
        }),
        signal: controller.signal
      });

      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.success !== true) {
        const code = String(body?.error || body?.code || "IDENTITY_ROLE_SYNC_FAILED");
        const message = String(
          body?.message ||
            "La synchronisation de l'identité et du rôle a échoué. Aucune modification silencieuse n'a été validée."
        );
        throw new UserEmailSyncClientError(code, response.status, message, body || {});
      }

      return body as ChangeUserIdentityRoleClientResult;
    } catch (err: any) {
      if (err instanceof UserEmailSyncClientError) {
        throw err;
      }
      if (err?.name === "AbortError") {
        throw new UserEmailSyncClientError(
          "REQUEST_TIMEOUT",
          504,
          "Délai d'attente dépassé lors de la synchronisation identité/rôle. Veuillez réessayer.",
          { requiresRetry: true }
        );
      }
      throw new UserEmailSyncClientError(
        "NETWORK_ERROR",
        503,
        err?.message || "Erreur réseau lors de la synchronisation identité/rôle.",
        { requiresRetry: true }
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Calls the server-authoritative reconciliation endpoint to detect and repair
   * drift across Firebase Auth, memberships, users, employees, invitations, claims, and tills.
   */
  static async reconcileUserIdentity(
    payload: ReconcileUserIdentityClientRequest
  ): Promise<ReconcileUserIdentityClientResult> {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new UserEmailSyncClientError(
        "AUTH_REQUIRED",
        401,
        "Session administrateur requise pour réconcilier une identité utilisateur.",
        { requiresRetry: false }
      );
    }

    const idToken = await currentUser.getIdToken();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    try {
      const response = await fetch("/api/users/reconcile-identity", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({
          targetUid: payload.targetUid || undefined,
          employeeId: payload.employeeId || undefined,
          businessId: payload.businessId || undefined
        }),
        signal: controller.signal
      });

      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.success !== true) {
        const code = String(body?.error || body?.code || "IDENTITY_RECONCILIATION_FAILED");
        const message = String(
          body?.message || "La réconciliation d'identité a échoué."
        );
        throw new UserEmailSyncClientError(code, response.status, message, body || {});
      }

      return body as ReconcileUserIdentityClientResult;
    } catch (err: any) {
      if (err instanceof UserEmailSyncClientError) {
        throw err;
      }
      if (err?.name === "AbortError") {
        throw new UserEmailSyncClientError(
          "REQUEST_TIMEOUT",
          504,
          "Délai d'attente dépassé lors de la réconciliation d'identité.",
          { requiresRetry: true }
        );
      }
      throw new UserEmailSyncClientError(
        "NETWORK_ERROR",
        503,
        err?.message || "Erreur réseau lors de la réconciliation d'identité.",
        { requiresRetry: true }
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
