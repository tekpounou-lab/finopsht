import { db } from "../lib/firebase";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  limit
} from "firebase/firestore";
import {
  CashTill,
  BranchSafe,
  TillSession,
  InternalTransfer,
  TellerTransaction
} from "../types/cashManagement";
import { Employee, LedgerTransaction } from "../types";
import { EmployeeRepository } from "./EmployeeRepository";
import { CashAccountMapping } from "../domains/cash/validation/cashAccountMapping";
import { EmployeeCashEligibilityService } from "../domains/cash/services/EmployeeCashEligibilityService";
import { safeFetchJson } from "../utils/safeFetch";
import {
  resilientGetDocs,
  resilientGetDoc,
  isQuotaExceededError,
  markFirestoreQuotaExceeded,
  clearResilientCache
} from "../utils/resilientFirestore";

export interface CashReadScopeOptions {
  forceRefresh?: boolean;
  branchId?: string;
  branchIds?: string[];
  role?: string | null;
}

const TELLER_SAFE_DENY_ROLES = new Set([
  "JUNIOR_TELLER",
  "SENIOR_TELLER",
  "TELLER",
  "HEAD_TELLER",
  "MASTER_HEAD_TELLER"
]);

function buildBranchScopeConstraints(options?: CashReadScopeOptions): {
  constraints: any[];
  scopeKey: string;
} {
  const singleBranch = typeof options?.branchId === "string" ? options.branchId.trim() : "";
  const multiBranches = Array.isArray(options?.branchIds)
    ? Array.from(new Set(options!.branchIds.map((b) => String(b || "").trim()).filter(Boolean))).slice(0, 30)
    : [];
  if (singleBranch) {
    return {
      constraints: [where("branch_id", "==", singleBranch)],
      scopeKey: `br:${singleBranch}`
    };
  }
  if (multiBranches.length === 1) {
    return {
      constraints: [where("branch_id", "==", multiBranches[0])],
      scopeKey: `br:${multiBranches[0]}`
    };
  }
  if (multiBranches.length > 1) {
    return {
      constraints: [where("branch_id", "in", multiBranches)],
      scopeKey: `brs:${multiBranches.join(",")}`
    };
  }
  return { constraints: [], scopeKey: "tenant" };
}

export class CashManagementRepository {
  static invalidateCashCache(businessId?: string): void {
    if (businessId && businessId.trim()) {
      const cleanBiz = businessId.trim();
      clearResilientCache(`cash_tills:${cleanBiz}`);
      clearResilientCache(`branch_safes:${cleanBiz}`);
      clearResilientCache(`till_sessions:${cleanBiz}`);
      clearResilientCache(`internal_transfers:${cleanBiz}`);
      return;
    }
    clearResilientCache("cash_tills");
    clearResilientCache("branch_safes");
    clearResilientCache("till_sessions");
    clearResilientCache("internal_transfers");
  }

