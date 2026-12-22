import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ShieldCheck,
  ShieldAlert,
  Laptop,
  CheckCircle2,
  XCircle,
  Ban,
  RefreshCw,
  Copy,
  KeyRound,
  AlertTriangle,
  Scan,
  Lock,
  UserCheck,
  History
} from "lucide-react";
import { toast } from "sonner";
import { auth } from "../../lib/firebase";
import { useAuth } from "../../hooks/useAuth";
import { useBusinessContext } from "../../contexts/BusinessContext";
import { SecurityCredentialsManager } from "../auth/SecurityCredentialsManager";
import {
  ClientDelegationPermission,
  ClientDelegationSummary,
  ClientDeviceBinding,
  ClientDeviceScope,
  ClientGovernanceEvent,
  ClientKioskSummary,
  TrustedDeviceClient,
  describeDeviceBindingStatus
} from "../../services/security/TrustedDeviceClient";

const MAX_OPERATIONAL_QUOTA = 2;

const APPROVER_ROLES = new Set(["OWNER", "MANAGER", "SUPER_ADMIN", "SUPERVISOR"]);
const ALL_DELEGATION_PERMISSIONS: { id: ClientDelegationPermission; label: string }[] = [
  { id: "LIST_PENDING", label: "Voir demandes" },
  { id: "APPROVE_DEVICE", label: "Approuver" },
  { id: "REJECT_DEVICE", label: "Refuser" },
  { id: "REVOKE_DEVICE", label: "Révoquer" }
];

export interface DeviceApprovalPanelProps {
  mode?: "admin" | "self";
}

function toneBadgeClass(tone: "emerald" | "amber" | "sky" | "rose" | "slate"): string {
  switch (tone) {
    case "emerald":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "amber":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "sky":
      return "bg-sky-500/15 text-sky-300 border-sky-500/30";
    case "rose":
      return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    default:
      return "bg-slate-800 text-slate-300 border-slate-700";
  }
}

