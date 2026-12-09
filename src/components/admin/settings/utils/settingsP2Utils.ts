export type ExportCategory = "ledger" | "employees" | "audit_logs";
export type ExportFormat = "csv" | "json";
export type IntegrationRealStatus =
  | "CONNECTED"
  | "AUTHENTICATED"
  | "DISCONNECTED"
  | "ERROR"
  | "NOT_CONFIGURED"
  | "NOT_VERIFIED";

export function isSecurityOrAuthError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toUpperCase();
  if (!msg) return false;
  return (
    msg.includes("HTTP 401") ||
    msg.includes("HTTP 403") ||
    msg.includes("UNAUTHENTICATED") ||
    msg.includes("UNAUTHORIZED") ||
    msg.includes("FORBIDDEN") ||
    msg.includes("IDENTITY_SPOOFING_DETECTED") ||
    msg.includes("PERMISSION_DENIED") ||
    msg.includes("AUTHENTICATION_REQUIRED") ||
    msg.includes("ACCÈS REFUSÉ")
  );
}

export function canExportGovernanceData(role?: string): boolean {
  if (!role) return false;
  const r = role.toUpperCase();
  return r === "OWNER" || r === "SUPER_ADMIN";
}

export function canUseSettingsAiAssistant(role?: string): boolean {
  if (!role) return false;
  const r = role.toUpperCase();
  return r === "SUPER_ADMIN" || r === "OWNER" || r === "ADMIN";
}

