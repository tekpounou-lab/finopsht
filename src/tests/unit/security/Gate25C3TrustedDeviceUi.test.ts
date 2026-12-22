import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  describeDeviceBindingStatus,
  TrustedDeviceClient
} from "../../../services/security/TrustedDeviceClient";

describe("Gate 25C-3 — TrustedDeviceClient & UI Contract", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    TrustedDeviceClient.resetLocalState();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("maps every device binding state accurately without misleading labels", () => {
    expect(describeDeviceBindingStatus(null).label).toBe("Appareil non enregistré");
    expect(describeDeviceBindingStatus({ status: "PENDING", scope: "OPERATIONAL" })).toMatchObject({
      tone: "amber",
      label: "En attente d'approbation"
    });
    expect(describeDeviceBindingStatus({ status: "APPROVED", scope: "PERSONAL_ONLY" })).toMatchObject({
      tone: "sky",
      label: "Consultation personnelle uniquement"
    });
    expect(describeDeviceBindingStatus({ status: "APPROVED", scope: "OPERATIONAL" })).toMatchObject({
      tone: "emerald",
      label: "Appareil opérationnel approuvé"
    });
    expect(describeDeviceBindingStatus({ status: "REVOKED", scope: "OPERATIONAL" })).toMatchObject({
      tone: "rose",
      label: "Appareil révoqué"
    });
    expect(describeDeviceBindingStatus({ status: "REJECTED", scope: "OPERATIONAL" })).toMatchObject({
      tone: "rose",
      label: "Demande refusée"
    });
  });

  it("uses credentials:include and surfaces REAUTH_REQUIRED / DEVICE_LIMIT_EXCEEDED cleanly", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "REAUTH_REQUIRED", message: "Réauth requise" }), {
        status: 401,
        headers: { "Content-Type": "application/json" }
      })
    ).mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "DEVICE_LIMIT_EXCEEDED", message: "Max 2" }), {
        status: 409,
        headers: { "Content-Type": "application/json" }
      })
    );
    globalThis.fetch = fetchMock as any;

    const fakeUser = {
      uid: "u_test",
      getIdToken: vi.fn(async () => "tok_fresh")
    } as any;

    const r1 = await TrustedDeviceClient.approve(fakeUser, "b_1", "OPERATIONAL");
    expect(r1.ok).toBe(false);
    expect(r1.httpStatus).toBe(401);
    expect(r1.code).toBe("REAUTH_REQUIRED");
    expect(fetchMock.mock.calls[0][1].credentials).toBe("include");

    const r2 = await TrustedDeviceClient.approve(fakeUser, "b_2", "OPERATIONAL");
    expect(r2.ok).toBe(false);
    expect(r2.httpStatus).toBe(409);
    expect(r2.code).toBe("DEVICE_LIMIT_EXCEEDED");
  });

  it("never stores device or kiosk secrets in localStorage/sessionStorage across new UI modules", () => {
    const files = [
      "src/services/security/TrustedDeviceClient.ts",
      "src/components/security/DeviceApprovalPanel.tsx",
      "src/components/attendance/UnifiedAttendanceKioskModal.tsx"
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(content, `${rel} must not call localStorage.setItem`).not.toMatch(/localStorage\.setItem/);
      expect(content, `${rel} must not call sessionStorage.setItem`).not.toMatch(/sessionStorage\.setItem/);
    }
    const kioskModal = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/attendance/UnifiedAttendanceKioskModal.tsx"),
      "utf8"
    );
    expect(kioskModal).toContain("getCurrentKioskStatus");
    expect(kioskModal).toContain("BORNE RÉVOQUÉE");
    expect(kioskModal).toContain("NON ENRÔLÉE");
    expect(kioskModal).not.toContain(">\n                  ONLINE\n");
  });
});
