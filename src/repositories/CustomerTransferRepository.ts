import { db } from "../lib/firebase";
import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  query,
  where,
  orderBy,
  limit
} from "firebase/firestore";
import { CustomerTransfer } from "../types/cashManagement";

export interface CustomerTransferReadScopeOptions {
  role?: string | null;
  branchId?: string;
  branchIds?: string[];
}

const TENANT_WIDE_CUSTOMER_TRANSFER_ROLES = new Set([
  "SUPER_ADMIN",
  "OWNER",
  "OWNER_ADMIN",
  "ADMIN",
  "ACCOUNTANT",
  "AUDITOR"
]);

function normalizeBranchIds(options?: CustomerTransferReadScopeOptions): string[] {
  const result = new Set<string>();
  const single = typeof options?.branchId === "string" ? options.branchId.trim() : "";
  if (single) result.add(single);
  if (Array.isArray(options?.branchIds)) {
    for (const raw of options.branchIds) {
      const clean = String(raw || "").trim();
      if (clean) result.add(clean);
    }
  }
  return Array.from(result).slice(0, 30);
}

/**
 * Resolves Firestore branch constraints for customer_transfers reads aligned with TILL-02C rules.
 * Fails closed for branch-scoped or unknown roles when no branch scope is available (zero tenant-wide fallback).
 */
export function resolveCustomerTransferBranchConstraints(
  options?: CustomerTransferReadScopeOptions
): any[] {
  const branches = normalizeBranchIds(options);
  if (branches.length === 1) {
    return [where("branch_id", "==", branches[0])];
  }
  if (branches.length > 1) {
    return [where("branch_id", "in", branches)];
  }

  const roleUpper = String(options?.role || "").trim().toUpperCase();
  if (TENANT_WIDE_CUSTOMER_TRANSFER_ROLES.has(roleUpper)) {
    return [];
  }

  throw new Error(
    `[CUSTOMER_TRANSFER_BRANCH_SCOPE_REQUIRED] Périmètre de succursale requis pour lire customer_transfers (rôle: ${roleUpper || "UNKNOWN"}).`
  );
}

export class CustomerTransferRepository {
  private static COLLECTION = "customer_transfers";

  static async getByReference(
    business_id: string,
    reference: string,
    options?: CustomerTransferReadScopeOptions
  ): Promise<CustomerTransfer | null> {
    if (!db || !business_id || !reference) return null;
    const branchConstraints = resolveCustomerTransferBranchConstraints(options);
    try {
      const q = query(
        collection(db, this.COLLECTION),
        where("business_id", "==", business_id),
        where("reference", "==", reference.trim().toUpperCase()),
        ...branchConstraints,
        limit(1)
      );
      const snap = await getDocs(q);
      if (snap.empty) return null;
      const doc = snap.docs[0];
      return { id: doc.id, ...doc.data() } as CustomerTransfer;
    } catch (err) {
      console.error("Firestore getByReference error:", err);
      return null;
    }
  }

  static async getById(id: string): Promise<CustomerTransfer | null> {
    if (!db || !id) return null;
    try {
      const ref = doc(db, this.COLLECTION, id);
      const snap = await getDoc(ref);
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() } as CustomerTransfer;
    } catch (err) {
      console.error("Firestore getById error:", err);
      return null;
    }
  }

  static async save(transfer: CustomerTransfer): Promise<void> {
    if (!db || !transfer.id) return;
    try {
      const ref = doc(db, this.COLLECTION, transfer.id);
      await setDoc(ref, transfer, { merge: true });
    } catch (err) {
      console.error("Firestore save customer transfer error:", err);
      throw err;
    }
  }

  static async getRecent(
    business_id: string,
    count: number = 20,
    options?: CustomerTransferReadScopeOptions
  ): Promise<CustomerTransfer[]> {
    if (!db || !business_id) return [];
    const branchConstraints = resolveCustomerTransferBranchConstraints(options);
    try {
      const q = query(
        collection(db, this.COLLECTION),
        where("business_id", "==", business_id),
        ...branchConstraints,
        orderBy("created_at", "desc"),
        limit(count)
      );
      const snap = await getDocs(q);
      return snap.docs.map(d => ({ id: d.id, ...d.data() } as CustomerTransfer));
    } catch (err) {
      console.error("Firestore getRecent customer transfers error:", err);
      return [];
    }
  }
}
