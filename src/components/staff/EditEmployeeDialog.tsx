import React, { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { Employee, Role, Branch, Department, OperationalProfile } from "../../types";
import { X, AlertTriangle, RefreshCw, Info } from "lucide-react";
import { toast } from "sonner";
import {
  COMMERCIAL_EMPLOYEE_ROLES,
  TELLER_ROLES,
  extractRawOperationalProfileFromRecord,
  normalizeRole,
  validateRoleOperationalProfileCompatibility
} from "../../domains/rbac/operationalProfilePolicy";
import { getAssignableRolesForActor } from "../../domains/rbac/identityLifecyclePolicy";

const ROLE_LABELS: Record<string, string> = {
  OWNER: "OWNER — Propriétaire",
  ADMIN: "ADMIN — Administrateur",
  MANAGER: "MANAGER — Gérant de Succursale",
  SUPERVISOR: "SUPERVISOR — Superviseur",
  ACCOUNTANT: "ACCOUNTANT — Comptable",
  MASTER_HEAD_TELLER: "MASTER_HEAD_TELLER — Chef Caissier Principal",
  HEAD_TELLER: "HEAD_TELLER — Chef Caissier",
  SENIOR_TELLER: "SENIOR_TELLER — Caissier Senior",
  JUNIOR_TELLER: "JUNIOR_TELLER — Caissier Junior",
  TELLER: "TELLER — Caissier (Hérité)",
  AUDITOR: "AUDITOR — Auditeur",
  EMPLOYEE: "EMPLOYEE — Employé Commercial"
};

interface EditEmployeeDialogProps {
  employee: Employee;
  branches: Branch[];
  departments: Department[];
  isOpen: boolean;
  onClose: () => void;
  onSave: (updated: Employee) => Promise<void> | void;
  currentRole?: Role | string;
}

export default function EditEmployeeDialog({
  employee,
  branches,
  departments,
  isOpen,
  onClose,
  onSave,
  currentRole
}: EditEmployeeDialogProps) {
  const initialSalary = employee.baseSalary ?? employee.salaryBaseHtg ?? 0;
  const initialCommission = employee.commissionRate ?? employee.commission_rate ?? 0;
  const initialContractType = employee.contractType || "cdi";
  const initialPayRegime = employee.paymentModel || (employee.payRegime ? (employee.payRegime.toUpperCase() === "FIXE" ? "FIXED" : (employee.payRegime.toUpperCase() as any)) : "FIXED");

  const resolveInitialProfile = (emp: Employee): string => {
    const normR = normalizeRole(emp.role) || "EMPLOYEE";
    if (TELLER_ROLES.has(normR)) return "teller";
    const rawInfo = extractRawOperationalProfileFromRecord(emp as unknown as Record<string, unknown>);
    if (!rawInfo.conflict && typeof rawInfo.rawValue === "string") {
      const cleaned = rawInfo.rawValue.trim().toLowerCase();
      if (COMMERCIAL_EMPLOYEE_ROLES.has(normR)) {
        if (cleaned === "barber" || cleaned === "vendeur") return "vendeur";
        if (cleaned === "polyvalent") return "polyvalent";
      }
    }
    return "";
  };

  const [name, setName] = useState(employee.name);
  const [email, setEmail] = useState(employee.email);
  const [phone, setPhone] = useState(employee.phone || "");
  const [role, setRole] = useState<Role>(employee.role);
  const [operationalProfile, setOperationalProfile] = useState<string>(() => resolveInitialProfile(employee));
  const [position, setPosition] = useState(employee.position || "");
  const [branchId, setBranchId] = useState(employee.branchId);
  const [departmentId, setDepartmentId] = useState(employee.departmentId);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<{ message: string; requiresRetry?: boolean } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  
  const [payRegime, setPayRegime] = useState<"FIXED" | "COMMISSION" | "HYBRID">(initialPayRegime);
  const [baseSalary, setBaseSalary] = useState(initialSalary);
  const [commissionRate, setCommissionRate] = useState(initialCommission);
  const [contractType, setContractType] = useState<"cdi" | "cdd" | "freelance">(initialContractType);

  useEffect(() => {
    if (isOpen) {
      const curSalary = employee.baseSalary ?? employee.salaryBaseHtg ?? 0;
      const curCommission = employee.commissionRate ?? employee.commission_rate ?? 0;
      const curContract = employee.contractType || "cdi";
      const curPayRegime = employee.paymentModel || (employee.payRegime ? (employee.payRegime.toUpperCase() === "FIXE" ? "FIXED" : (employee.payRegime.toUpperCase() as any)) : "FIXED");

      setName(employee.name);
      setEmail(employee.email);
      setPhone(employee.phone || "");
      setRole(employee.role);
      setOperationalProfile(resolveInitialProfile(employee));
      setProfileError(null);
      setSaveError(null);
      setIsSaving(false);
      setPosition(employee.position || "");
      setBranchId(employee.branchId);
      setDepartmentId(employee.departmentId);
      setPayRegime(curPayRegime);
      setBaseSalary(curSalary);
      setCommissionRate(curCommission);
      setContractType(curContract);
    }
  }, [isOpen, employee]);

  if (!isOpen) return null;

  const normalizedSelectedRole = normalizeRole(role) || "EMPLOYEE";
  const isEmployeeRole = COMMERCIAL_EMPLOYEE_ROLES.has(normalizedSelectedRole);
  const isTellerRole = TELLER_ROLES.has(normalizedSelectedRole);

  const handleRoleChange = (nextRole: Role) => {
    setRole(nextRole);
    setProfileError(null);
    const normNext = normalizeRole(nextRole) || "EMPLOYEE";
    if (TELLER_ROLES.has(normNext)) {
      setOperationalProfile("teller");
    } else if (COMMERCIAL_EMPLOYEE_ROLES.has(normNext)) {
      setOperationalProfile((prev) => (prev === "vendeur" || prev === "polyvalent" ? prev : ""));
    } else {
      setOperationalProfile("");
    }
  };

  const isEmailModified =
    email.trim().toLowerCase() !== (employee.email || "").trim().toLowerCase();
  const isRoleModified =
    (normalizeRole(role) || "") !== (normalizeRole(employee.role) || "");

  const assignableRoles = currentRole
    ? getAssignableRolesForActor(currentRole)
    : [
        "OWNER",
        "ADMIN",
        "MANAGER",
        "SUPERVISOR",
        "ACCOUNTANT",
        "MASTER_HEAD_TELLER",
        "HEAD_TELLER",
        "SENIOR_TELLER",
        "JUNIOR_TELLER",
        "AUDITOR",
        "EMPLOYEE"
      ];
  const currentTargetNormRole = normalizeRole(employee.role) || "EMPLOYEE";
  const canActorChangeTargetRole =
    !currentRole || assignableRoles.includes(currentTargetNormRole);

  const selectableRoles = Array.from(
    new Set([
      ...assignableRoles,
      ...(normalizedSelectedRole === "TELLER" ? ["TELLER"] : []),
      ...(!assignableRoles.includes(currentTargetNormRole) ? [currentTargetNormRole] : [])
    ])
  );

  const executeSave = async () => {
    setProfileError(null);
    setSaveError(null);

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizedEmail)) {
      const msg = "Veuillez saisir une adresse email valide.";
      setSaveError({ message: msg, requiresRetry: false });
      toast.error(msg);
      return;
    }

    const rawProfileForValidation = isTellerRole
      ? "teller"
      : isEmployeeRole
        ? operationalProfile || undefined
        : undefined;

    const compat = validateRoleOperationalProfileCompatibility(
      role,
      rawProfileForValidation,
      {
        allowLegacyBarberAlias: false,
        allowMissingForExecutiveOrOversight: true
      }
    );

    if (!compat.valid) {
      setProfileError(compat.reason);
      toast.error(compat.reason);
      return;
    }

    const effectiveSalary = (payRegime === "FIXED" || payRegime === "HYBRID") ? baseSalary : 0;
    const effectiveCommission = (payRegime === "COMMISSION" || payRegime === "HYBRID") ? commissionRate : 0;
    const normalizedProf = compat.normalizedProfile as OperationalProfile | null;

    setIsSaving(true);
    try {
      await onSave({
        ...employee,
        name,
        email: normalizedEmail,
        phone,
        role,
        operational_profile: (normalizedProf ?? null) as any,
        operationalProfile: (normalizedProf ?? null) as any,
        position,
        branchId,
        departmentId,
        paymentModel: payRegime,
        baseSalary: effectiveSalary,
        salaryBaseHtg: effectiveSalary,
        contractType,
        payRegime: payRegime.toLowerCase() as "fixe" | "commission" | "hybrid",
        commissionRate: effectiveCommission,
        commission_rate: effectiveCommission
      });
    } catch (err: any) {
      setSaveError({
        message: err?.message || "Erreur lors de la synchronisation du dossier employé.",
        requiresRetry: Boolean(err?.requiresRetry || err?.partialFailure)
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSaving) {
      void executeSave();
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[9999] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-2xl overflow-hidden shadow-[0_32px_64px_-12px_rgba(0,0,0,0.8)] flex flex-col max-h-[92vh]">
        <div className="flex justify-between items-center px-8 py-6 border-b border-slate-800 bg-slate-900/50">
          <div className="flex flex-col">
            <h2 className="text-xs font-black text-slate-100 uppercase tracking-[0.2em]">Modifier le Dossier Employé</h2>
            <p className="text-[10px] text-slate-500 font-black uppercase tracking-widest mt-1">Édition Master Data SSOT</p>
          </div>
          <button 
            onClick={onClose} 
            className="p-2 rounded-xl bg-slate-800 text-slate-400 hover:text-slate-100 hover:bg-slate-700 transition-all active:scale-95 border border-slate-700"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        
        <form onSubmit={handleSubmit} className="flex flex-col flex-1 max-h-[80vh] overflow-y-auto p-4 gap-6">
          <div className="flex flex-col gap-3">
            <h3 className="text-sm uppercase font-bold text-cyan-400 border-b border-slate-800/80 pb-1">Identité</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Nom Complet</label>
                <input required type="text" value={name} onChange={e => setName(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200" />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Email</label>
                <input required type="email" value={email} onChange={e => { setEmail(e.target.value); setSaveError(null); }} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200" />
                {isEmailModified && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-[10px] text-amber-300/90 leading-relaxed">
                    <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                    <span>
                      La modification d&apos;email synchronisera Firebase Auth, le profil et les invitations en attente tout en préservant le même UID et les accès existants.
                    </span>
                  </p>
                )}
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Téléphone</label>
                <input type="text" value={phone} onChange={e => setPhone(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200" />
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <h3 className="text-sm uppercase font-bold text-cyan-400 border-b border-slate-800/80 pb-1">Organisation</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Succursale</label>
                <select required value={branchId} onChange={e => setBranchId(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200">
                  {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Département</label>
                <select required value={departmentId} onChange={e => setDepartmentId(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200">
                  {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Poste</label>
                <input type="text" value={position} onChange={e => setPosition(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200" />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Rôle Système</label>
                <select
                  required
                  value={role}
                  disabled={!canActorChangeTargetRole}
                  onChange={e => handleRoleChange(e.target.value as Role)}
                  className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {selectableRoles.map((r) => (
                    <option
                      key={r}
                      value={r}
                      disabled={Boolean(currentRole) && !assignableRoles.includes(r)}
                    >
                      {ROLE_LABELS[r] || r}
                    </option>
                  ))}
                </select>
                {!canActorChangeTargetRole && (
                  <p className="mt-1 text-[10px] text-amber-400">
                    Votre rôle ({currentRole}) ne permet pas de modifier un compte de rang supérieur ou protégé ({currentTargetNormRole}).
                  </p>
                )}
                {isRoleModified && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-[10px] text-cyan-300/90 leading-relaxed">
                    <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-cyan-400" />
                    <span>
                      Le changement de rôle recalculera les permissions, mettra à jour les Custom Claims, nettoiera les profils/caisses incompatibles et remplacera toute invitation en attente par une version synchronisée.
                    </span>
                  </p>
                )}
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">
                  Profil Opérationnel (Strict RBAC)
                </label>
                {isEmployeeRole ? (
                  <select
                    required
                    value={operationalProfile}
                    onChange={(e) => {
                      setOperationalProfile(e.target.value);
                      setProfileError(null);
                    }}
                    className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200"
                  >
                    <option value="">-- Sélectionner un profil commercial --</option>
                    <option value="vendeur">vendeur — Ventes uniquement (sans caisse)</option>
                    <option value="polyvalent">polyvalent — Ventes & Services (sans caisse)</option>
                  </select>
                ) : isTellerRole ? (
                  <input
                    type="text"
                    readOnly
                    value="teller — Opérations de Caisse & Guichet uniquement (Verrouillé)"
                    className="w-full bg-slate-950/70 border border-emerald-500/30 rounded p-2 text-xs text-emerald-300 font-mono"
                  />
                ) : (
                  <div className="w-full bg-slate-950/60 border border-slate-800 rounded p-2 text-xs text-slate-400">
                    Aucun profil opérationnel (autorité dérivée uniquement du rôle RBAC {normalizedSelectedRole})
                  </div>
                )}
                {profileError && (
                  <p className="text-[11px] text-rose-400 mt-1 font-medium">{profileError}</p>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <h3 className="text-sm uppercase font-bold text-cyan-400 border-b border-slate-800/80 pb-1">Paie et Contrat</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Type de Contrat</label>
                <select value={contractType} onChange={e => setContractType(e.target.value as "cdi" | "cdd" | "freelance")} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200">
                  <option value="cdi">CDI</option>
                  <option value="cdd">CDD</option>
                  <option value="freelance">Freelance</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase font-bold text-slate-400 mb-1">Régime de Paie</label>
                <select value={payRegime} onChange={e => setPayRegime(e.target.value as "FIXED" | "COMMISSION" | "HYBRID")} className="w-full bg-slate-950 border border-slate-800 rounded p-2 text-xs text-slate-200">
                  <option value="FIXED">Fixe</option>
                  <option value="COMMISSION">Commission Exclusive</option>
                  <option value="HYBRID">Hybride (Fixe + Commission)</option>
                </select>
              </div>

              {(payRegime === "FIXED" || payRegime === "HYBRID") && (
                <div className="animate-in fade-in slide-in-from-top-2">
                  <label className="block text-[10px] uppercase font-bold text-emerald-400 mb-1">Salaire de Base (HTG)</label>
                  <input required type="number" value={baseSalary} onChange={e => setBaseSalary(Number(e.target.value))} className="w-full bg-slate-950 border border-emerald-900 rounded p-2 text-xs text-emerald-400" />
                </div>
              )}

              {(payRegime === "COMMISSION" || payRegime === "HYBRID") && (
                <div className="animate-in fade-in slide-in-from-top-2">
                  <label className="block text-[10px] uppercase font-bold text-amber-400 mb-1">Commission (%)</label>
                  <input required type="number" step="0.01" min="0" max="100" value={commissionRate} onChange={e => setCommissionRate(Number(e.target.value))} className="w-full bg-slate-950 border border-amber-900 rounded p-2 text-xs text-amber-400" />
                  <p className="text-[9px] text-slate-500 mt-1">Pourcentage appliqué sur les transactions INCOME.</p>
                </div>
              )}
            </div>
          </div>

          {saveError && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200 flex flex-col gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{saveError.message}</span>
              </div>
              {saveError.requiresRetry && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => void executeSave()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 hover:bg-amber-500/30 font-bold text-[11px] disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isSaving ? "animate-spin" : ""}`} />
                    Réessayer la synchronisation
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-3 mt-4">
            <button type="button" disabled={isSaving} onClick={onClose} className="px-4 py-2 rounded bg-slate-800 text-slate-200 text-xs font-bold hover:bg-slate-700 transition disabled:opacity-50">Annuler</button>
            <button type="submit" disabled={isSaving} className="px-4 py-2 rounded bg-cyan-600 text-white text-xs font-bold hover:bg-cyan-500 transition disabled:opacity-50">
              {isSaving ? "Synchronisation en cours..." : "Enregistrer les Modifications"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
