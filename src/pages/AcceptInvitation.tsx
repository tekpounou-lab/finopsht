import React, { useState, useEffect, useCallback } from 'react';
import { motion } from 'motion/react';
import { Mail, CheckCircle, LogOut, XCircle, AlertTriangle, RefreshCw, Loader2, ArrowLeft, ShieldAlert } from 'lucide-react';
import { useIdentity } from '../modules/identity/IdentityContext';
import { useI18n } from '../i18n';
import { auth } from '../lib/firebase';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { UniqueSessionClient } from '../services/security/UniqueSessionClient';
import { clearPendingInviteReturn } from '../utils/invitationRedirect';

type TokenLookupState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'valid';
      invite: {
        id: string;
        businessId: string;
        businessName: string;
        role: string;
        senderName: string;
        status: string;
        expiresAt?: string;
      };
    }
  | { kind: 'expired'; message: string }
  | { kind: 'revoked'; message: string }
  | { kind: 'accepted'; message: string }
  | { kind: 'invalid_or_replaced'; message: string }
  | { kind: 'wrong_email'; message: string }
  | { kind: 'error'; message: string };

export default function AcceptInvitation() {
  const { identity, acceptInvitation, rejectInvitation } = useIdentity();
  const { language } = useI18n();
  const [searchParams] = useSearchParams();
  const urlToken = (searchParams.get('token') || '').trim();
  const hasExplicitToken = urlToken.length > 0;

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [businessName, setBusinessName] = useState<string | null>(null);
  const [lookupState, setLookupState] = useState<TokenLookupState>(
    hasExplicitToken ? { kind: 'loading' } : { kind: 'idle' }
  );
  const [lookupNonce, setLookupNonce] = useState(0);
  const navigate = useNavigate();

  // Clear temporary login-return token as soon as the user lands on the target invitation URL
  useEffect(() => {
    if (hasExplicitToken) {
      clearPendingInviteReturn();
    }
  }, [hasExplicitToken, urlToken]);

  // Explicit token mode: resolve STRICTLY via `/api/invitations/lookup?token=...`
  // Never fall back to email-based `identity.invitation`.
  useEffect(() => {
    if (!hasExplicitToken) {
      setLookupState({ kind: 'idle' });
      return;
    }

    let active = true;
    const controller = new AbortController();
    setLookupState({ kind: 'loading' });
    setErrorMsg(null);

    const lookupByToken = async () => {
      try {
        const res = await fetch(
          `/api/invitations/lookup?token=${encodeURIComponent(urlToken)}`,
          { signal: controller.signal }
        );
        const body = await res.json().catch(() => null);
        if (!active) return;

        if (res.ok && body?.success && body?.invitation) {
          setLookupState({
            kind: 'valid',
            invite: body.invitation
          });
          return;
        }

        const errCode = String(body?.error || body?.code || '').toUpperCase();
        const statusFromBody = String(body?.invitation?.status || '').toUpperCase();

        if (res.status === 410 || errCode === 'INVITATION_EXPIRED') {
          setLookupState({
            kind: 'expired',
            message:
              language === 'fr'
                ? 'Ce lien d’invitation a expiré. Demandez un nouveau lien à votre administrateur.'
                : 'This invitation link has expired. Please ask your administrator for a new link.'
          });
          return;
        }

        if (res.status === 409) {
          if (statusFromBody === 'REVOKED' || errCode === 'INVITATION_REVOKED') {
            setLookupState({
              kind: 'revoked',
              message:
                language === 'fr'
                  ? 'Cette invitation a été révoquée par un administrateur.'
                  : 'This invitation has been revoked by an administrator.'
            });
            return;
          }
          if (statusFromBody === 'ACCEPTED' || errCode === 'INVITATION_ALREADY_ACCEPTED') {
            setLookupState({
              kind: 'accepted',
              message:
                language === 'fr'
                  ? 'Cette invitation a déjà été acceptée.'
                  : 'This invitation has already been accepted.'
            });
            return;
          }
          setLookupState({
            kind: 'revoked',
            message:
              body?.message ||
              (language === 'fr'
                ? 'Cette invitation n’est plus disponible.'
                : 'This invitation is no longer available.')
          });
          return;
        }

        if (res.status === 404 || res.status === 400 || errCode === 'INVITATION_NOT_FOUND') {
          setLookupState({
            kind: 'invalid_or_replaced',
            message:
              language === 'fr'
                ? 'Ce lien d’invitation est invalide ou a été remplacé après un renvoi. Utilisez uniquement le dernier lien reçu.'
                : 'This invitation link is invalid or has been replaced after a resend. Please use the latest link.'
          });
          return;
        }

        setLookupState({
          kind: 'error',
          message:
            body?.message ||
            (language === 'fr'
              ? 'Impossible de vérifier ce lien d’invitation pour le moment.'
              : 'Unable to verify this invitation link right now.')
        });
      } catch (err: any) {
        if (!active || err?.name === 'AbortError') return;
        setLookupState({
          kind: 'error',
          message:
            language === 'fr'
              ? 'Erreur réseau lors de la vérification du lien d’invitation.'
              : 'Network error while verifying this invitation link.'
        });
      }
    };

    lookupByToken();

    return () => {
      active = false;
      controller.abort();
    };
  }, [hasExplicitToken, urlToken, language, lookupNonce]);

  // Legacy in-app mode (no `?token=` in URL): keep existing IdentityContext resolution
  const invitation = hasExplicitToken ? null : identity?.invitation;
  const legacyTargetBusinessId = invitation?.business_id || (invitation as any)?.businessId || '';
  const legacyInvitationId = invitation?.id || '';
  const legacyCachedBusinessName =
    identity?.business?.name ||
    invitation?.business_name ||
    (invitation as any)?.businessName ||
    (invitation as any)?.companyName ||
    null;

  useEffect(() => {
    if (hasExplicitToken) return;
    if (legacyCachedBusinessName) {
      setBusinessName(legacyCachedBusinessName);
      return;
    }
    if (!legacyInvitationId) return;

    let active = true;
    const controller = new AbortController();
    const fetchBusinessName = async () => {
      try {
        const res = await fetch(
          `/api/invitations/lookup?token=${encodeURIComponent(legacyInvitationId)}`,
          { signal: controller.signal }
        );
        if (!res.ok) return;
        const body = await res.json().catch(() => null);
        const resolvedName = body?.invitation?.businessName;
        if (resolvedName && active) {
          setBusinessName(resolvedName);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('[AcceptInvitation] Business name lookup skipped:', err?.message || err);
        }
      }
    };

    fetchBusinessName();

    return () => {
      active = false;
      controller.abort();
    };
  }, [hasExplicitToken, legacyInvitationId, legacyCachedBusinessName]);

  const mapAcceptErrorToState = useCallback((errMessage: string) => {
    const upper = errMessage.toUpperCase();
    if (upper.includes('INVITATION_TOKEN_INVALID') || upper.includes('INVALID_INVITATION_TOKEN')) {
      setLookupState({
        kind: 'invalid_or_replaced',
        message:
          language === 'fr'
            ? 'Ce lien d’invitation est invalide ou a été remplacé après un renvoi. Utilisez uniquement le dernier lien reçu.'
            : 'This invitation link is invalid or has been replaced after a resend.'
      });
      return true;
    }
    if (upper.includes('INVITATION_EXPIRED')) {
      setLookupState({
        kind: 'expired',
        message:
          language === 'fr'
            ? 'Ce lien d’invitation a expiré. Demandez un nouveau lien à votre administrateur.'
            : 'This invitation link has expired.'
      });
      return true;
    }
    if (upper.includes('INVITATION_REVOKED')) {
      setLookupState({
        kind: 'revoked',
        message:
          language === 'fr'
            ? 'Cette invitation a été révoquée par un administrateur.'
            : 'This invitation has been revoked.'
      });
      return true;
    }
    if (upper.includes('INVITATION_RECIPIENT_MISMATCH')) {
      setLookupState({
        kind: 'wrong_email',
        message:
          language === 'fr'
            ? 'L’adresse email du compte actuellement connecté ne correspond pas au destinataire de cette invitation. Déconnectez-vous puis reconnectez-vous avec l’adresse email invitée vérifiée.'
            : 'Your signed-in email address does not match the recipient of this invitation. Please sign out and sign in with the invited verified email.'
      });
      return true;
    }
    return false;
  }, [language]);

  const handleAccept = async () => {
    if (loading) return;
    if (!hasExplicitToken) {
      if (!invitation) return;
      setLoading(true);
      setErrorMsg(null);
      try {
        await acceptInvitation(invitation.id);
        toast.success(language === "fr" ? "Invitation acceptée !" : "Invitation accepted!");
        navigate("/dashboard");
      } catch (e: any) {
        const msg = e?.message || (language === "fr" ? "Erreur lors de l'acceptation." : "Failed to accept invitation.");
        setErrorMsg(msg);
        toast.error(msg);
        setLoading(false);
      }
      return;
    }

    if (lookupState.kind !== 'valid') return;
    setLoading(true);
    setErrorMsg(null);
    try {
      await acceptInvitation(lookupState.invite.id, { token: urlToken });
      clearPendingInviteReturn();
      toast.success(language === "fr" ? "Invitation acceptée !" : "Invitation accepted!");
      navigate("/dashboard");
    } catch (e: any) {
      const msg = e?.message || (language === "fr" ? "Erreur lors de l'acceptation." : "Failed to accept invitation.");
      if (!mapAcceptErrorToState(msg)) {
        setErrorMsg(msg);
      }
      toast.error(msg);
      setLoading(false);
    }
  };

  const handleReject = async () => {
    const targetInviteId = hasExplicitToken
      ? lookupState.kind === 'valid'
        ? lookupState.invite.id
        : ''
      : invitation?.id || '';
    if (!targetInviteId || loading) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      await rejectInvitation(targetInviteId);
      toast.success(language === "fr" ? "Invitation refusée." : "Invitation rejected.");
      navigate("/onboarding");
    } catch (e: any) {
      const msg = e?.message || (language === "fr" ? "Erreur lors du refus." : "Failed to reject invitation.");
      setErrorMsg(msg);
      toast.error(msg);
      setLoading(false);
    }
  };

  const handleLogout = async () => {
    clearPendingInviteReturn();
    const activeUser = auth.currentUser;
    const releaseResult = await UniqueSessionClient.release(activeUser);
    if (activeUser?.uid && !releaseResult.ok) {
      toast.warning(
        releaseResult.message ||
          (language === 'fr'
            ? "Déconnexion locale effectuée, mais la session serveur n'a pas pu être libérée."
            : 'Signed out locally, but the server session could not be released.')
      );
    }
    await auth.signOut();
    navigate('/login');
  };

  const handleBack = () => {
    clearPendingInviteReturn();
    navigate("/resolve");
  };

  // Explicit terminal / status card helper (NEVER render blank page)
  const renderStatusCard = (params: {
    icon: React.ReactNode;
    iconBg: string;
    title: string;
    message: string;
    showRetry?: boolean;
  }) => (
    <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center shadow-2xl relative overflow-hidden"
      >
        <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-amber-500 to-rose-500" />
        <div className={`w-16 h-16 ${params.iconBg} rounded-full flex items-center justify-center mx-auto mb-5`}>
          {params.icon}
        </div>
        <h1 className="text-xl font-bold text-slate-100 mb-2">{params.title}</h1>
        <p className="text-sm text-slate-400 mb-6 leading-relaxed">{params.message}</p>
        {auth.currentUser?.email && (
          <p className="text-xs text-slate-500 font-mono mb-5 break-all">
            {language === 'fr' ? 'Session actuelle :' : 'Current account:'} {auth.currentUser.email}
          </p>
        )}
        <div className="flex flex-col gap-3">
          {params.showRetry && (
            <button
              type="button"
              onClick={() => setLookupNonce((n) => n + 1)}
              className="flex items-center justify-center gap-2 w-full py-3 px-4 bg-cyan-600 hover:bg-cyan-500 text-slate-950 rounded-xl font-bold transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              {language === 'fr' ? 'Réessayer' : 'Retry'}
            </button>
          )}
          <button
            type="button"
            onClick={handleBack}
            className="flex items-center justify-center gap-2 w-full py-3 px-4 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-medium transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            {language === 'fr' ? 'Retour à FINOPS' : 'Back to FINOPS'}
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="flex items-center justify-center gap-2 w-full py-3 px-4 bg-slate-900 hover:bg-slate-800 text-slate-400 rounded-xl text-xs transition-colors"
          >
            <LogOut className="w-4 h-4" />
            {language === 'fr' ? 'Changer de compte / Se déconnecter' : 'Switch account / Log out'}
          </button>
        </div>
      </motion.div>
    </div>
  );

  // Explicit token loading / error / invalid states
  if (hasExplicitToken) {
    if (lookupState.kind === 'loading' || lookupState.kind === 'idle') {
      return (
        <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4">
          <div className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center shadow-2xl">
            <Loader2 className="w-10 h-10 text-cyan-400 animate-spin mx-auto mb-4" />
            <h1 className="text-lg font-bold text-slate-100 mb-2">
              {language === 'fr' ? 'Vérification du lien d’invitation...' : 'Verifying invitation link...'}
            </h1>
            <p className="text-xs text-slate-400">
              {language === 'fr' ? 'Veuillez patienter un instant.' : 'Please wait a moment.'}
            </p>
          </div>
        </div>
      );
    }

    if (lookupState.kind === 'expired') {
      return renderStatusCard({
        icon: <AlertTriangle className="w-8 h-8 text-amber-400" />,
        iconBg: 'bg-amber-500/10',
        title: language === 'fr' ? 'Invitation expirée' : 'Invitation expired',
        message: lookupState.message
      });
    }

    if (lookupState.kind === 'revoked') {
      return renderStatusCard({
        icon: <XCircle className="w-8 h-8 text-rose-400" />,
        iconBg: 'bg-rose-500/10',
        title: language === 'fr' ? 'Invitation révoquée' : 'Invitation revoked',
        message: lookupState.message
      });
    }

    if (lookupState.kind === 'accepted') {
      return renderStatusCard({
        icon: <CheckCircle className="w-8 h-8 text-emerald-400" />,
        iconBg: 'bg-emerald-500/10',
        title: language === 'fr' ? 'Invitation déjà acceptée' : 'Invitation already accepted',
        message: lookupState.message
      });
    }

    if (lookupState.kind === 'invalid_or_replaced') {
      return renderStatusCard({
        icon: <ShieldAlert className="w-8 h-8 text-rose-400" />,
        iconBg: 'bg-rose-500/10',
        title: language === 'fr' ? 'Lien invalide ou remplacé' : 'Invalid or replaced link',
        message: lookupState.message
      });
    }

    if (lookupState.kind === 'wrong_email') {
      return renderStatusCard({
        icon: <AlertTriangle className="w-8 h-8 text-amber-400" />,
        iconBg: 'bg-amber-500/10',
        title: language === 'fr' ? 'Adresse email différente' : 'Different email address',
        message: lookupState.message
      });
    }

    if (lookupState.kind === 'error') {
      return renderStatusCard({
        icon: <AlertTriangle className="w-8 h-8 text-rose-400" />,
        iconBg: 'bg-rose-500/10',
        title: language === 'fr' ? 'Vérification impossible' : 'Verification failed',
        message: lookupState.message,
        showRetry: true
      });
    }
  } else if (!invitation) {
    return renderStatusCard({
      icon: <Mail className="w-8 h-8 text-slate-400" />,
      iconBg: 'bg-slate-800',
      title: language === 'fr' ? 'Aucune invitation en attente' : 'No pending invitation',
      message:
        language === 'fr'
          ? 'Aucune invitation active n’est associée à votre compte actuellement. Si vous avez reçu un lien par email, ouvrez-le directement.'
          : 'There is no active invitation associated with your account right now. If you received a link by email, please open it directly.'
    });
  }

  const displayedRole = hasExplicitToken && lookupState.kind === 'valid'
    ? lookupState.invite.role
    : invitation?.role || '';
  const displayedBusinessName = hasExplicitToken && lookupState.kind === 'valid'
    ? lookupState.invite.businessName
    : businessName || legacyCachedBusinessName || legacyTargetBusinessId || "FINOPS Enterprise";

  return (
    <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center shadow-2xl relative overflow-hidden"
      >
        <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-cyan-500 to-blue-500" />

        <div className="w-20 h-20 bg-cyan-500/10 rounded-full flex items-center justify-center mx-auto mb-6">
          <Mail className="w-10 h-10 text-cyan-500" />
        </div>

        <h1 className="text-xl font-bold text-slate-100 mb-2">
          {language === "fr" ? "Invitation d'entreprise" : language === "ht" ? "Envitasyon nan konpayi" : "Company Invitation"}
        </h1>
        <p className="text-slate-400 mb-6 text-sm">
          {language === "fr" ? "Vous avez été invité à rejoindre une entreprise sur le réseau FinOps ERP." : language === "ht" ? "Ou te envite pou rantre nan yon konpayi sou rezo FinOps ERP." : "You have been invited to join a company on the FinOps ERP network."}
        </p>

        <div className="bg-slate-950/50 rounded-lg p-5 mb-6 flex flex-col gap-2 text-left border border-slate-800/50">
          <div className="flex justify-between items-center pb-2 border-b border-slate-800/50">
            <span className="text-xs text-slate-500 uppercase font-bold">
              {language === "fr" ? "Rôle assigné" : language === "ht" ? "Wòl ou" : "Assigned Role"}
            </span>
            <span className="text-sm text-cyan-400 font-bold">{displayedRole}</span>
          </div>
          <div className="flex justify-between items-center py-1">
            <span className="text-xs text-slate-500 uppercase font-bold">
              {language === "fr" ? "Entreprise" : language === "ht" ? "Konpayi" : "Business"}
            </span>
            <span className="text-xs text-slate-300 font-mono">
              {displayedBusinessName}
            </span>
          </div>
        </div>

        {errorMsg && (
          <div className="mb-6 rounded-xl border border-rose-500/40 bg-rose-950/30 p-3.5 text-left">
            <div className="flex items-start gap-2.5 text-xs text-rose-200">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-semibold text-rose-300 mb-1">
                  {language === "fr" ? "Impossible de finaliser l'opération" : "Unable to complete action"}
                </p>
                <p className="text-rose-200/80 break-words">{errorMsg}</p>
              </div>
            </div>
            <button
              type="button"
              disabled={loading}
              onClick={handleAccept}
              className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-cyan-300 hover:text-cyan-200 disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {language === "fr" ? "Réessayer" : "Retry"}
            </button>
          </div>
        )}

        <div className="flex flex-col gap-3">
          <button
            disabled={loading}
            onClick={handleAccept}
            className="flex items-center justify-center gap-2 w-full py-3 px-4 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-slate-950 rounded-xl font-bold transition-colors"
          >
            <CheckCircle className="w-5 h-5" />
            {loading ? (language === "fr" ? "Acceptation en cours..." : "Accepting...") : (language === "fr" ? "Accepter l'invitation" : "Accept invitation")}
          </button>

          <button
            disabled={loading}
            onClick={handleReject}
            className="flex items-center justify-center gap-2 w-full py-3 px-4 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 rounded-xl font-medium transition-colors"
          >
            <XCircle className="w-4 h-4" />
            {language === "fr" ? "Refuser l'invitation" : "Reject invitation"}
          </button>

          <button
            onClick={handleLogout}
            className="flex items-center justify-center gap-2 w-full py-3 px-4 bg-slate-900 hover:bg-slate-800 text-slate-400 rounded-xl text-xs transition-colors mt-2"
          >
            <LogOut className="w-4 h-4" />
            {language === "fr" ? "Se déconnecter" : "Log out"}
          </button>
        </div>
      </motion.div>
    </div>
  );
}