export const DeviceApprovalPanel: React.FC<DeviceApprovalPanelProps> = ({ mode = "admin" }) => {
  const { user, identity } = useAuth();
  const { currentBusiness, branches } = useBusinessContext();

  const isAdminView = mode === "admin";
  const role = String(identity?.role || "").trim().toUpperCase();
  const isOwner = role === "OWNER";
  const canManageApprovals = isAdminView && APPROVER_ROLES.has(role);
  const canManageKiosks = isAdminView && (role === "OWNER" || role === "MANAGER" || role === "SUPER_ADMIN");
  const canManageDelegations = isAdminView && (role === "OWNER" || role === "SUPER_ADMIN");
  const canViewDelegations = isAdminView && (role === "OWNER" || role === "AUDITOR" || role === "SUPER_ADMIN");
  const canViewHistory =
    isAdminView && (role === "OWNER" || role === "AUDITOR" || role === "MANAGER" || role === "SUPER_ADMIN");

  const [myDevices, setMyDevices] = useState<ClientDeviceBinding[]>([]);
  const [pendingDevices, setPendingDevices] = useState<ClientDeviceBinding[]>([]);
  const [kiosks, setKiosks] = useState<ClientKioskSummary[]>([]);
  const [delegations, setDelegations] = useState<ClientDelegationSummary[]>([]);
  const [historyEvents, setHistoryEvents] = useState<ClientGovernanceEvent[]>([]);
  const [currentBinding, setCurrentBinding] = useState<ClientDeviceBinding | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [decisionReason, setDecisionReason] = useState("");

  // Delegation creation state
  const [delegateUid, setDelegateUid] = useState("");
  const [delegateBranchId, setDelegateBranchId] = useState("");
  const [delegateDays, setDelegateDays] = useState("7");
  const [delegatePermissions, setDelegatePermissions] = useState<ClientDelegationPermission[]>([
    "LIST_PENDING",
    "APPROVE_DEVICE",
    "REJECT_DEVICE"
  ]);

  // Reauthentication prompt state (for email/password accounts when server returns REAUTH_REQUIRED)
  const [reauthPassword, setReauthPassword] = useState("");
  const [showReauthPrompt, setShowReauthPrompt] = useState(false);

  // Kiosk enrollment form & one-time secret display (NEVER persisted to storage)
  const [kioskLabel, setKioskLabel] = useState("");
  const [kioskBranchId, setKioskBranchId] = useState("");
  const [oneTimeKioskSecret, setOneTimeKioskSecret] = useState<{ kioskId: string; secret: string } | null>(null);
  const [showCredentialsBox, setShowCredentialsBox] = useState(false);

  const activeOperationalCount = useMemo(
    () => myDevices.filter((d) => d.status === "APPROVED" && d.scope === "OPERATIONAL").length,
    [myDevices]
  );

  const currentDisplay = describeDeviceBindingStatus(currentBinding);

  useEffect(() => {
    if (!kioskBranchId && branches && branches.length > 0) {
      setKioskBranchId(branches[0].id);
    }
  }, [branches, kioskBranchId]);

  const loadAll = useCallback(async () => {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setErrorBanner(null);

    try {
      // Idempotently ensure current browser has a server binding (HttpOnly cookie only)
      const regRes = await TrustedDeviceClient.register(firebaseUser, { force: true });
      if (regRes.ok && regRes.data?.binding) {
        setCurrentBinding(regRes.data.binding);
      }

      const mineRes = await TrustedDeviceClient.listMine(firebaseUser);
      if (mineRes.ok && mineRes.data?.devices) {
        setMyDevices(mineRes.data.devices);
        if (!regRes.ok && mineRes.data.devices.length === 1) {
          setCurrentBinding(mineRes.data.devices[0]);
        }
      } else if (!mineRes.ok) {
        setErrorBanner(mineRes.message || "Impossible de charger vos appareils.");
      }

      if (canManageApprovals) {
        const pendRes = await TrustedDeviceClient.listPending(firebaseUser, currentBusiness?.id);
        if (pendRes.ok && pendRes.data?.devices) {
          setPendingDevices(pendRes.data.devices);
        } else if (pendRes.httpStatus === 403) {
          // Server remains authoritative — hide approval queue if not delegated/authorized
          setPendingDevices([]);
        }
      } else {
        setPendingDevices([]);
      }

      if (canManageKiosks) {
        const kRes = await TrustedDeviceClient.listKiosks(firebaseUser, currentBusiness?.id);
        if (kRes.ok && kRes.data?.kiosks) {
          setKiosks(kRes.data.kiosks);
        }
      }

      if (canViewDelegations) {
        const dRes = await TrustedDeviceClient.listDelegations(firebaseUser, currentBusiness?.id);
        if (dRes.ok && dRes.data?.delegations) {
          setDelegations(dRes.data.delegations);
        } else if (dRes.httpStatus === 403) {
          setDelegations([]);
        }
      } else {
        setDelegations([]);
      }

      if (canViewHistory) {
        const hRes = await TrustedDeviceClient.listGovernanceHistory(firebaseUser, currentBusiness?.id, 30);
        if (hRes.ok && hRes.data?.events) {
          setHistoryEvents(hRes.data.events);
        } else if (hRes.httpStatus === 403) {
          setHistoryEvents([]);
        }
      } else {
        setHistoryEvents([]);
      }
    } finally {
      setLoading(false);
    }
  }, [canManageApprovals, canManageKiosks, canViewDelegations, canViewHistory, currentBusiness?.id]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, user?.uid]);

  /** Runs a critical action with genuine Firebase reauthentication when needed. */
  const runWithFreshReauth = useCallback(
    async <T,>(
      actionKey: string,
      fn: () => Promise<{ ok: boolean; httpStatus: number; code?: string; message?: string; data?: T }>
    ) => {
      const firebaseUser = auth.currentUser;
      if (!firebaseUser) return null;

      setBusyAction(actionKey);
      setErrorBanner(null);

      try {
        // Attempt real Firebase reauth first (Google popup or password if already typed)
        const providerIds = (firebaseUser.providerData || []).map((p) => p.providerId);
        if (reauthPassword || providerIds.includes("google.com")) {
          const reauthRes = await TrustedDeviceClient.reauthenticateFresh(
            firebaseUser,
            reauthPassword || undefined
          );
          if (!reauthRes.ok) {
            setShowReauthPrompt(true);
            setErrorBanner(
              "message" in reauthRes
                ? reauthRes.message
                : "Échec de la réauthentification Firebase."
            );
            return null;
          }
          setReauthPassword("");
          setShowReauthPrompt(false);
        }

        const res = await fn();
        if (!res.ok) {
          if (res.code === "REAUTH_REQUIRED") {
            setShowReauthPrompt(true);
            setErrorBanner(
              "Réauthentification fraîche requise (auth_time > 5 min). Confirmez votre identité puis réessayez."
            );
          } else if (res.code === "DEVICE_LIMIT_EXCEEDED") {
            setErrorBanner(
              `Quota atteint : maximum ${MAX_OPERATIONAL_QUOTA} appareils opérationnels approuvés par utilisateur. Révoquez-en un d'abord.`
            );
          } else if (res.code === "SESSION_EXPIRED" || res.code === "SESSION_REVOKED") {
            setErrorBanner("Votre session unique a expiré. Reconnectez-vous avant de continuer.");
          } else if (res.code === "MAKER_CHECKER_VIOLATION") {
            setErrorBanner("Auto-approbation interdite : un autre approbateur autorisé doit valider cet appareil.");
          } else if (res.code === "BOOTSTRAP_ALREADY_CONSUMED") {
            setErrorBanner("L'activation bootstrap du premier appareil OWNER a déjà été utilisée pour cette entreprise.");
          } else {
            setErrorBanner(res.message || `Action refusée (${res.code || "ERREUR"}).`);
          }
          return null;
        }
        return res.data ?? null;
      } finally {
        setBusyAction(null);
      }
    },
    [reauthPassword]
  );

  const handleOwnerBootstrap = async () => {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) return;
    const data = await runWithFreshReauth("bootstrap", () =>
      TrustedDeviceClient.register(firebaseUser, {
        bootstrapOwnerDevice: true,
        force: true,
        forceRefreshToken: true
      })
    );
    if (data) {
      toast.success("Premier appareil opérationnel OWNER activé.");
      await loadAll();
    }
  };

  const handleDecision = async (
    bindingId: string,
    action: "approve" | "reject" | "revoke",
    scope: ClientDeviceScope = "OPERATIONAL"
  ) => {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) return;
    const reason = decisionReason.trim() || undefined;
    const data = await runWithFreshReauth(`${action}_${bindingId}`, () =>
      action === "approve"
        ? TrustedDeviceClient.approve(firebaseUser, bindingId, scope)
        : action === "reject"
          ? TrustedDeviceClient.reject(
              firebaseUser,
              bindingId,
              reason || "Refusé depuis le Centre de Sécurité"
            )
          : TrustedDeviceClient.revoke(
              firebaseUser,
              bindingId,
              reason || "Révoqué depuis le Centre de Sécurité"
            )
    );
    if (data) {
      setDecisionReason("");
      toast.success(
        action === "approve"
          ? "Appareil approuvé."
          : action === "reject"
            ? "Demande refusée."
            : "Appareil révoqué immédiatement."
      );
      await loadAll();
    }
  };

  const toggleDelegationPermission = (perm: ClientDelegationPermission) => {
    setDelegatePermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
  };

  const handleGrantDelegation = async (e: React.FormEvent) => {
    e.preventDefault();
    const firebaseUser = auth.currentUser;
    if (!firebaseUser || !delegateUid.trim()) {
      setErrorBanner("Saisissez l'UID du délégataire.");
      return;
    }
    if (delegatePermissions.length === 0) {
      setErrorBanner("Sélectionnez au moins une permission de délégation.");
      return;
    }
    const days = Math.min(Math.max(1, Number(delegateDays || 7)), 30);
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    const data = await runWithFreshReauth("grant_delegation", () =>
      TrustedDeviceClient.grantDelegation(firebaseUser, {
        delegateUid: delegateUid.trim(),
        branchId: delegateBranchId.trim() || null,
        expiresAt,
        permissions: delegatePermissions,
        businessId: currentBusiness?.id
      })
    );
    if (data) {
      setDelegateUid("");
      toast.success("Délégation créée.");
      await loadAll();
    }
  };

  const handleRevokeDelegation = async (targetUid: string) => {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) return;
    const data = await runWithFreshReauth(`revoke_del_${targetUid}`, () =>
      TrustedDeviceClient.revokeDelegation(firebaseUser, targetUid, {
        businessId: currentBusiness?.id,
        reason: decisionReason.trim() || "Révoquée depuis le Centre de Sécurité"
      })
    );
    if (data) {
      setDecisionReason("");
      toast.success("Délégation révoquée immédiatement.");
      await loadAll();
    }
  };

  const handleEnrollKiosk = async (e: React.FormEvent) => {
    e.preventDefault();
    const firebaseUser = auth.currentUser;
    if (!firebaseUser || !kioskBranchId.trim()) {
      setErrorBanner("Sélectionnez une succursale avant d'enrôler une borne.");
      return;
    }
    const data = await runWithFreshReauth("enroll_kiosk", () =>
      TrustedDeviceClient.enrollKiosk(firebaseUser, {
        branchId: kioskBranchId.trim(),
        label: kioskLabel.trim() || "Borne Pointage",
        businessId: currentBusiness?.id
      })
    );
    if (data?.kiosk && data?.kioskSecret) {
      // Displayed ONCE in ephemeral React state; never stored in localStorage/sessionStorage
      setOneTimeKioskSecret({ kioskId: data.kiosk.kioskId, secret: data.kioskSecret });
      setKioskLabel("");
      toast.success("Borne kiosque enrôlée. Copiez le credential affiché une seule fois.");
      await loadAll();
    }
  };

  const handleRevokeKiosk = async (kioskId: string) => {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) return;
    const data = await runWithFreshReauth(`revoke_kiosk_${kioskId}`, () =>
      TrustedDeviceClient.revokeKiosk(firebaseUser, kioskId)
    );
    if (data) {
      toast.success("Borne kiosque révoquée immédiatement.");
      await loadAll();
    }
  };

  const handleCopyOneTimeSecret = async () => {
    if (!oneTimeKioskSecret) return;
    try {
      await navigator.clipboard.writeText(oneTimeKioskSecret.secret);
      toast.success("Credential copié dans le presse-papiers.");
    } catch {
      toast.error("Impossible de copier automatiquement. Sélectionnez le texte manuellement.");
    }
  };

  return (
    <div className="space-y-6" id="ftds-device-approval-panel">
      {/* Header + Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="text-sm font-bold text-slate-100 uppercase tracking-wide flex items-center gap-2">
            <Laptop className="w-4 h-4 text-cyan-400" />
            Appareils de confiance & Bornes Kiosque
          </h4>
          <p className="text-xs text-slate-400 mt-0.5">
            Quota opérationnel :{" "}
            <strong className="text-slate-200 font-mono">
              {activeOperationalCount} / {MAX_OPERATIONAL_QUOTA}
            </strong>{" "}
            appareils approuvés pour votre compte dans cette entreprise.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowCredentialsBox((v) => !v)}
            className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-[11px] font-bold text-slate-200 flex items-center gap-1.5"
          >
            <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
            Identifiants
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-[11px] font-bold text-slate-200 flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            Actualiser
          </button>
        </div>
      </div>

      {/* Error / Reauth banner */}
      {errorBanner && (
        <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <span>{errorBanner}</span>
        </div>
      )}

      {showReauthPrompt && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2.5">
          <p className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5" />
            Réauthentification fraîche requise (fenêtre serveur : 5 minutes)
          </p>
          <p className="text-[11px] text-amber-100/80">
            Si votre compte utilise Email/Mot de passe, saisissez votre mot de passe puis relancez l'action. Pour Google, la fenêtre de confirmation s'ouvrira automatiquement.
          </p>
          <input
            type="password"
            value={reauthPassword}
            onChange={(e) => setReauthPassword(e.target.value)}
            placeholder="Mot de passe actuel (comptes email uniquement)"
            className="w-full max-w-sm px-3 py-2 rounded-lg bg-slate-950 border border-amber-500/40 text-xs text-slate-100"
            autoComplete="current-password"
          />
        </div>
      )}

      {showCredentialsBox && (
        <div className="glass rounded-2xl p-4 border border-slate-800">
          <SecurityCredentialsManager variant="compact" />
        </div>
      )}

      {/* Current Browser Device Card */}
      <div className="glass rounded-2xl p-5 border border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {currentDisplay.tone === "emerald" ? (
              <ShieldCheck className="w-6 h-6 text-emerald-400" />
            ) : (
              <ShieldAlert className="w-6 h-6 text-amber-400" />
            )}
            <div>
              <p className="text-xs font-bold uppercase text-slate-300">Cet appareil</p>
              <p className="text-sm font-semibold text-slate-100">
                {currentBinding?.label || "Navigateur actuel"}
              </p>
            </div>
          </div>
          <span className={`px-2.5 py-1 rounded-full border text-[10px] font-bold uppercase ${toneBadgeClass(currentDisplay.tone)}`}>
            {currentDisplay.label}
          </span>
        </div>
        <p className="text-xs text-slate-400">{currentDisplay.detail}</p>
        <p className="text-[10px] font-mono text-slate-500">
          Jeton matériel protégé par cookie HttpOnly serveur — aucun secret stocké dans le navigateur.
        </p>

        {/* First OWNER bootstrap action (server strictly enforces single atomic use + fresh auth_time) */}
        {isOwner && activeOperationalCount === 0 && currentBinding?.status !== "APPROVED" && (
          <button
            type="button"
            disabled={busyAction === "bootstrap"}
            onClick={() => void handleOwnerBootstrap()}
            className="px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50"
          >
            <ShieldCheck className="w-4 h-4" />
            {busyAction === "bootstrap"
              ? "Activation en cours..."
              : "Activer mon premier appareil OWNER (bootstrap unique)"}
          </button>
        )}
      </div>

      {/* My Devices List */}
      <div className="glass rounded-2xl p-5 border border-slate-800 space-y-3">
        <h5 className="text-xs font-bold uppercase text-slate-200 tracking-wider">
          Mes appareils associés ({myDevices.length})
        </h5>
        {myDevices.length === 0 ? (
          <p className="text-xs text-slate-500">Aucun appareil enregistré pour votre compte.</p>
        ) : (
          <div className="divide-y divide-slate-800/80">
            {myDevices.map((dev) => {
              const info = describeDeviceBindingStatus(dev);
              return (
                <div key={dev.bindingId} className="py-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-slate-100">{dev.label}</span>
                      <span className={`px-2 py-0.5 rounded-full border text-[9px] font-bold uppercase ${toneBadgeClass(info.tone)}`}>
                        {info.label}
                      </span>
                      {dev.bootstrap && (
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-cyan-500/10 text-cyan-300 border border-cyan-500/30">
                          BOOTSTRAP
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] font-mono text-slate-500 mt-0.5">
                      {dev.branchId ? `Succursale : ${dev.branchId} • ` : ""}
                      Demandé le {new Date(dev.requestedAt).toLocaleString("fr-FR")}
                    </p>
                  </div>
                  {dev.status !== "REVOKED" && (
                    <button
                      type="button"
                      disabled={busyAction === `revoke_${dev.bindingId}`}
                      onClick={() => void handleDecision(dev.bindingId, "revoke")}
                      className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 text-[10px] font-bold flex items-center gap-1 disabled:opacity-50"
                    >
                      <Ban className="w-3 h-3" />
                      Révoquer
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Pending Approvals Queue (approvers only — server stays authoritative) */}
      {canManageApprovals && (
        <div className="glass rounded-2xl p-5 border border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h5 className="text-xs font-bold uppercase text-slate-200 tracking-wider">
              Demandes d'appareils en attente ({pendingDevices.length})
            </h5>
            <input
              type="text"
              value={decisionReason}
              onChange={(e) => setDecisionReason(e.target.value)}
              placeholder="Motif optionnel (refus / révocation)"
              className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-100 w-64 max-w-full"
            />
          </div>
          {pendingDevices.length === 0 ? (
            <p className="text-xs text-slate-500">Aucune demande d'appareil en attente.</p>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {pendingDevices.map((req) => {
                const isSelf = req.uid === user?.uid;
                return (
                  <div key={req.bindingId} className="py-3 flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-100">{req.label}</p>
                      <p className="text-[10px] font-mono text-slate-400">
                        UID : {req.uid} • Succursale : {req.branchId || "N/A"} • Portée demandée : {req.scope}
                      </p>
                      <p className="text-[10px] font-mono text-slate-500">
                        Demandé le {new Date(req.requestedAt).toLocaleString("fr-FR")}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {isSelf ? (
                        <span className="text-[10px] font-mono text-amber-300">
                          Auto-approbation interdite (Maker-Checker)
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleDecision(req.bindingId, "approve", "OPERATIONAL")}
                            className="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-300 text-[10px] font-bold flex items-center gap-1 disabled:opacity-50"
                          >
                            <CheckCircle2 className="w-3 h-3" />
                            Approuver (Opér.)
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleDecision(req.bindingId, "approve", "PERSONAL_ONLY")}
                            className="px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-[10px] font-bold disabled:opacity-50"
                          >
                            Personnel seul
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleDecision(req.bindingId, "reject")}
                            className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 text-[10px] font-bold flex items-center gap-1 disabled:opacity-50"
                          >
                            <XCircle className="w-3 h-3" />
                            Refuser
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Kiosk Management (OWNER / MANAGER / SUPER_ADMIN only) */}
      {canManageKiosks && (
        <div className="glass rounded-2xl p-5 border border-slate-800 space-y-4">
          <div>
            <h5 className="text-xs font-bold uppercase text-slate-200 tracking-wider flex items-center gap-2">
              <Scan className="w-4 h-4 text-cyan-400" />
              Bornes Kiosque Enrôlées ({kiosks.length})
            </h5>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Chaque borne physique dispose d'un credential unique révocable immédiatement.
            </p>
          </div>

          {oneTimeKioskSecret && (
            <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/40 space-y-2">
              <p className="text-xs font-bold text-amber-200">
                Credential unique affiché UNE SEULE FOIS ({oneTimeKioskSecret.kioskId})
              </p>
              <p className="text-[11px] text-amber-100/80">
                Conservez ce secret en lieu sûr. Il ne sera plus jamais réaffiché et n'est pas stocké dans le navigateur.
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-amber-500/30 text-[11px] font-mono text-amber-200 break-all">
                  {oneTimeKioskSecret.secret}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyOneTimeSecret()}
                  className="px-3 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold flex items-center gap-1"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copier
                </button>
              </div>
              <button
                type="button"
                onClick={() => setOneTimeKioskSecret(null)}
                className="text-[10px] font-bold text-amber-300 underline"
              >
                J'ai conservé le credential — masquer définitivement
              </button>
            </div>
          )}

          <form onSubmit={(e) => void handleEnrollKiosk(e)} className="flex flex-wrap gap-2 items-end">
            <div className="flex-1 min-w-[180px]">
              <label className="text-[10px] font-bold uppercase text-slate-400 block mb-1">Nom de la borne</label>
              <input
                type="text"
                value={kioskLabel}
                onChange={(e) => setKioskLabel(e.target.value)}
                placeholder="Ex: Hall Accueil"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100"
              />
            </div>
            <div className="min-w-[160px]">
              <label className="text-[10px] font-bold uppercase text-slate-400 block mb-1">Succursale</label>
              <select
                value={kioskBranchId}
                onChange={(e) => setKioskBranchId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100"
              >
                <option value="">Sélectionner...</option>
                {(branches || []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              disabled={busyAction === "enroll_kiosk" || !kioskBranchId}
              className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs disabled:opacity-50"
            >
              Enrôler cette borne
            </button>
          </form>

          {kiosks.length === 0 ? (
            <p className="text-xs text-slate-500">Aucune borne enrôlée pour cette entreprise.</p>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {kiosks.map((k) => (
                <div key={k.kioskId} className="py-3 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-slate-100">{k.label}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full border text-[9px] font-bold uppercase ${
                          k.status === "ACTIVE" ? toneBadgeClass("emerald") : toneBadgeClass("rose")
                        }`}
                      >
                        {k.status}
                      </span>
                    </div>
                    <p className="text-[10px] font-mono text-slate-500">
                      {k.kioskId} • Succursale : {k.branch_id}
                    </p>
                  </div>
                  {k.status === "ACTIVE" && (
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleRevokeKiosk(k.kioskId)}
                      className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 text-[10px] font-bold flex items-center gap-1 disabled:opacity-50"
                    >
                      <Ban className="w-3 h-3" />
                      Révoquer
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Delegations Management (OWNER / AUDITOR / SUPER_ADMIN only) */}
      {canViewDelegations && (
        <div className="glass rounded-2xl p-5 border border-slate-800 space-y-4">
          <div>
            <h5 className="text-xs font-bold uppercase text-slate-200 tracking-wider flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-cyan-400" />
              Délégations d'approbation ({delegations.length})
            </h5>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Délégations temporaires, limitées par succursale et permissions, révocables immédiatement.
            </p>
          </div>

          {canManageDelegations && (
            <form onSubmit={(e) => void handleGrantDelegation(e)} className="space-y-3 p-3.5 rounded-xl bg-slate-950/60 border border-slate-800">
              <div className="flex flex-wrap gap-2 items-end">
                <div className="flex-1 min-w-[180px]">
                  <label className="text-[10px] font-bold uppercase text-slate-400 block mb-1">UID Délégataire</label>
                  <input
                    type="text"
                    value={delegateUid}
                    onChange={(e) => setDelegateUid(e.target.value)}
                    placeholder="UID utilisateur autorisé"
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100"
                  />
                </div>
                <div className="min-w-[160px]">
                  <label className="text-[10px] font-bold uppercase text-slate-400 block mb-1">Succursale (optionnel)</label>
                  <select
                    value={delegateBranchId}
                    onChange={(e) => setDelegateBranchId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100"
                  >
                    <option value="">Toutes les succursales</option>
                    {(branches || []).map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="w-24">
                  <label className="text-[10px] font-bold uppercase text-slate-400 block mb-1">Durée (j)</label>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    value={delegateDays}
                    onChange={(e) => setDelegateDays(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-100"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busyAction === "grant_delegation" || !delegateUid.trim()}
                  className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs disabled:opacity-50"
                >
                  Accorder
                </button>
              </div>
              <div className="flex flex-wrap gap-3">
                {ALL_DELEGATION_PERMISSIONS.map((perm) => (
                  <label key={perm.id} className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={delegatePermissions.includes(perm.id)}
                      onChange={() => toggleDelegationPermission(perm.id)}
                      className="rounded border-slate-600 bg-slate-900"
                    />
                    {perm.label}
                  </label>
                ))}
              </div>
            </form>
          )}

          {delegations.length === 0 ? (
            <p className="text-xs text-slate-500">Aucune délégation enregistrée pour cette entreprise.</p>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {delegations.map((del) => {
                const tone =
                  del.effectiveStatus === "ACTIVE"
                    ? "emerald"
                    : del.effectiveStatus === "SCHEDULED"
                      ? "sky"
                      : "rose";
                return (
                  <div key={del.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-mono font-bold text-slate-100">{del.delegateUid}</span>
                        <span className={`px-2 py-0.5 rounded-full border text-[9px] font-bold uppercase ${toneBadgeClass(tone)}`}>
                          {del.effectiveStatus}
                        </span>
                      </div>
                      <p className="text-[10px] font-mono text-slate-500 mt-0.5">
                        Succursale : {del.branchId || "Toutes"} • Expire le {new Date(del.expiresAt).toLocaleString("fr-FR")} •
                        {" "}Permissions : {(del.permissions || ["ALL"]).join(", ")}
                      </p>
                    </div>
                    {canManageDelegations && del.status === "ACTIVE" && (
                      <button
                        type="button"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleRevokeDelegation(del.delegateUid)}
                        className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 text-[10px] font-bold flex items-center gap-1 disabled:opacity-50"
                      >
                        <Ban className="w-3 h-3" />
                        Révoquer
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Governance Decision History (real forensic_logs) */}
      {canViewHistory && (
        <div className="glass rounded-2xl p-5 border border-slate-800 space-y-3">
          <h5 className="text-xs font-bold uppercase text-slate-200 tracking-wider flex items-center gap-2">
            <History className="w-4 h-4 text-cyan-400" />
            Historique des décisions de gouvernance ({historyEvents.length})
          </h5>
          {historyEvents.length === 0 ? (
            <p className="text-xs text-slate-500">Aucun événement de gouvernance enregistré.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-[10px] uppercase text-slate-500 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-3">Date</th>
                    <th className="py-2 pr-3">Action</th>
                    <th className="py-2 pr-3">Acteur</th>
                    <th className="py-2 pr-3">Agence</th>
                    <th className="py-2 pr-3">Cible</th>
                    <th className="py-2 pr-3">Motif</th>
                    <th className="py-2 pr-3">Corrélation</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono">
                  {historyEvents.map((ev) => (
                    <tr key={ev.id} className="text-slate-300">
                      <td className="py-2 pr-3 whitespace-nowrap text-slate-400">
                        {ev.timestamp ? new Date(ev.timestamp).toLocaleString("fr-FR") : "—"}
                      </td>
                      <td className="py-2 pr-3 text-cyan-300">{ev.action}</td>
                      <td className="py-2 pr-3">
                        {ev.actorId} <span className="text-slate-500">({ev.actorRole})</span>
                      </td>
                      <td className="py-2 pr-3 text-slate-400">{ev.branch_id || "—"}</td>
                      <td className="py-2 pr-3 text-slate-400 max-w-[180px] truncate">{ev.targetId}</td>
                      <td className="py-2 pr-3 text-slate-400">{ev.reason || "—"}</td>
                      <td className="py-2 pr-3 text-slate-500">{ev.correlationId || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
