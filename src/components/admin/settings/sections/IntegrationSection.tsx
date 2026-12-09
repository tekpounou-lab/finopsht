import React, { useEffect, useState } from "react";
import { Globe, MessageSquare, CreditCard, Landmark, Database, Info } from "lucide-react";
import { doc, getDoc } from "firebase/firestore";
import { db } from "../../../../lib/firebase";
import { useBusinessContext } from "../../../../contexts/BusinessContext";
import { useAuth } from "../../../../hooks/useAuth";
import { resolveRealIntegrationsStatus, IntegrationRealStatus } from "../utils/settingsP2Utils";

const ICON_MAP: Record<string, React.ElementType> = {
  firebase_core: Database,
  moncash: Landmark,
  natcash: Landmark,
  stripe: CreditCard,
  twilio: MessageSquare,
  email_relay: Globe,
};

const STATUS_BADGE_MAP: Record<IntegrationRealStatus, string> = {
  CONNECTED: "bg-emerald-500/10 border-emerald-500/30 text-emerald-400",
  AUTHENTICATED: "bg-cyan-500/10 border-cyan-500/30 text-cyan-300",
  DISCONNECTED: "bg-rose-500/10 border-rose-500/30 text-rose-400",
  ERROR: "bg-rose-500/10 border-rose-500/30 text-rose-400",
  NOT_CONFIGURED: "bg-slate-900 border-slate-700 text-slate-400",
  NOT_VERIFIED: "bg-amber-500/10 border-amber-500/30 text-amber-300",
};

export default function IntegrationSection() {
  const { currentBusiness } = useBusinessContext();
  const { user } = useAuth();
  const [firestoreStatus, setFirestoreStatus] = useState<"PROBING" | "CONNECTED" | "ERROR">("PROBING");

  useEffect(() => {
    let active = true;
    if (!user?.uid || !currentBusiness?.id) {
      setFirestoreStatus("PROBING");
      return;
    }
    setFirestoreStatus("PROBING");
    getDoc(doc(db, "businesses", currentBusiness.id))
      .then(() => {
        if (active) setFirestoreStatus("CONNECTED");
      })
      .catch(() => {
        if (active) setFirestoreStatus("ERROR");
      });
    return () => {
      active = false;
    };
  }, [user?.uid, currentBusiness?.id]);

  const integrations = resolveRealIntegrationsStatus({
    businessId: currentBusiness?.id,
    isAuthenticated: Boolean(user?.uid),
    firestoreStatus,
  });

  return (
    <div className="space-y-8" id="integrations-section-root">
      <div>
        <h3 className="text-lg font-bold text-slate-100 uppercase tracking-tight">API & Intégrations Externes</h3>
        <p className="text-xs text-slate-500 font-medium mt-1">
          État réel vérifié des connecteurs et services externes de votre organisation (aucune clé secrète exposée).
        </p>
      </div>

      <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center gap-3 text-xs text-slate-300">
        <Info className="w-4 h-4 text-cyan-400 shrink-0" />
        <span>
          Les connecteurs de paiement et SMS automatisés ne disposent pas encore de webhooks OAuth actifs côté serveur ; leur statut est affiché en toute transparence comme <strong className="font-mono text-slate-200">NOT_CONFIGURED</strong>.
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {integrations.map((integ) => {
          const Icon = ICON_MAP[integ.id] || Globe;
          return (
            <div key={integ.id} className="glass rounded-2xl p-5 border border-slate-900 flex flex-col justify-between gap-4">
              <div>
                <div className="flex items-start justify-between mb-4">
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-cyan-400">
                    <Icon className="w-5 h-5" />
                  </div>
                  <span className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${STATUS_BADGE_MAP[integ.status]}`}>
                    {integ.status}
                  </span>
                </div>

                <p className="text-xs font-bold text-slate-200">{integ.name}</p>
                <p className="text-[10px] text-slate-500 mt-0.5">{integ.category}</p>
                <p className="text-[11px] text-slate-400 mt-2.5 leading-relaxed">{integ.details}</p>
              </div>

              <div className="pt-2 border-t border-slate-900 text-[10px] font-mono text-slate-500">
                {integ.hasBackendAction ? "Action disponible" : "Lecture seule — aucune action serveur"}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
