import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockDocs, capturedQueries } = vi.hoisted(() => ({
  mockDocs: new Map<string, Record<string, any>>(),
  capturedQueries: [] as Array<{ path: string; constraints: any[] }>
}));

vi.mock("../../../lib/firebase", () => ({
  db: { __mockDb: true }
}));

vi.mock("firebase/firestore", () => ({
  collection: vi.fn((_db, path: string) => ({ path })),
  doc: vi.fn((_db, col: string, id: string) => ({ id, path: `${col}/${id}` })),
  where: vi.fn((field: string, op: string, value: any) => ({ type: "where", field, op, value })),
  orderBy: vi.fn((field: string, dir: string) => ({ type: "orderBy", field, dir })),
  limit: vi.fn((n: number) => ({ type: "limit", n })),
  query: vi.fn((colRef: any, ...constraints: any[]) => ({ path: colRef.path, constraints })),
  getDoc: vi.fn(async () => ({ exists: () => false })),
  setDoc: vi.fn(async () => undefined),
  getDocs: vi.fn(async (q: any) => {
    capturedQueries.push({ path: q.path, constraints: q.constraints });
    let rows: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [k, v] of mockDocs.entries()) {
      if (k.startsWith(`${q.path}/`)) {
        rows.push({ id: k.slice(q.path.length + 1), data: v });
      }
    }
    for (const c of q.constraints) {
      if (c.type === "where") {
        rows = rows.filter((r) => {
          const val = r.data[c.field];
          if (c.op === "==") return val === c.value;
          if (c.op === "in") return Array.isArray(c.value) && c.value.includes(val);
          return true;
        });
      }
    }
    const order = q.constraints.find((c: any) => c.type === "orderBy");
    if (order) {
      rows.sort((a, b) => {
        const av = String(a.data[order.field] || "");
        const bv = String(b.data[order.field] || "");
        return order.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
      });
    }
    const lim = q.constraints.find((c: any) => c.type === "limit");
    if (lim) rows = rows.slice(0, lim.n);
    return {
      empty: rows.length === 0,
      docs: rows.map((r) => ({ id: r.id, data: () => r.data }))
    };
  })
}));

import {
  CustomerTransferRepository,
  resolveCustomerTransferBranchConstraints
} from "../../../repositories/CustomerTransferRepository";

