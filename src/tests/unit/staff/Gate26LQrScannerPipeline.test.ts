import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { verifyScannedBadgeSecurity } from "../../../domains/attendance/clientActorResolver";
import { findEmployeeByQrPayload } from "../../../lib/attendanceSSOT";

describe("Gate 26L — QR Scanner Detection-to-Check-In Pipeline Verification", () => {
  const cameraSrc = fs.readFileSync(
    path.resolve("src/components/attendance/CameraQrScanner.tsx"),
    "utf8"
  );
  const kioskSrc = fs.readFileSync(
    path.resolve("src/components/attendance/UnifiedAttendanceKioskModal.tsx"),
    "utf8"
  );
  const viteSrc = fs.readFileSync(path.resolve("vite.config.ts"), "utf8");

  it("1. CameraQrScanner stabilizes onScanSuccess/onScanError via refs so parent re-renders never restart camera", () => {
    expect(cameraSrc).toContain("const onScanSuccessRef = useRef(onScanSuccess);");
    expect(cameraSrc).toContain("const onScanErrorRef = useRef(onScanError);");
    expect(cameraSrc).toContain("onScanSuccessRef.current(cleanText);");
    expect(cameraSrc).toMatch(/const handleDecoded = useCallback\([\s\S]*?\}, \[\]\);/);
    // Camera init effect must not depend on inline onScanSuccess prop
    expect(cameraSrc).not.toMatch(/useCallback\([\s\S]*?onScanSuccess\([\s\S]*?\}, \[onScanSuccess\]\);/);
  });

  it("2. CameraQrScanner caches BarcodeDetector instance instead of allocating 60x/sec and clears timers on unmount", () => {
    expect(cameraSrc).toContain("const barcodeDetectorRef = useRef<any | null>(null);");
    expect(cameraSrc).toContain("if (!barcodeDetectorRef.current)");
    expect(cameraSrc).toContain("clearTimeout(scanSuccessTimerRef.current);");
    expect(cameraSrc).toContain("const availableDevicesRef = useRef<MediaDeviceInfo[]>([]);");
  });

  it("3. UnifiedAttendanceKioskModal enforces synchronous single-flight lock and idempotencyKey reuse on check-in/check-out", () => {
    expect(kioskSrc).toContain("const isProcessingRef = useRef(false);");
    expect(kioskSrc).toContain("if (isProcessingRef.current)");
    expect(kioskSrc).toContain("const pendingIdempotencyKeysRef = useRef<Map<string, string>>(new Map());");
    expect(kioskSrc).toContain("idempotencyKey: scanIdempotencyKey");
    expect(kioskSrc).toContain("idempotencyKey: scanIdempotencyKeyOut");
    expect(kioskSrc).toContain("if (!isUncertainAttendanceError(err))");
    expect(kioskSrc).toMatch(/finally\s*\{\s*isProcessingRef\.current = false;\s*setIsProcessing\(false\);/);
  });

  it("4. UnifiedAttendanceKioskModal accepts exact BadgeAdminService v2 QR JSON payload and rejects invalid signatures", () => {
    const emp = {
      id: "emp_g26l_1",
      business_id: "biz_g26l",
      branchId: "br_1",
      name: "Test Employee",
      role: "EMPLOYEE",
      status: "ACTIVE",
    } as any;
    const validBadge = {
      id: "bdg_g26l_1",
      employeeId: emp.id,
      business_id: emp.business_id,
      status: "ACTIVE",
      signature: "sig_valid_hmac_256_abc",
      expiresAt: new Date(Date.now() + 86400_000 * 30).toISOString(),
    };
    const qrPayload = JSON.stringify({
      badge_id: validBadge.id,
      employee_id: emp.id,
      business_id: emp.business_id,
      branch_id: emp.branchId,
      role: emp.role,
      nonce: "nonce_test_123",
      v: 2,
      signature: validBadge.signature,
    });
    const parsed = JSON.parse(qrPayload);
    const foundEmp = findEmployeeByQrPayload(parsed.employee_id, [emp]);
    expect(foundEmp?.id).toBe(emp.id);

    const validResult = verifyScannedBadgeSecurity({
      emp,
      activeBadge: validBadge,
      allEmployeeBadges: [validBadge],
      signature: parsed.signature,
      payloadBusinessId: parsed.business_id,
      currentBusinessId: emp.business_id,
      requireSignature: true,
    });
    expect(validResult.valid).toBe(true);

    const invalidResult = verifyScannedBadgeSecurity({
      emp,
      activeBadge: validBadge,
      allEmployeeBadges: [validBadge],
      signature: "tampered_sig",
      payloadBusinessId: parsed.business_id,
      currentBusinessId: emp.business_id,
      requireSignature: true,
    });
    expect(invalidResult.valid).toBe(false);
    expect(invalidResult.reasonCode).toBe("INVALID_SIGNATURE");
  });

  it("5. Vite config keeps holdUntilCrawlEnd=false and deduplicates React/ReactDOM", () => {
    expect(viteSrc).toContain("holdUntilCrawlEnd: false");
    expect(viteSrc).not.toContain("holdUntilCrawlEnd: true");
    expect(viteSrc).toContain("'react'");
    expect(viteSrc).toContain("'react-dom'");
  });
});
