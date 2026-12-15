import { describe, it, expect } from "vitest";
import {
  scopeTransferContainers,
  validateInternalTransferSubmission,
} from "../../../components/cash/InternalTransferDialog";

describe("Gate 6 — InternalTransferDialog Product Recovery (P1 Blocker + Fail-Closed Branch Scope)", () => {
  it("excludes untagged (missing branch_id) and foreign-branch containers for branch-scoped tellers", () => {
    const containers = [
      { id: "c_match", branch_id: "br_pap" },
      { id: "c_other", branch_id: "br_cap" },
      { id: "c_untagged", branch_id: undefined },
      { id: "c_empty", branch_id: "" },
    ];
    const scoped = scopeTransferContainers(containers, true, "br_pap");
    expect(scoped.map((c) => c.id)).toEqual(["c_match"]);
  });

  it("returns empty list when branch-scoped teller has no actorBranchId", () => {
    const containers = [{ id: "c_1", branch_id: "br_pap" }];
    expect(scopeTransferContainers(containers, true, "")).toEqual([]);
  });

  it("allows OWNER/MANAGER (non-branch-scoped teller) to see all tenant containers", () => {
    const containers = [
      { id: "c_1", branch_id: "br_pap" },
      { id: "c_2", branch_id: "br_cap" },
    ];
    expect(scopeTransferContainers(containers, false, "").map((c) => c.id)).toEqual(["c_1", "c_2"]);
  });

  it("blocks submission when sourceId or destId is empty (prevents stale async mount HTTP 400)", () => {
    const errSource = validateInternalTransferSubmission({
      canInitiateTransfer: true,
      normalizedRole: "OWNER",
      isBranchScopedTeller: false,
      actorBranchId: "br_pap",
      sourceType: "SAFE",
      sourceId: "",
      destType: "TILL",
      destId: "till_1",
      currency: "HTG",
      amountCents: 10000,
    });
    expect(errSource).toContain("source");

    const errDest = validateInternalTransferSubmission({
      canInitiateTransfer: true,
      normalizedRole: "OWNER",
      isBranchScopedTeller: false,
      actorBranchId: "br_pap",
      sourceType: "SAFE",
      sourceId: "safe_1",
      destType: "TILL",
      destId: "",
      currency: "HTG",
      amountCents: 10000,
    });
    expect(errDest).toContain("destination");
  });

  it("blocks cross-currency mismatch between source container, destination container, and transfer currency", () => {
    const errCross = validateInternalTransferSubmission({
      canInitiateTransfer: true,
      normalizedRole: "OWNER",
      isBranchScopedTeller: false,
      actorBranchId: "br_pap",
      sourceType: "SAFE",
      sourceId: "safe_usd",
      destType: "TILL",
      destId: "till_htg",
      currency: "USD",
      amountCents: 5000,
      sourceCurrency: "USD",
      destCurrency: "HTG",
    });
    expect(errCross).toContain("Incompatibilité de devises");

    const errPayloadCurrency = validateInternalTransferSubmission({
      canInitiateTransfer: true,
      normalizedRole: "OWNER",
      isBranchScopedTeller: false,
      actorBranchId: "br_pap",
      sourceType: "SAFE",
      sourceId: "safe_usd",
      destType: "TILL",
      destId: "till_usd",
      currency: "HTG",
      amountCents: 5000,
      sourceCurrency: "USD",
      destCurrency: "USD",
    });
    expect(errPayloadCurrency).toContain("HTG");
    expect(errPayloadCurrency).toContain("USD");
  });

  it("accepts a valid same-currency USD internal transfer", () => {
    const err = validateInternalTransferSubmission({
      canInitiateTransfer: true,
      normalizedRole: "HEAD_TELLER",
      isBranchScopedTeller: true,
      actorBranchId: "br_pap",
      sourceType: "SAFE",
      sourceId: "safe_usd",
      destType: "TILL",
      destId: "till_usd",
      currency: "USD",
      amountCents: 25000,
      sourceCurrency: "USD",
      destCurrency: "USD",
    });
    expect(err).toBeNull();
  });

  it("fails closed for unauthorized or unknown roles", () => {
    const err = validateInternalTransferSubmission({
      canInitiateTransfer: false,
      normalizedRole: "ACCOUNTANT",
      isBranchScopedTeller: false,
      actorBranchId: "br_pap",
      sourceType: "SAFE",
      sourceId: "safe_1",
      destType: "TILL",
      destId: "till_1",
      currency: "HTG",
      amountCents: 10000,
    });
    expect(err).toContain("Accès refusé");
  });
});