describe("GATE TILL-03E — CustomerTransferRepository Branch Scope Unit Tests", () => {
  const BIZ_A = "biz_a";
  const BIZ_B = "biz_b";

  beforeEach(() => {
    mockDocs.clear();
    capturedQueries.length = 0;

    mockDocs.set("customer_transfers/ct_a1", {
      id: "ct_a1",
      business_id: BIZ_A,
      branch_id: "br_a",
      reference: "TRF-AAA-111",
      status: "READY_FOR_PAYOUT",
      currency: "HTG",
      amount_cents: 10000,
      created_at: "2026-12-23T10:00:00Z"
    });
    mockDocs.set("customer_transfers/ct_b1", {
      id: "ct_b1",
      business_id: BIZ_A,
      branch_id: "br_b",
      reference: "TRF-BBB-222",
      status: "READY_FOR_PAYOUT",
      currency: "HTG",
      amount_cents: 20000,
      created_at: "2026-12-23T11:00:00Z"
    });
    mockDocs.set("customer_transfers/ct_bizb", {
      id: "ct_bizb",
      business_id: BIZ_B,
      branch_id: "br_a",
      reference: "TRF-ZZZ-999",
      status: "READY_FOR_PAYOUT",
      currency: "HTG",
      amount_cents: 30000,
      created_at: "2026-12-23T12:00:00Z"
    });
  });

  it("1. fails closed when branchId is missing for all branch-scoped or unknown roles (zero tenant-wide fallback)", async () => {
    for (const role of ["MANAGER", "HEAD_TELLER", "MASTER_HEAD_TELLER", "SENIOR_TELLER", "JUNIOR_TELLER", "TELLER", "", undefined]) {
      await expect(
        CustomerTransferRepository.getByReference(BIZ_A, "TRF-AAA-111", role ? { role } : undefined)
      ).rejects.toThrow(/CUSTOMER_TRANSFER_BRANCH_SCOPE_REQUIRED/);
      await expect(
        CustomerTransferRepository.getRecent(BIZ_A, 10, role ? { role } : undefined)
      ).rejects.toThrow(/CUSTOMER_TRANSFER_BRANCH_SCOPE_REQUIRED/);
    }
    expect(capturedQueries.length).toBe(0);
  });

  it("2. scopes JUNIOR_TELLER, SENIOR_TELLER, HEAD_TELLER, MANAGER, and allowlisted MASTER_HEAD_TELLER strictly to their branch(es)", async () => {
    for (const role of ["JUNIOR_TELLER", "SENIOR_TELLER", "HEAD_TELLER", "MANAGER"]) {
      const own = await CustomerTransferRepository.getByReference(BIZ_A, "trf-aaa-111", {
        role,
        branchId: "br_a"
      });
      expect(own?.id).toBe("ct_a1");

      // Reference existing in branch B must NOT leak
      const other = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-BBB-222", {
        role,
        branchId: "br_a"
      });
      expect(other).toBeNull();
    }

    // Multi-branch allowlist for MANAGER / MASTER_HEAD_TELLER
    const mhtMulti = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-BBB-222", {
      role: "MASTER_HEAD_TELLER",
      branchIds: ["br_a", "br_b"]
    });
    expect(mhtMulti?.id).toBe("ct_b1");
    const lastWhere = capturedQueries[capturedQueries.length - 1].constraints.find(
      (c: any) => c.type === "where" && c.field === "branch_id"
    );
    expect(lastWhere).toEqual({ type: "where", field: "branch_id", op: "in", value: ["br_a", "br_b"] });
  });

  it("3. returns null for non-existent reference and never reads across tenants", async () => {
    const missing = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-NOPE-000", {
      role: "JUNIOR_TELLER",
      branchId: "br_a"
    });
    expect(missing).toBeNull();

    const foreignTenant = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-ZZZ-999", {
      role: "OWNER"
    });
    expect(foreignTenant).toBeNull();
  });

  it("4. allows tenant-wide lookup only for authorized governance roles and ignores any arbitrary client boolean on MASTER_HEAD_TELLER", async () => {
    for (const role of ["OWNER", "ADMIN", "ACCOUNTANT", "AUDITOR", "SUPER_ADMIN"]) {
      const cross = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-BBB-222", { role });
      expect(cross?.id).toBe("ct_b1");
    }

    // Even if a caller passes a forged client boolean, MASTER_HEAD_TELLER without branchId/branchIds MUST fail closed
    await expect(
      CustomerTransferRepository.getByReference(BIZ_A, "TRF-BBB-222", {
        role: "MASTER_HEAD_TELLER",
        allowTenantWideMasterHeadTeller: true
      } as any)
    ).rejects.toThrow(/CUSTOMER_TRANSFER_BRANCH_SCOPE_REQUIRED/);
    expect(() =>
      resolveCustomerTransferBranchConstraints({
        role: "MASTER_HEAD_TELLER",
        allowTenantWideMasterHeadTeller: true
      } as any)
    ).toThrow(/CUSTOMER_TRANSFER_BRANCH_SCOPE_REQUIRED/);

    // MASTER_HEAD_TELLER with an authorized single branch is strictly limited to that branch
    const mhtSingle = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-AAA-111", {
      role: "MASTER_HEAD_TELLER",
      branchId: "br_a"
    });
    expect(mhtSingle?.id).toBe("ct_a1");
    const mhtCross = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-BBB-222", {
      role: "MASTER_HEAD_TELLER",
      branchId: "br_a"
    });
    expect(mhtCross).toBeNull();
  });

  it("5. scopes MANAGER multi-branch allowlist strictly to authorized branches and denies foreign branches", async () => {
    const mgrOk = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-BBB-222", {
      role: "MANAGER",
      branchIds: ["br_a", "br_b"]
    });
    expect(mgrOk?.id).toBe("ct_b1");

    // Branch C is outside allowlist -> zero leak
    mockDocs.set("customer_transfers/ct_c1", {
      id: "ct_c1",
      business_id: BIZ_A,
      branch_id: "br_c",
      reference: "TRF-CCC-333",
      status: "READY_FOR_PAYOUT",
      currency: "HTG",
      amount_cents: 15000,
      created_at: "2026-12-23T12:30:00Z"
    });
    const mgrDenied = await CustomerTransferRepository.getByReference(BIZ_A, "TRF-CCC-333", {
      role: "MANAGER",
      branchIds: ["br_a", "br_b"]
    });
    expect(mgrDenied).toBeNull();
  });

  it("6. scopes getRecent with business_id + branch_id + orderBy(created_at desc) matching deployed index CICAgNiryokK", async () => {
    const rows = await CustomerTransferRepository.getRecent(BIZ_A, 10, {
      role: "JUNIOR_TELLER",
      branchId: "br_a"
    });
    expect(rows.map((r) => r.id)).toEqual(["ct_a1"]);

    const q = capturedQueries[capturedQueries.length - 1];
    expect(q.constraints).toEqual([
      { type: "where", field: "business_id", op: "==", value: BIZ_A },
      { type: "where", field: "branch_id", op: "==", value: "br_a" },
      { type: "orderBy", field: "created_at", dir: "desc" },
      { type: "limit", n: 10 }
    ]);
  });
});
