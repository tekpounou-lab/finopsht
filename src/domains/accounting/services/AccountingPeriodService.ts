import { FinopsException } from "../../../modules/runtime/FinopsException";

export const ACCOUNTING_PERIODS_COLLECTION = "accounting_periods";

export type AccountingPeriodStatus = "OPEN" | "CLOSED";

export const PERIOD_CLOSE_ALLOWED_ROLES = new Set(["OWNER", "ACCOUNTANT", "SUPER_ADMIN"]);
export const PERIOD_REOPEN_ALLOWED_ROLES = new Set(["OWNER", "SUPER_ADMIN"]);

const PENDING_ENTRY_STATUSES = new Set(["PENDING", "DRAFT", "TEMP", "PENDING_IMPORT", "REOPENED"]);
const VOID_OR_REVERSED_STATUSES = new Set(["REVERSED", "VOID", "VOIDED", "CANCELLED"]);

export interface AccountingPeriodSummary {
  entryCount: number;
  postedCount: number;
  reversedOrVoidCount: number;
  totalDebitsByCurrency: Record<string, number>;
  totalCreditsByCurrency: Record<string, number>;
  netResultByCurrency: Record<string, number>;
}

export interface AccountingPeriodRecord {
  id: string;
  business_id: string;
  periodKey: string; // YYYY-MM
  startDate: string;
  endDate: string;
  status: AccountingPeriodStatus;
  closedAt?: string;
  closedBy?: string;
  closedByRole?: string;
  reopenedAt?: string;
  reopenedBy?: string;
  reopenReason?: string;
  summary?: AccountingPeriodSummary;
}