  // --- CASH TILLS (NIVEAU 3) ---
  static async getTillsByBusiness(
    businessId: string,
    options?: CashReadScopeOptions
  ): Promise<CashTill[]> {
    if (!db || !businessId) return [];
    try {
      const { constraints, scopeKey } = buildBranchScopeConstraints(options);
      const q = query(
        collection(db, "cash_tills"),
        where("business_id", "==", businessId),
        ...constraints,
        limit(200)
      );
      const snap = await resilientGetDocs(q, `cash_tills:${businessId}:${scopeKey}`, {
        cacheTier: "OPERATIONAL",
        ttlMs: 30_000,
        forceRefresh: Boolean(options?.forceRefresh),
        fallbackToCache: true,
        throwOnNetworkFailure: false
      });
      if (snap.empty) return [];
      return snap.docs.map((d) => ({ id: d.id, ...d.data() } as CashTill));
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
        console.warn("[CashManagementRepository] Quota Firestore atteint lors de la lecture de cash_tills; mode cache actif.");
      } else {
        console.warn("[CashManagementRepository] cash_tills read notice:", err);
      }
      return [];
    }
  }

  static async getTillById(tillId: string): Promise<CashTill | null> {
    if (!db || !tillId) return null;
    try {
      const ref = doc(db, "cash_tills", tillId);
      const snap = await resilientGetDoc(ref, {
        cacheTier: "OPERATIONAL",
        ttlMs: 30_000,
        fallbackToCache: true,
        throwOnNetworkFailure: false
      });
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() } as CashTill;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
        console.warn("[CashManagementRepository] Quota Firestore atteint lors de la lecture d'une caisse.");
      } else {
        console.warn("[CashManagementRepository] getTillById notice:", err);
      }
      return null;
    }
  }

  static async saveTill(till: CashTill): Promise<void> {
    if (!till.id) return;
    if (!till.linked_account_code) {
      const resolved = CashAccountMapping.resolveTillAccount(till.currency);
      till.linked_account_code = resolved.accountCode;
      till.linked_account_name = resolved.accountName;
    }
    till.type = "TILL";
    CashAccountMapping.validateCashLocationMapping("TILL", till.currency, till.linked_account_code);

    const { balance_cents: _ignoredClientBalance, ...safeTillPayload } = till as any;
    await safeFetchJson("/api/cash/tills", {
      method: "POST",
      headers: { "x-idempotency-key": `till_save_${till.id}_${Date.now()}` },
      body: JSON.stringify(safeTillPayload)
    });
    clearResilientCache(till.business_id || "cash_tills");
  }

  static async deleteTill(_tillId: string): Promise<void> {
    throw new Error(
      "[CASH_CLIENT_DELETE_DISABLED] La suppression directe d'une caisse depuis le Client SDK est interdite."
    );
  }

  // --- BRANCH SAFES (NIVEAUX 1 & 2) ---
  static async getSafesByBusiness(
    businessId: string,
    options?: CashReadScopeOptions
  ): Promise<BranchSafe[]> {
    if (!db || !businessId) return [];
    const roleUpper = String(options?.role || "").trim().toUpperCase();
    // Gate TILL-02C: Tellers are denied direct Firestore reads on branch_safes.
    if (roleUpper && TELLER_SAFE_DENY_ROLES.has(roleUpper)) {
      return [];
    }
    try {
      const { constraints, scopeKey } = buildBranchScopeConstraints(options);
      const q = query(
        collection(db, "branch_safes"),
        where("business_id", "==", businessId),
        ...constraints,
        limit(200)
      );
      const snap = await resilientGetDocs(q, `branch_safes:${businessId}:${scopeKey}`, {
        cacheTier: "OPERATIONAL",
        ttlMs: 30_000,
        forceRefresh: Boolean(options?.forceRefresh),
        fallbackToCache: true,
        throwOnNetworkFailure: false
      });
      if (snap.empty) return [];
      return snap.docs.map((d) => ({ id: d.id, ...d.data() } as BranchSafe));
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
        console.warn("[CashManagementRepository] Quota Firestore atteint lors de la lecture de branch_safes; mode cache actif.");
      } else {
        console.warn("[CashManagementRepository] branch_safes read notice:", err);
      }
      return [];
    }
  }

  static async getSafeById(safeId: string): Promise<BranchSafe | null> {
    if (!db || !safeId) return null;
    try {
      const ref = doc(db, "branch_safes", safeId);
      const snap = await resilientGetDoc(ref, {
        cacheTier: "OPERATIONAL",
        ttlMs: 30_000,
        fallbackToCache: true,
        throwOnNetworkFailure: false
      });
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() } as BranchSafe;
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
        console.warn("[CashManagementRepository] Quota Firestore atteint lors de la lecture d'un coffre.");
      } else {
        console.warn("[CashManagementRepository] getSafeById notice:", err);
      }
      return null;
    }
  }

  static async saveSafe(safe: BranchSafe): Promise<void> {
    if (!safe.id) return;
    if (!safe.linked_account_code) {
      const resolved = CashAccountMapping.resolveSafeAccount(safe.currency);
      safe.linked_account_code = resolved.accountCode;
      safe.linked_account_name = resolved.accountName;
    }
    safe.type = "SAFE";
    CashAccountMapping.validateCashLocationMapping("SAFE", safe.currency, safe.linked_account_code);

    const { balance_cents: _ignoredClientBalance, ...safePayload } = safe as any;
    await safeFetchJson("/api/cash/safes", {
      method: "POST",
      headers: { "x-idempotency-key": `safe_save_${safe.id}_${Date.now()}` },
      body: JSON.stringify(safePayload)
    });
    clearResilientCache(safe.business_id || "branch_safes");
  }

  static async deleteSafe(_safeId: string): Promise<void> {
    throw new Error(
      "[CASH_CLIENT_DELETE_DISABLED] La suppression directe d'un coffre-fort depuis le Client SDK est interdite."
    );
  }

  // --- TILL SESSIONS ---
  static async getSessionsByBusiness(
    businessId: string,
    options?: CashReadScopeOptions
  ): Promise<TillSession[]> {
    if (!db || !businessId) return [];
    try {
      const { constraints, scopeKey } = buildBranchScopeConstraints(options);
      const q = query(
        collection(db, "till_sessions"),
        where("business_id", "==", businessId),
        ...constraints,
        limit(300)
      );
      const snap = await resilientGetDocs(q, `till_sessions:${businessId}:${scopeKey}`, {
        cacheTier: "OPERATIONAL",
        ttlMs: 20_000,
        forceRefresh: Boolean(options?.forceRefresh),
        fallbackToCache: true,
        throwOnNetworkFailure: false
      });
      if (snap.empty) return [];
      return snap.docs.map((d) => ({ id: d.id, ...d.data() } as TillSession));
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
        console.warn("[CashManagementRepository] Quota Firestore atteint lors de la lecture de till_sessions; mode cache actif.");
      } else {
        console.warn("[CashManagementRepository] till_sessions read notice:", err);
      }
      return [];
    }
  }

  static async saveSession(_session: TillSession): Promise<void> {
    throw new Error(
      "[TILL_SESSION_CLIENT_WRITE_DISABLED] La modification directe de till_sessions depuis le Client SDK est interdite."
    );
  }

  // --- INTERNAL TRANSFERS ---
  static async getTransfersByBusiness(
    businessId: string,
    options?: CashReadScopeOptions
  ): Promise<InternalTransfer[]> {
    if (!db || !businessId) return [];
    try {
      const singleBranch = typeof options?.branchId === "string" ? options.branchId.trim() : "";
      const multiBranches = Array.isArray(options?.branchIds)
        ? Array.from(new Set(options!.branchIds.map((b) => String(b || "").trim()).filter(Boolean))).slice(0, 30)
        : [];
      const activeBranches = singleBranch ? [singleBranch] : multiBranches;

      if (activeBranches.length > 0) {
        const op = activeBranches.length === 1 ? "==" : "in";
        const val = activeBranches.length === 1 ? activeBranches[0] : activeBranches;
        const scopeKey = activeBranches.join(",");
        const [primarySnap, srcSnap, dstSnap] = await Promise.all([
          resilientGetDocs(
            query(collection(db, "internal_transfers"), where("business_id", "==", businessId), where("branch_id", op, val), limit(300)),
            `internal_transfers:${businessId}:br:${scopeKey}`,
            { cacheTier: "OPERATIONAL", ttlMs: 20_000, forceRefresh: Boolean(options?.forceRefresh), fallbackToCache: true, throwOnNetworkFailure: false }
          ),
          resilientGetDocs(
            query(collection(db, "internal_transfers"), where("business_id", "==", businessId), where("source_branch_id", op, val), limit(300)),
            `internal_transfers:${businessId}:src:${scopeKey}`,
            { cacheTier: "OPERATIONAL", ttlMs: 20_000, forceRefresh: Boolean(options?.forceRefresh), fallbackToCache: true, throwOnNetworkFailure: false }
          ),
          resilientGetDocs(
            query(collection(db, "internal_transfers"), where("business_id", "==", businessId), where("destination_branch_id", op, val), limit(300)),
            `internal_transfers:${businessId}:dst:${scopeKey}`,
            { cacheTier: "OPERATIONAL", ttlMs: 20_000, forceRefresh: Boolean(options?.forceRefresh), fallbackToCache: true, throwOnNetworkFailure: false }
          )
        ]);
        const deduped = new Map<string, InternalTransfer>();
        for (const snap of [primarySnap, srcSnap, dstSnap]) {
          for (const d of snap.docs) {
            if (!deduped.has(d.id)) {
              deduped.set(d.id, { id: d.id, ...d.data() } as InternalTransfer);
            }
          }
        }
        return Array.from(deduped.values()).sort(
          (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
      }

      const q = query(
        collection(db, "internal_transfers"),
        where("business_id", "==", businessId),
        limit(300)
      );
      const snap = await resilientGetDocs(q, `internal_transfers:${businessId}:tenant`, {
        cacheTier: "OPERATIONAL",
        ttlMs: 20_000,
        forceRefresh: Boolean(options?.forceRefresh),
        fallbackToCache: true,
        throwOnNetworkFailure: false
      });
      if (snap.empty) return [];
      const list = snap.docs.map(
        (d) => ({ id: d.id, ...d.data() } as InternalTransfer)
      );
      // Sort newest first
      return list.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        markFirestoreQuotaExceeded();
        console.warn("[CashManagementRepository] Quota Firestore atteint lors de la lecture de internal_transfers; mode cache actif.");
      } else {
        console.warn("[CashManagementRepository] internal_transfers read notice:", err);
      }
      return [];
    }
  }

  /**
   * GATE TILL-04C: Reads internal transfers strictly through the server-authoritative
   * visibility endpoint (`/api/cash/transfers/internal/visible`), preventing any inter-teller
   * leakage inside the same branch.
   */
  static async getVisibleTransfers(
    businessId: string,
    options?: { status?: string; limit?: number }
  ): Promise<InternalTransfer[]> {
    if (!businessId) return [];
    const params = new URLSearchParams();
    if (options?.status) params.set("status", options.status);
    if (options?.limit) params.set("limit", String(options.limit));
    const qs = params.toString() ? `?${params.toString()}` : "";
    const payload = await safeFetchJson<{
      success: boolean;
      transfers: InternalTransfer[];
    }>(`/api/cash/transfers/internal/visible${qs}`, {
      method: "GET",
      headers: {
        "x-business-id": businessId
      }
    });
    return Array.isArray(payload?.transfers) ? payload.transfers : [];
  }

  static async saveTransfer(_transfer: InternalTransfer): Promise<void> {
    throw new Error(
      "[INTERNAL_TRANSFER_CLIENT_WRITE_DISABLED] La modification directe d'un transfert interne depuis le Client SDK est interdite. Utilisez /api/transfers/internal/*."
    );
  }

  /**
   * Read-only tenant-scoped Firestore fetch for Till Statement reconstruction
   * (used strictly as a preview fallback when Admin SDK backend returns 503).
   * Enforces strict tenant ownership check and propagates Firestore errors (fail-closed, never returns silent 0).
   */
  static async getTillStatementSources(
    tillId: string,
    businessId: string,
    options?: CashReadScopeOptions
  ): Promise<{
    till: CashTill;
    ledgerTransactions: LedgerTransaction[];
    tellerTransactions: TellerTransaction[];
    internalTransfers: InternalTransfer[];
    sessions: TillSession[];
  }> {
    const cleanTillId = (tillId || "").trim();
    const cleanBusinessId = (businessId || "").trim();
    if (!db || !cleanTillId || !cleanBusinessId) {
      throw new Error("Paramètres de caisse ou d'entreprise invalides pour la lecture du relevé.");
    }

    const tillSnap = await getDoc(doc(db, "cash_tills", cleanTillId));
    if (!tillSnap.exists()) {
      throw new Error(`Caisse introuvable [${cleanTillId}].`);
    }
    const till = { id: tillSnap.id, ...tillSnap.data() } as CashTill;
    if (till.business_id !== cleanBusinessId) {
      throw new Error("Accès inter-tenant refusé pour le relevé de cette caisse.");
    }

    const { constraints } = buildBranchScopeConstraints(options);
    const scopedBranch = typeof options?.branchId === "string" ? options.branchId.trim() : "";

    const [glSnap, ttxSnap, trfPrimarySnap, trfSrcSnap, trfDstSnap, sessSnap] = await Promise.all([
      getDocs(query(collection(db, "ledger_transactions"), where("business_id", "==", cleanBusinessId), ...constraints)),
      getDocs(query(collection(db, "teller_transactions"), where("business_id", "==", cleanBusinessId), ...constraints)),
      getDocs(query(collection(db, "internal_transfers"), where("business_id", "==", cleanBusinessId), ...constraints)),
      scopedBranch
        ? getDocs(query(collection(db, "internal_transfers"), where("business_id", "==", cleanBusinessId), where("source_branch_id", "==", scopedBranch)))
        : Promise.resolve({ docs: [] } as any),
      scopedBranch
        ? getDocs(query(collection(db, "internal_transfers"), where("business_id", "==", cleanBusinessId), where("destination_branch_id", "==", scopedBranch)))
        : Promise.resolve({ docs: [] } as any),
      getDocs(query(collection(db, "till_sessions"), where("business_id", "==", cleanBusinessId), ...constraints))
    ]);

    const trfMap = new Map<string, InternalTransfer>();
    for (const s of [trfPrimarySnap, trfSrcSnap, trfDstSnap]) {
      for (const d of s.docs) {
        if (!trfMap.has(d.id)) {
          trfMap.set(d.id, { id: d.id, ...d.data() } as InternalTransfer);
        }
      }
    }

    return {
      till,
      ledgerTransactions: glSnap.docs.map((d) => ({ id: d.id, ...d.data() } as LedgerTransaction)),
      tellerTransactions: ttxSnap.docs.map((d) => ({ id: d.id, ...d.data() } as TellerTransaction)),
      internalTransfers: Array.from(trfMap.values()),
      sessions: sessSnap.docs.map((d) => ({ id: d.id, ...d.data() } as TillSession))
    };
  }

  static async assignTillTeller(tillId: string, tellerId: string, tellerName: string): Promise<void> {
    if (!tillId) return;
    await safeFetchJson(`/api/cash/tills/${encodeURIComponent(tillId)}/assign`, {
      method: "POST",
      headers: { "x-idempotency-key": `till_assign_${tillId}_${tellerId}_${Date.now()}` },
      body: JSON.stringify({ tellerId, tellerName })
    });
    clearResilientCache("cash_tills");
  }

  // --- AUTO PROVISIONING & ASSIGNMENT WITH EXISTING EMPLOYEES (SERVER-SIDE ADMIN SDK PATH - PHASE D2) ---
  static PROVISIONING_API_ENDPOINT = "/api/cash/tills/auto-provision";

  static async autoProvisionTillsForBusiness(
    businessId: string,
    branchId?: string,
    initialEmployees?: Employee[]
  ): Promise<{
    tillsCreated: number;
    safesCreated: number;
    existingTillsCount?: number;
    existingSafesCount?: number;
    totalTills: number;
    tills: CashTill[];
    safes: BranchSafe[];
    createdTills?: CashTill[];
    existingTills?: CashTill[];
  }> {
    if (!businessId || typeof businessId !== "string" || !businessId.trim()) {
      const err: any = new Error("INVALID_BUSINESS_ID: Un identifiant d'entreprise valide est requis.");
      err.code = "INVALID_BUSINESS_ID";
      throw err;
    }

    const cleanBusinessId = businessId.trim();
    const cleanBranchId =
      typeof branchId === "string" && branchId.trim() ? branchId.trim() : undefined;

    try {
      // 1. Gather candidate employees from initialEmployees and (only if role is authorized) EmployeeRepository
      let candidateEmployees: Employee[] =
        Array.isArray(initialEmployees) && initialEmployees.length > 0 ? [...initialEmployees] : [];

      const canReadEmployeeDirectory =
        typeof EmployeeRepository.canListAll === "function"
          ? EmployeeRepository.canListAll()
          : true;

      if (canReadEmployeeDirectory) {
        const firestoreEmployees = await EmployeeRepository.listAll(cleanBusinessId);
        if (firestoreEmployees && firestoreEmployees.length > 0) {
          const existingIds = new Set(candidateEmployees.map((e) => e.id));
          for (const fe of firestoreEmployees) {
            if (!existingIds.has(fe.id)) {
              candidateEmployees.push(fe);
              existingIds.add(fe.id);
            }
          }
        }
      }

      // Filter candidate employees using authoritative EmployeeCashEligibilityService
      const activeEmployees = candidateEmployees.filter((e) => {
        const eligibility = EmployeeCashEligibilityService.isEligibleForTillAssignment(
          e,
          [],
          "HTG",
          cleanBusinessId
        );
        return eligibility.isEligible;
      });

      // 2. Obtain verified Firebase ID token (zero unauthenticated or client-side write fallback)
      const { auth } = await import("../lib/firebase");
      const currentUser = auth?.currentUser;
      const token = currentUser ? await currentUser.getIdToken() : "";

      if (!token) {
        const authErr: any = new Error(
          "UNAUTHORIZED: Authentification requise pour le provisionnement automatique des caisses."
        );
        authErr.code = "UNAUTHORIZED";
        authErr.status = 401;
        throw authErr;
      }

      // 3. Invoke controlled server-side endpoint (Firebase Admin SDK)
      const response = await fetch(this.PROVISIONING_API_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "x-business-id": cleanBusinessId
        },
        body: JSON.stringify({
          businessId: cleanBusinessId,
          ...(cleanBranchId ? { branchId: cleanBranchId } : {}),
          initialEmployees: activeEmployees
        })
      });

      let payload: any = null;
      const rawText = await response.text();
      if (rawText && rawText.trim().startsWith("{")) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          payload = null;
        }
      }

      if (!response.ok || !payload || payload.success !== true) {
        const errCode = payload?.error || payload?.code || `HTTP_${response.status}`;
        const errMsg =
          payload?.message ||
          payload?.error ||
          `Échec du provisionnement serveur (HTTP ${response.status}).`;
        const serverErr: any = new Error(errMsg);
        serverErr.code = errCode;
        serverErr.status = response.status;
        throw serverErr;
      }

      clearResilientCache(cleanBusinessId);
      return {
        tillsCreated: Number(payload.tillsCreated ?? 0),
        safesCreated: Number(payload.safesCreated ?? 0),
        existingTillsCount: Number(payload.existingTillsCount ?? 0),
        existingSafesCount: Number(payload.existingSafesCount ?? 0),
        totalTills: Number(
          payload.totalTills ?? (Array.isArray(payload.tills) ? payload.tills.length : 0)
        ),
        tills: Array.isArray(payload.tills) ? payload.tills : [],
        safes: Array.isArray(payload.safes) ? payload.safes : [],
        createdTills: Array.isArray(payload.createdTills) ? payload.createdTills : [],
        existingTills: Array.isArray(payload.existingTills) ? payload.existingTills : []
      };
    } catch (err) {
      console.warn("[CashManagementRepository.autoProvisionTillsForBusiness] Warning:", err);
      throw err;
    }
  }
}
