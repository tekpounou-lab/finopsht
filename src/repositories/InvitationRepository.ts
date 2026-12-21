import { 
  collection, 
  doc, 
  query, 
  where, 
  limit,
  getDocs, 
  getDoc,
  onSnapshot, 
  runTransaction, 
  serverTimestamp,
  updateDoc
} from "firebase/firestore";
import { auth, db, handleFirestoreError, OperationType } from "../lib/firebase";
import { isFirestoreQuotaExhausted, isQuotaExceededError, markFirestoreQuotaExceeded } from "../utils/resilientFirestore";
import { Invitation, Employee } from "../types";
import { ForensicLogRepository } from "./ForensicLogRepository";
import { NotificationEngine } from "../modules/workflow/NotificationEngine";
import { InvitationLifecycleService } from "../services/auth/InvitationLifecycleService";
import {
  extractRawOperationalProfileFromRecord,
  validateRoleOperationalProfileCompatibility
} from "../domains/rbac/operationalProfilePolicy";

export const InvitationRepository = {
  /**
   * Lists all invitations for a specific business_id
   */
  async listByBusiness(businessId: string): Promise<Invitation[]> {
    if (!businessId) return [];
    try {
      const q = query(
        collection(db, "invitations"),
        where("business_id", "==", businessId)
      );
      const snap = await getDocs(q);
      const items = snap.docs.map(d => ({ id: d.id, ...d.data() } as Invitation));
      
      // Fallback for documents saved with camelCase businessId
      if (items.length === 0) {
        const qAlt = query(
          collection(db, "invitations"),
          where("businessId", "==", businessId)
        );
        const snapAlt = await getDocs(qAlt);
        return snapAlt.docs.map(d => ({ id: d.id, ...d.data() } as Invitation));
      }
      return items;
    } catch (error) {
      throw handleFirestoreError(error, OperationType.LIST, "invitations");
    }
  },

  /**
   * Creates a new onboarding invitation via the authenticated server endpoint
   * (enforcing RBAC, tenant scoping, and honest real email dispatch).
   */
  async createInvitation(
    params: {
      businessId: string;
      email: string;
      name: string;
      role: Employee["role"];
      operational_profile?: Employee["operational_profile"];
      operationalProfile?: Employee["operational_profile"];
      branchId: string;
      departmentId: string;
      position?: string;
      baseSalary?: number;
      paymentModel?: Employee["paymentModel"];
    },
    actor: { id: string; name: string; role: string }
  ): Promise<{ invitation: Invitation; employee?: Employee }> {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error("AUTH_REQUIRED: Veuillez vous reconnecter pour envoyer une invitation.");
    }

    const idToken = await currentUser.getIdToken();
    const cleanEmail = params.email.toLowerCase().trim();
    const operationalProfile = params.operational_profile ?? params.operationalProfile;

    const response = await fetch("/api/invitations/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify({
        businessId: params.businessId,
        email: cleanEmail,
        name: params.name,
        role: params.role,
        ...(operationalProfile ? { operational_profile: operationalProfile } : {}),
        branchId: params.branchId,
        departmentId: params.departmentId,
        sender: {
          uid: currentUser.uid,
          name: actor.name
        }
      })
    });

    const body: any = await response.json().catch(() => null);
    if (!response.ok || !body?.success || !body?.inviteId) {
      throw new Error(
        body?.message || body?.error || `Échec de création de l'invitation (HTTP ${response.status}).`
      );
    }

    const invitation: Invitation = {
      id: body.inviteId,
      business_id: params.businessId,
      businessId: params.businessId,
      email: cleanEmail,
      normalizedEmail: cleanEmail,
      name: params.name,
      role: params.role,
      ...(operationalProfile
        ? {
            operational_profile: operationalProfile,
            operationalProfile: operationalProfile
          }
        : {}),
      branchId: params.branchId,
      departmentId: params.departmentId,
      status: "PENDING",
      deliveryStatus: body.deliveryStatus || "CREATED_IN_FIRESTORE",
      deliveryProvider: body.deliveryProvider || "NONE",
      deliveryError: body.deliveryError ?? null,
      senderId: currentUser.uid,
      senderName: actor.name,
      senderRole: actor.role,
      invitedAt: body.invitedAt || new Date().toISOString(),
      expiresAt: body.expiresAt
    };

    // Notify Business Managers & Owners (best-effort)
    await NotificationEngine.send({
      businessId: params.businessId,
      targetRoles: ["OWNER", "MANAGER"],
      type: "HR",
      severity: invitation.deliveryStatus === "FAILED" ? "WARNING" : "INFO",
      title:
        invitation.deliveryStatus === "SENT"
          ? "Invitation Envoyée"
          : "Invitation Créée",
      message:
        invitation.deliveryStatus === "SENT"
          ? `Email d'invitation envoyé à ${invitation.email} pour le rôle ${invitation.role}.`
          : `Invitation créée pour ${invitation.email} (${invitation.role}) — livraison email non confirmée.`,
      module: "INVITATION"
    }).catch(err => console.warn("[InvitationRepository] Notification send error:", err));

    return { invitation };
  },

  /**
   * Revokes an active or pending invitation.
   */
  async revokeInvitation(
    invitationId: string,
    actor: { id: string; name: string; role: string }
  ): Promise<void> {
    const invRef = doc(db, "invitations", invitationId);
    const snap = await getDoc(invRef);
    let bizId = "global";
    let targetEmail = "";

    if (snap.exists()) {
      const data = snap.data() as Invitation;
      bizId = data.business_id || data.businessId || bizId;
      targetEmail = data.email || "";
    }

    await InvitationLifecycleService.cancelInvitation(invitationId, actor);

    // Cryptographic Forensic Log
    const log = await ForensicLogRepository.createAndSignLog({
      business_id: bizId,
      action: "INVITATION_REVOKED",
      actorId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      timestamp: new Date().toISOString(),
      details: JSON.stringify({
        invitationId,
        revokedBy: actor.id,
        actorName: actor.name,
        targetEmail
      })
    });
    await ForensicLogRepository.writeForensicLog(log).catch(err =>
      console.warn("[InvitationRepository] Forensic log write warning:", err)
    );

    if (bizId !== "global") {
      await NotificationEngine.send({
        businessId: bizId,
        targetRoles: ["OWNER", "MANAGER"],
        type: "WARNING",
        severity: "WARNING",
        title: "Invitation Révoquée",
        message: `L'invitation pour ${targetEmail || invitationId} a été révoquée par ${actor.name}.`,
        module: "INVITATION"
      }).catch(err => console.warn("[InvitationRepository] Notification send error:", err));
    }
  },

  /**
   * Resends an invitation via the authenticated server endpoint
   * (rotates token, resets expiry to +7 days, and honestly dispatches email).
   */
  async resendInvitation(
    invitationId: string,
    actor: { id: string; name: string; role: string },
    existing?: Invitation
  ): Promise<Invitation> {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error("AUTH_REQUIRED: Veuillez vous reconnecter pour relancer cette invitation.");
    }

    const idToken = await currentUser.getIdToken();
    const response = await fetch(`/api/invitations/${encodeURIComponent(invitationId)}/resend`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify({
        senderName: actor.name
      })
    });

    const body: any = await response.json().catch(() => null);
    if (!response.ok || !body?.success) {
      throw new Error(
        body?.message || body?.error || `Échec de la relance de l'invitation (HTTP ${response.status}).`
      );
    }

    return {
      ...(existing || ({} as Invitation)),
      id: body.inviteId || invitationId,
      email: body.email || existing?.email || "",
      status: "PENDING",
      deliveryStatus: body.deliveryStatus || "CREATED_IN_FIRESTORE",
      deliveryProvider: body.deliveryProvider || "NONE",
      deliveryError: body.deliveryError ?? null,
      invitedAt: body.invitedAt || new Date().toISOString(),
      expiresAt: body.expiresAt || existing?.expiresAt
    } as Invitation;
  },

  /**
   * Retrieves the official shareable acceptance URL for an active invitation.
   * Authorized server-side for OWNER / MANAGER / ADMIN / SUPER_ADMIN only.
   */
  async getInvitationLink(
    invitationId: string
  ): Promise<{ inviteId: string; acceptUrl: string; expiresAt?: string; status: string }> {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error("AUTH_REQUIRED: Veuillez vous reconnecter pour récupérer ce lien.");
    }

    const idToken = await currentUser.getIdToken();
    const response = await fetch(`/api/invitations/${encodeURIComponent(invitationId)}/link`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${idToken}`
      }
    });

    const body: any = await response.json().catch(() => null);
    if (!response.ok || !body?.success || !body?.acceptUrl) {
      throw new Error(
        body?.message || body?.error || `Impossible de récupérer le lien d'invitation (HTTP ${response.status}).`
      );
    }

    return {
      inviteId: body.inviteId || invitationId,
      acceptUrl: body.acceptUrl,
      expiresAt: body.expiresAt,
      status: body.status
    };
  },
  /**
   * Listens in real time to pending invitations addressed to a specific user's email.
   */
  listenPendingInvitationsByEmail(
    email: string, 
    callback: (invitations: Invitation[]) => void
  ): () => void {
    if (!email || isFirestoreQuotaExhausted()) {
      callback([]);
      return () => {};
    }

    const emailLower = email.toLowerCase().trim();
    let isDisposed = false;
    let fallbackUnsub: (() => void) | null = null;

    const q = query(
      collection(db, "invitations"),
      where("email", "==", emailLower),
      where("status", "in", ["PENDING", "SENT"]),
      limit(50)
    );

    const primaryUnsub = onSnapshot(
      q,
      (snapshot) => {
        if (isDisposed) return;
        const invites = snapshot.docs.map(d => ({ id: d.id, ...d.data() } as Invitation));
        callback(invites);
      },
      (error) => {
        if (isDisposed) return;
        if (isQuotaExceededError(error)) {
          markFirestoreQuotaExceeded();
          console.warn("[InvitationRepository] Quota limit reached; skipping fallback listener.");
          callback([]);
          return;
        }
        console.warn(`[InvitationRepository] Listener error for email ${emailLower}:`, error);
        // Fallback: try querying without status composite filter if index missing (bounded & properly cleaned up)
        const fallbackQ = query(
          collection(db, "invitations"),
          where("email", "==", emailLower),
          limit(50)
        );
        fallbackUnsub = onSnapshot(fallbackQ, (snap) => {
          if (isDisposed) return;
          const filtered = snap.docs
            .map(d => ({ id: d.id, ...d.data() } as Invitation))
            .filter(inv => inv.status === "PENDING" || inv.status === "SENT");
          callback(filtered);
        }, (err2) => {
          if (isQuotaExceededError(err2)) {
            markFirestoreQuotaExceeded();
          }
          console.error("[InvitationRepository] Fallback listener also failed:", err2);
          callback([]);
        });
      }
    );

    return () => {
      isDisposed = true;
      try { primaryUnsub(); } catch {}
      if (fallbackUnsub) {
        try { fallbackUnsub(); } catch {}
        fallbackUnsub = null;
      }
    };
  },

  /**
   * Retrieves pending invitations for an email address.
   */
  async getPendingByEmail(email: string): Promise<Invitation[]> {
    if (!email) return [];
    try {
      const emailLower = email.toLowerCase().trim();
      const q = query(
        collection(db, "invitations"),
        where("email", "==", emailLower)
      );
      const snap = await getDocs(q);
      return snap.docs
        .map(d => ({ id: d.id, ...d.data() } as Invitation))
        .filter(inv => inv.status === "PENDING" || inv.status === "SENT");
    } catch (error) {
      throw handleFirestoreError(error, OperationType.LIST, "invitations");
    }
  },

  /**
   * Client-side invitation acceptance is disabled for security.
   * All invitation acceptances must execute via EnterpriseIdentityOrchestrator -> POST /api/invitations/accept.
   */
  async acceptInvitation(
    _invitationId: string,
    _user: { uid: string; email: string; displayName?: string; name?: string }
  ): Promise<void> {
    throw new Error(
      "CLIENT_INVITATION_ACCEPTANCE_FORBIDDEN: Invitation acceptance must execute through POST /api/invitations/accept."
    );
  },

  /**
   * Client-side invitation rejection is disabled for security.
   * All invitation rejections must execute via EnterpriseIdentityOrchestrator -> POST /api/invitations/reject.
   */
  async rejectInvitation(_invitationId: string, _user: { uid: string; email?: string }): Promise<void> {
    throw new Error(
      "CLIENT_INVITATION_REJECTION_FORBIDDEN: Invitation rejection must execute through POST /api/invitations/reject."
    );
  },

  /**
   * Finds public metadata for an invitation by document ID or token via backend lookup API
   */
  async getByTokenOrCode(code: string): Promise<Invitation | null> {
    if (!code) return null;
    try {
      const trimmed = code.trim();
      const response = await fetch(`/api/invitations/lookup?token=${encodeURIComponent(trimmed)}`);
      if (response.ok) {
        const body = await response.json();
        if (body?.success && body?.invitation) {
          const inv = body.invitation;
          return {
            id: inv.id,
            business_id: inv.businessId,
            businessId: inv.businessId,
            companyName: inv.businessName,
            role: inv.role,
            senderName: inv.senderName,
            status: inv.status,
            expiresAt: inv.expiresAt,
            email: "",
            branchId: "",
            departmentId: "",
            invitedAt: inv.expiresAt || new Date().toISOString()
          } as unknown as Invitation;
        }
      }
      return null;
    } catch (error) {
      console.warn("[InvitationRepository] Public lookup API warning:", error);
      return null;
    }
  }
};