export function buildAccountingPeriodDocId(businessId: string, periodKey: string): string {
  const safeBiz = String(businessId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  const safePeriod = String(periodKey || "").trim();
  return `${safeBiz}_${safePeriod}`;
}

export function parseAndValidatePeriodKey(rawPeriodKey: unknown): {
  periodKey: string;
  startDate: string;
  endDate: string;
} {
  const key = String(rawPeriodKey || "").trim();
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
  if (!match) {
    throw new FinopsException(
      "INVALID_PERIOD_KEY",
      `La clé de période comptable '${key}' est invalide. Format attendu : YYYY-MM.`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    periodKey: key,
    startDate: `${key}-01`,
    endDate: `${key}-${String(lastDay).padStart(2, "0")}`,
  };
}

export function resolvePeriodKeyFromIsoDate(isoDate?: string, fallbackMs?: number): string {
  if (typeof isoDate === "string" && /^\d{4}-(0[1-9]|1[0-2])/.test(isoDate.trim())) {
    return isoDate.trim().slice(0, 7);
  }
  return new Date(fallbackMs || Date.now()).toISOString().slice(0, 7);
}

function resolveEntryDebitsCreditsCents(tx: any): { debitCents: number; creditCents: number; currency: string } {
  const currency = String(tx?.currency || tx?.currency_code || "HTG").toUpperCase();
  const rawDebit =
    typeof tx?.debit_cents === "number"
      ? tx.debit_cents
      : typeof tx?.debitCents === "number"
      ? tx.debitCents
      : typeof tx?.debit === "number"
      ? Math.round(tx.debit * 100)
      : undefined;
  const rawCredit =
    typeof tx?.credit_cents === "number"
      ? tx.credit_cents
      : typeof tx?.creditCents === "number"
      ? tx.creditCents
      : typeof tx?.credit === "number"
      ? Math.round(tx.credit * 100)
      : undefined;

  if (rawDebit !== undefined || rawCredit !== undefined) {
    return {
      debitCents: Number.isFinite(rawDebit) ? Math.round(rawDebit!) : 0,
      creditCents: Number.isFinite(rawCredit) ? Math.round(rawCredit!) : 0,
      currency,
    };
  }

  // Standard FINOPS double-entry ledger_transactions store debitAccountCode + creditAccountCode + amountCents (balanced pair)
  const amtCents =
    typeof tx?.amountCents === "number"
      ? Math.round(tx.amountCents)
      : typeof tx?.amount_cents === "number"
      ? Math.round(tx.amount_cents)
      : typeof tx?.amount === "number" && Number.isFinite(tx.amount)
      ? Math.round(Math.abs(tx.amount) * 100)
      : 0;

  if (tx?.debitAccountCode && tx?.creditAccountCode) {
    return { debitCents: amtCents, creditCents: amtCents, currency };
  }
  // Incomplete single-sided entry without both account codes cannot be assumed balanced
  return { debitCents: amtCents, creditCents: 0, currency };
}

export class AccountingPeriodService {
  /**
   * Lists accounting periods for a tenant.
   */
  public static async listPeriods(adminDb: any, businessId: string): Promise<AccountingPeriodRecord[]> {
    const cleanBiz = String(businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }
    const snap = await adminDb
      .collection(ACCOUNTING_PERIODS_COLLECTION)
      .where("business_id", "==", cleanBiz)
      .get();

    return snap.docs
      .map((d: any) => ({ id: d.id, ...d.data() }))
      .sort((a: AccountingPeriodRecord, b: AccountingPeriodRecord) =>
        b.periodKey.localeCompare(a.periodKey)
      );
  }

  /**
   * Atomically closes an accounting period after validating:
   * 1. RBAC (OWNER, ACCOUNTANT, SUPER_ADMIN only)
   * 2. No pending/draft/reopened entries in the period
   * 3. All active entries in the period are balanced (debit == credit per currency)
   * 4. Atomic transaction preventing double-close and writing mandatory forensic audit log
   */
  public static async closePeriod(params: {
    adminDb: any;
    businessId: string;
    periodKey: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    nowMs?: number;
  }): Promise<AccountingPeriodRecord> {
    const {
      adminDb,
      businessId,
      periodKey: rawPeriodKey,
      actorUid,
      actorEmail,
      actorRole,
      isSuperAdmin = false,
      nowMs,
    } = params;

    const effectiveRole = isSuperAdmin ? "SUPER_ADMIN" : String(actorRole || "").trim().toUpperCase();
    if (!PERIOD_CLOSE_ALLOWED_ROLES.has(effectiveRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Le rôle '${effectiveRole || "UNASSIGNED"}' ne peut pas clôturer une période comptable.`
      );
    }

    const cleanBiz = String(businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    const { periodKey, startDate, endDate } = parseAndValidatePeriodKey(rawPeriodKey);
    const docId = buildAccountingPeriodDocId(cleanBiz, periodKey);
    const periodRef = adminDb.collection(ACCOUNTING_PERIODS_COLLECTION).doc(docId);
    const serverIso = new Date(nowMs || Date.now()).toISOString();

    return adminDb.runTransaction(async (tx: any) => {
      const existingSnap = await tx.get(periodRef);
      if (existingSnap?.exists && existingSnap.data()?.status === "CLOSED") {
        throw new FinopsException(
          "PERIOD_ALREADY_CLOSED",
          `La période comptable ${periodKey} est déjà clôturée.`
        );
      }

      // Query tenant ledger_transactions
      const ledgerQuery = adminDb
        .collection("ledger_transactions")
        .where("business_id", "==", cleanBiz);
      const ledgerSnap = await tx.get(ledgerQuery);

      const periodEntries = (ledgerSnap?.docs || [])
        .map((d: any) => ({ id: d.id, ...d.data() }))
        .filter((entry: any) => {
          const entryDate = String(entry.date || entry.postedAt || entry.created_at || "").slice(0, 10);
          return entryDate >= startDate && entryDate <= endDate;
        });

      const totalDebitsByCurrency: Record<string, number> = {};
      const totalCreditsByCurrency: Record<string, number> = {};
      const netResultByCurrency: Record<string, number> = {};
      let postedCount = 0;
      let reversedOrVoidCount = 0;

      for (const entry of periodEntries) {
        const status = String(entry.status || "POSTED").toUpperCase();
        if (PENDING_ENTRY_STATUSES.has(status)) {
          throw new FinopsException(
            "PERIOD_CLOSE_BLOCKED_PENDING_ENTRIES",
            `Clôture impossible : l'écriture '${entry.id}' est en statut '${status}' dans la période ${periodKey}.`
          );
        }
        if (VOID_OR_REVERSED_STATUSES.has(status)) {
          reversedOrVoidCount++;
          continue;
        }
        postedCount++;

        const { debitCents, creditCents, currency } = resolveEntryDebitsCreditsCents(entry);
        if (debitCents !== creditCents) {
          throw new FinopsException(
            "PERIOD_CLOSE_UNBALANCED",
            `Clôture impossible : écriture déséquilibrée '${entry.id}' (débit=${debitCents}, crédit=${creditCents}).`
          );
        }

        totalDebitsByCurrency[currency] = (totalDebitsByCurrency[currency] || 0) + debitCents / 100;
        totalCreditsByCurrency[currency] = (totalCreditsByCurrency[currency] || 0) + creditCents / 100;

        const signedAmount =
          String(entry.type || "").toUpperCase() === "INCOME"
            ? debitCents / 100
            : String(entry.type || "").toUpperCase() === "EXPENSE" || String(entry.type || "").toUpperCase() === "PAYROLL"
            ? -(debitCents / 100)
            : 0;
        netResultByCurrency[currency] = (netResultByCurrency[currency] || 0) + signedAmount;
      }

      const summary: AccountingPeriodSummary = {
        entryCount: periodEntries.length,
        postedCount,
        reversedOrVoidCount,
        totalDebitsByCurrency,
        totalCreditsByCurrency,
        netResultByCurrency,
      };

      const record: AccountingPeriodRecord = {
        id: docId,
        business_id: cleanBiz,
        periodKey,
        startDate,
        endDate,
        status: "CLOSED",
        closedAt: serverIso,
        closedBy: actorUid,
        closedByRole: effectiveRole,
        summary,
      };

      tx.set(periodRef, record, { merge: true });

      const auditRef = adminDb.collection("forensic_logs").doc();
      tx.set(auditRef, {
        timestamp: serverIso,
        actorId: actorUid,
        userId: actorUid,
        userName: actorEmail || actorUid,
        userRole: effectiveRole,
        userEmail: actorEmail || null,
        business_id: cleanBiz,
        action: "ACCOUNTING_PERIOD_CLOSED",
        beforeState: JSON.stringify({ periodKey, status: existingSnap?.exists ? existingSnap.data()?.status : "OPEN" }),
        afterState: JSON.stringify({ periodKey, status: "CLOSED", summary }),
        details: `Clôture de période comptable ${periodKey} (${postedCount} écriture(s) validée(s)).`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });

      return record;
    });
  }

  /**
   * Reopens a closed period. Strictly restricted to OWNER or SUPER_ADMIN with mandatory reason & audit trail.
   */
  public static async reopenPeriod(params: {
    adminDb: any;
    businessId: string;
    periodKey: string;
    reason: string;
    actorUid: string;
    actorEmail?: string;
    actorRole?: string;
    isSuperAdmin?: boolean;
    nowMs?: number;
  }): Promise<AccountingPeriodRecord> {
    const {
      adminDb,
      businessId,
      periodKey: rawPeriodKey,
      reason,
      actorUid,
      actorEmail,
      actorRole,
      isSuperAdmin = false,
      nowMs,
    } = params;

    const effectiveRole = isSuperAdmin ? "SUPER_ADMIN" : String(actorRole || "").trim().toUpperCase();
    if (!PERIOD_REOPEN_ALLOWED_ROLES.has(effectiveRole)) {
      throw new FinopsException(
        "FORBIDDEN_ROLE",
        `Seul OWNER ou SUPER_ADMIN peut rouvrir une période comptable clôturée.`
      );
    }

    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 5) {
      throw new FinopsException(
        "REOPEN_REASON_REQUIRED",
        "Un motif explicite (minimum 5 caractères) est obligatoire pour rouvrir une période clôturée."
      );
    }

    const cleanBiz = String(businessId || "").trim();
    if (!cleanBiz) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId requis.");
    }

    const { periodKey, startDate, endDate } = parseAndValidatePeriodKey(rawPeriodKey);
    const docId = buildAccountingPeriodDocId(cleanBiz, periodKey);
    const periodRef = adminDb.collection(ACCOUNTING_PERIODS_COLLECTION).doc(docId);
    const serverIso = new Date(nowMs || Date.now()).toISOString();

    return adminDb.runTransaction(async (tx: any) => {
      const snap = await tx.get(periodRef);
      if (!snap?.exists || snap.data()?.status !== "CLOSED") {
        throw new FinopsException(
          "PERIOD_NOT_CLOSED",
          `La période ${periodKey} n'est pas clôturée.`
        );
      }

      const updated: AccountingPeriodRecord = {
        ...snap.data(),
        id: docId,
        business_id: cleanBiz,
        periodKey,
        startDate,
        endDate,
        status: "OPEN",
        reopenedAt: serverIso,
        reopenedBy: actorUid,
        reopenReason: cleanReason,
      };

      tx.set(periodRef, updated, { merge: true });

      const auditRef = adminDb.collection("forensic_logs").doc();
      tx.set(auditRef, {
        timestamp: serverIso,
        actorId: actorUid,
        userId: actorUid,
        userName: actorEmail || actorUid,
        userRole: effectiveRole,
        userEmail: actorEmail || null,
        business_id: cleanBiz,
        action: "ACCOUNTING_PERIOD_REOPENED",
        beforeState: JSON.stringify({ periodKey, status: "CLOSED" }),
        afterState: JSON.stringify({ periodKey, status: "OPEN", reason: cleanReason }),
        details: `Réouverture exceptionnelle de la période ${periodKey} : ${cleanReason}`,
        severity: "AUDIT_GRADE",
        source: "SERVER_ADMIN_SDK",
      });

      return updated;
    });
  }
}
