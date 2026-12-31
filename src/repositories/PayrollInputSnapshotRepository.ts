/**
 * FINOPS ERP — Phase 3: Payroll Input Snapshot Repository
 * Repository Pattern encapsulation for Firestore `businesses/{businessId}/payroll_input_snapshots`
 */

import { db, auth } from "../lib/firebase";
import { safeFetchJson } from "../utils/safeFetch";
import {
  doc,
  getDoc,
  setDoc,
  collection,
  getDocs,
  query,
  where,
  writeBatch,
  serverTimestamp,
} from "firebase/firestore";
import { PayrollInputSnapshot } from "../types";

const PRIMARY_COLLECTION = "payroll_input_snapshots";
const LEGACY_COLLECTION = "payroll_inputs_snapshots";

export class PayrollInputSnapshotRepository {
  /**
   * LOT R3-D: Creates the single server-authoritative immutable snapshot via
   * POST /api/payroll/cycles/:cycleId/snapshot (deterministic ID, SHA-256 hash, Admin SDK).
   */
  public static async createAuthoritativeSnapshotViaApi(
    businessId: string,
    cycleId: string
  ): Promise<{ replayed: boolean; snapshot: any }> {
    if (!auth?.currentUser) {
      throw new Error("Authentification requise pour créer un snapshot de paie autoritaire.");
    }
    return safeFetchJson<{ replayed: boolean; snapshot: any }>(
      `/api/payroll/cycles/${encodeURIComponent(cycleId)}/snapshot`,
      {
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ businessId }),
      }
    );
  }

  /**
   * Save a single client preview snapshot (create-only, deterministic ID, no Date.now() collision,
   * never marked authoritative — sealing exclusively consumes server-created authoritative snapshots).
   */
  public static async saveSnapshot(arg1: any, arg2?: any): Promise<void> {
    let businessId: string;
    let snapshot: PayrollInputSnapshot;

    if (typeof arg1 === "string" && arg2) {
      businessId = arg1;
      snapshot = arg2;
    } else {
      snapshot = arg1;
      businessId = snapshot?.business_id || (snapshot as any)?.businessId || "";
    }

    if (!snapshot?.id) return;
    try {
      const primaryRef = doc(db, PRIMARY_COLLECTION, snapshot.id);
      const existingSnap = await getDoc(primaryRef);
      if (existingSnap.exists()) {
        // Immutable: never overwrite or create contradictory timestamped duplicates
        return;
      }

      const immutablePayload = {
        ...snapshot,
        id: snapshot.id,
        business_id: businessId,
        businessId,
        authoritative: false,
        source: "CLIENT_PREVIEW",
        immutable: true,
        createdAt: (snapshot as any).createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        server_updated_at: serverTimestamp(),
      };

      await setDoc(primaryRef, immutablePayload);
    } catch (err) {
      console.error("[PayrollInputSnapshotRepository] Error saving snapshot:", err);
      throw err;
    }
  }

  /**
   * Save batch client preview snapshots (create-only, deterministic IDs, no Date.now() suffixes).
   */
  public static async saveSnapshots(businessId: string, snapshots: PayrollInputSnapshot[]): Promise<void> {
    if (!businessId || !snapshots || snapshots.length === 0) return;
    try {
      const batch = writeBatch(db);
      const nowIso = new Date().toISOString();

      snapshots.forEach((snap) => {
        const payload = {
          ...snap,
          id: snap.id,
          authoritative: false,
          source: "CLIENT_PREVIEW",
          immutable: true,
          business_id: businessId,
          businessId,
          createdAt: (snap as any).createdAt || nowIso,
          updatedAt: nowIso,
        };
        const primaryRef = doc(db, PRIMARY_COLLECTION, snap.id);
        batch.set(primaryRef, payload);
      });

      await batch.commit();
    } catch (err) {
      console.error("[PayrollInputSnapshotRepository] Error saving batch snapshots:", err);
      throw err;
    }
  }

  /**
   * Fetch snapshot by ID
   */
  public static async getSnapshot(businessId: string, snapshotId: string): Promise<PayrollInputSnapshot | null> {
    if (!businessId || !snapshotId) return null;
    try {
      const docRef = doc(db, PRIMARY_COLLECTION, snapshotId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        return { id: snap.id, ...snap.data() } as PayrollInputSnapshot;
      }

      // Fallback check legacy collection
      const legacyRef = doc(db, LEGACY_COLLECTION, snapshotId);
      const legacySnap = await getDoc(legacyRef);
      if (legacySnap.exists()) {
        return { id: legacySnap.id, ...legacySnap.data() } as PayrollInputSnapshot;
      }

      return null;
    } catch (err) {
      console.error("[PayrollInputSnapshotRepository] Error fetching snapshot:", err);
      return null;
    }
  }

  /**
   * Fetch all snapshots for a specific payroll cycle
   */
  public static async getSnapshotsByCycle(businessId: string, cycleId: string): Promise<PayrollInputSnapshot[]> {
    if (!businessId || !cycleId) return [];
    try {
      const q = query(collection(db, PRIMARY_COLLECTION), where("business_id", "==", businessId));
      const snapshotDocs = await getDocs(q);
      const results: PayrollInputSnapshot[] = [];

      snapshotDocs.forEach((d) => {
        const data = d.data() as PayrollInputSnapshot;
        if (data.payroll_cycle_id === cycleId || data.cycleId === cycleId) {
          results.push({ id: d.id, ...data });
        }
      });

      if (results.length > 0) return results;

      // Fallback to legacy collection if primary has no entries
      const qLegacy = query(collection(db, LEGACY_COLLECTION), where("business_id", "==", businessId));
      const legacyDocs = await getDocs(qLegacy);
      legacyDocs.forEach((d) => {
        const data = d.data() as PayrollInputSnapshot;
        if (data.payroll_cycle_id === cycleId || data.cycleId === cycleId) {
          results.push({ id: d.id, ...data });
        }
      });

      return results;
    } catch (err) {
      console.error("[PayrollInputSnapshotRepository] Error fetching snapshots by cycle:", err);
      return [];
    }
  }

  /**
   * Lot D: Snapshots are immutable upon creation (`allow update, delete: if false` in firestore.rules).
   * Locking is enforced server-side during atomic cycle sealing; client-side mutation is intentionally disabled.
   */
  public static async lockSnapshotsForCycle(_businessId: string, _cycleId: string): Promise<void> {
    // No-op on Client SDK: snapshots are create-only immutable records.
    return;
  }
}