export function escapeCsvCellSafe(value: unknown): string {
  if (value === null || value === undefined) return '""';
  let str = String(value);
  if (/^[=+\-@]/.test(str)) {
    str = "'" + str;
  }
  str = str.replace(/"/g, '""');
  return `"${str}"`;
}

export function buildTenantGovernanceExportPayload(params: {
  category: ExportCategory;
  format: ExportFormat;
  businessId?: string;
  role?: string;
  ledgerTransactions?: any[];
  employees?: any[];
  forensicLogs?: any[];
}): { filename: string; content: string; mimeType: string; recordCount: number } {
  const { category, format, businessId, role, ledgerTransactions = [], employees = [], forensicLogs = [] } = params;

  if (!canExportGovernanceData(role)) {
    throw new Error(`EXPORT_UNAUTHORIZED: Role '${role || "UNASSIGNED"}' cannot export governance data.`);
  }
  if (!businessId) {
    throw new Error("TENANT_REQUIRED: Aucune organisation active.");
  }

  const belongsToTenant = (item: any) => {
    const itemBiz = item?.business_id || item?.businessId;
    return !itemBiz || itemBiz === businessId;
  };

  const dateTag = new Date().toISOString().split("T")[0];

  if (category === "ledger") {
    const rows = ledgerTransactions.filter(belongsToTenant);
    if (format === "json") {
      return {
        filename: `FINOPS_LEDGER_${businessId}_${dateTag}.json`,
        content: JSON.stringify({ businessId, exportedAt: new Date().toISOString(), count: rows.length, records: rows }, null, 2),
        mimeType: "application/json;charset=utf-8;",
        recordCount: rows.length,
      };
    }
    const header = "ID,Date,Type,Statut,Montant,Devise,Succursale,Description\n";
    const body = rows
      .map((t) =>
        [
          escapeCsvCellSafe(t.id),
          escapeCsvCellSafe(t.date || t.created_at || ""),
          escapeCsvCellSafe(t.type || ""),
          escapeCsvCellSafe(t.status || ""),
          Number(t.amount || 0),
          escapeCsvCellSafe(t.currency || "HTG"),
          escapeCsvCellSafe(t.branch_id || t.branchId || ""),
          escapeCsvCellSafe(t.description || ""),
        ].join(",")
      )
      .join("\n");
    return {
      filename: `FINOPS_LEDGER_${businessId}_${dateTag}.csv`,
      content: "\uFEFF" + header + body,
      mimeType: "text/csv;charset=utf-8;",
      recordCount: rows.length,
    };
  }

  if (category === "employees") {
    const rows = employees.filter(belongsToTenant).map((e) => ({
      id: e.id,
      name: e.name || e.displayName || "",
      role: e.role || "EMPLOYEE",
      branchId: e.branchId || e.branch_id || "",
      departmentId: e.departmentId || e.department_id || "",
      status: e.status || "ACTIVE",
    }));
    if (format === "json") {
      return {
        filename: `FINOPS_EMPLOYEES_${businessId}_${dateTag}.json`,
        content: JSON.stringify({ businessId, exportedAt: new Date().toISOString(), count: rows.length, records: rows }, null, 2),
        mimeType: "application/json;charset=utf-8;",
        recordCount: rows.length,
      };
    }
    const header = "ID,Nom,Rôle,Succursale,Département,Statut\n";
    const body = rows
      .map((e) =>
        [
          escapeCsvCellSafe(e.id),
          escapeCsvCellSafe(e.name),
          escapeCsvCellSafe(e.role),
          escapeCsvCellSafe(e.branchId),
          escapeCsvCellSafe(e.departmentId),
          escapeCsvCellSafe(e.status),
        ].join(",")
      )
      .join("\n");
    return {
      filename: `FINOPS_EMPLOYEES_${businessId}_${dateTag}.csv`,
      content: "\uFEFF" + header + body,
      mimeType: "text/csv;charset=utf-8;",
      recordCount: rows.length,
    };
  }

  // audit_logs (immutable JSON export)
  const rows = forensicLogs.filter(belongsToTenant);
  return {
    filename: `FINOPS_AUDIT_LOGS_${businessId}_${dateTag}.json`,
    content: JSON.stringify({ businessId, exportedAt: new Date().toISOString(), count: rows.length, records: rows }, null, 2),
    mimeType: "application/json;charset=utf-8;",
    recordCount: rows.length,
  };
}

export interface RealIntegrationItem {
  id: string;
  name: string;
  category: string;
  status: IntegrationRealStatus;
  details: string;
  hasBackendAction: boolean;
}

export function resolveRealIntegrationsStatus(params: {
  businessId?: string;
  isAuthenticated: boolean;
  firestoreStatus?: "PROBING" | "CONNECTED" | "ERROR";
}): RealIntegrationItem[] {
  const { businessId, isAuthenticated, firestoreStatus } = params;
  let firebaseStatus: IntegrationRealStatus = "DISCONNECTED";
  let firebaseDetails = "Session non authentifiée ou organisation non sélectionnée.";

  if (isAuthenticated && businessId) {
    if (firestoreStatus === "CONNECTED") {
      firebaseStatus = "CONNECTED";
      firebaseDetails = "Session authentifiée et disponibilité Firestore vérifiée en lecture pour votre organisation.";
    } else if (firestoreStatus === "ERROR") {
      firebaseStatus = "ERROR";
      firebaseDetails = "Session authentifiée, mais la sonde de disponibilité Firestore a échoué.";
    } else {
      firebaseStatus = "AUTHENTICATED";
      firebaseDetails = "Session Firebase Auth active ; disponibilité Firestore en cours de vérification.";
    }
  }

  return [
    {
      id: "firebase_core",
      name: "Firebase Auth & Firestore",
      category: "Authentification & Base de données",
      status: firebaseStatus,
      details: firebaseDetails,
      hasBackendAction: false,
    },
    {
      id: "moncash",
      name: "MonCash (Digicel)",
      category: "Paiements (Haïti)",
      status: "NOT_CONFIGURED",
      details: "Aucun connecteur API/webhook MonCash automatisé actif côté serveur.",
      hasBackendAction: false,
    },
    {
      id: "natcash",
      name: "NatCash (Natcom)",
      category: "Paiements (Haïti)",
      status: "NOT_CONFIGURED",
      details: "Aucun connecteur API/webhook NatCash automatisé actif côté serveur.",
      hasBackendAction: false,
    },
    {
      id: "stripe",
      name: "Stripe",
      category: "Paiements Internationaux",
      status: "NOT_CONFIGURED",
      details: "Aucun endpoint webhook ou clé secrète Stripe configuré côté serveur.",
      hasBackendAction: false,
    },
    {
      id: "twilio",
      name: "Twilio (SMS)",
      category: "Communication",
      status: "NOT_CONFIGURED",
      details: "Aucun service d'envoi SMS Twilio configuré côté serveur.",
      hasBackendAction: false,
    },
    {
      id: "email_relay",
      name: "Relais Email (Notifications)",
      category: "Communication",
      status: "NOT_VERIFIED",
      details: "Préférences utilisateur gérées dans Notifications ; état SMTP serveur non vérifiable depuis le client.",
      hasBackendAction: false,
    },
  ];
}

export interface SecurityPolicyStatus {
  id: string;
  title: string;
  description: string;
  status: "ACTIVE" | "NOT_IMPLEMENTED";
  technicalReason: string;
}

export const SECURITY_POLICIES_REGISTRY: SecurityPolicyStatus[] = [
  {
    id: "mfa_enforcement",
    title: "MFA Obligatoire (Owner / Admin)",
    description: "Exiger la double authentification pour les comptes privilégiés.",
    status: "NOT_IMPLEMENTED",
    technicalReason: "Non appliqué dans Firebase Authentication ni dans server.ts pour ce tenant.",
  },
  {
    id: "password_rotation",
    title: "Rotation des Mots de Passe (90 jours)",
    description: "Forcer le renouvellement périodique des mots de passe.",
    status: "NOT_IMPLEMENTED",
    technicalReason: "Aucune politique d'expiration de mot de passe n'est appliquée côté backend.",
  },
  {
    id: "ip_whitelist",
    title: "Restrictions IP (Whitelist)",
    description: "Limiter l'accès API et console à une liste d'adresses IP autorisées.",
    status: "NOT_IMPLEMENTED",
    technicalReason: "Aucun middleware de filtrage IP ni règle Firestore IP n'est actif.",
  },
];
