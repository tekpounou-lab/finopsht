import { auth } from "../../lib/firebase";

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
}
