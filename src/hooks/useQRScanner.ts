import { useState, useCallback, useRef } from "react";

const UNCERTAIN_ATTENDANCE_ERROR_CODES = new Set([
  "NETWORK_TIMEOUT",
  "NETWORK_UNAVAILABLE",
  "REQUEST_ABORTED",
  "PREVIEW_PROXY_503",
]);

/**
 * Determines whether an attendance request failure leaves the server outcome uncertain.
 * When uncertain (timeout, abort, network drop, 408/429/5xx), the caller MUST keep and
 * reuse the exact same idempotencyKey on retry so the server replays instead of duplicating.
 */
export function isUncertainAttendanceError(err: any): boolean {
  const code = String(err?.code || "").toUpperCase();
  if (UNCERTAIN_ATTENDANCE_ERROR_CODES.has(code)) return true;
  const status = typeof err?.status === "number" ? err.status : undefined;
  if (status === undefined) {
    // Plain network errors (e.g. TypeError: Failed to fetch) have no HTTP status
    return true;
  }
  return status === 408 || status === 429 || status >= 500;
}
import { Employee, AttendanceRecord, ERPEvent, ForensicLog, EmployeeBadge } from "../types";
import { queueAttendanceLog } from "../lib/offlineSync";
import { calculateAttendanceVariance, formatAttendanceVariance, getDeviceLocalDate, getDeviceLocalTime, getDeviceMetadata, normalizeDateStr, findEmployeeByQrPayload, findAttendanceRecordForEmployee } from "../lib/attendanceSSOT";
import { AttendanceRepository } from "../repositories/AttendanceRepository";
import { authorizeAttendanceAction } from "../domains/attendance/AttendanceAuthorizationService";
import {
  resolveClientAuthenticatedActor,
  toTrustedAttendanceTarget,
  verifyScannedBadgeSecurity
} from "../domains/attendance/clientActorResolver";

interface UseQRScannerProps {
  employees: Employee[];
  employeeBadges?: EmployeeBadge[];
  attendanceRecords: AttendanceRecord[];
  current_business_id: string;
  currentBranchId?: string | null;
  currentRole?: string | null;
  currentUser?: any;
  isOffline: boolean;
  onAddEvent?: (ev: ERPEvent) => void;
  onAddForensicLog?: (log: ForensicLog) => void;
  onUpdateAttendance?: (records: AttendanceRecord[]) => void;
  language?: string;
}

export function useQRScanner({
  employees,
  employeeBadges = [],
  attendanceRecords,
  current_business_id,
  currentBranchId,
  currentRole,
  currentUser,
  isOffline,
  onAddEvent,
  onAddForensicLog,
  onUpdateAttendance,
  language = "fr",
}: UseQRScannerProps) {
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [scannedQrString, setScannedQrString] = useState("");
  const [scannerFeedback, setScannerFeedback] = useState<{ status: string; message: string }>({
    status: "idle",
    message: "",
  });
  const [recentScans, setRecentScans] = useState<{ id: string; name: string; time: string; status: "IN" | "OUT" | "ERROR" }[]>([]);
  const [isMuted, setIsMuted] = useState(false);
  // Retains idempotency keys per in-flight/uncertain attempt so retries after timeouts cannot double-write
  const pendingIdempotencyKeysRef = useRef<Map<string, string>>(new Map());

  // Helper to generate system IP simulation
  const getLocalIP = () => "192.168.1." + Math.floor(Math.random() * 254 + 1);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => !prev);
  }, []);

  const openScanner = useCallback(() => {
    setIsScannerOpen(true);
    setIsCameraActive(true);
    setScannerFeedback({ status: "idle", message: "" });
  }, []);

  const closeScanner = useCallback(() => {
    setIsScannerOpen(false);
    setIsCameraActive(false);
    setScannedQrString("");
    setScannerFeedback({ status: "idle", message: "" });
  }, []);

  const addRecentScan = useCallback((name: string, status: "IN" | "OUT" | "ERROR") => {
    setRecentScans((prev) => {
      const newScan = {
        id: Math.random().toString(),
        name,
        time: new Date().toLocaleTimeString(),
        status,
      };
      return [newScan, ...prev].slice(0, 5);
    });
  }, []);

  const playBeep = useCallback((type: "success" | "error") => {
    if (isMuted) return;
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = type === "success" ? "sine" : "sawtooth";
      osc.frequency.setValueAtTime(type === "success" ? 880 : 220, ctx.currentTime);
      gain.gain.setValueAtTime(0.05, ctx.currentTime);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.15);
    } catch (e) {
      // AudioContext might be blocked/unsupported initially
    }
  }, [isMuted]);

  const processSecureScan = useCallback(
    async (mode: "IN" | "OUT" | "AUTO", qrString?: string) => {
      const payloadToProcess = qrString || scannedQrString;
      setScannerFeedback({
        status: "scanning",
        message:
          language === "fr"
            ? "Analyse autofocus de l'image..."
            : language === "ht"
            ? "Kalkile konsantre kòd..."
            : "Autofocus analyzing...",
      });
      setIsProcessing(true);

      if (!payloadToProcess.trim()) {
        playBeep("error");
        setScannerFeedback({
          status: "error",
          message:
            language === "fr"
              ? "Veuillez entrer ou charger une charge utile de badge QR."
              : language === "ht"
              ? "Tanpri antre oswa chaje yon kòd QR badge."
              : "Please enter or load a QR badge payload.",
        });
        setIsProcessing(false);
        return;
      }

      try {
        let employeeId = "";
        let businessId = "";
        let branchId = "";
        let role = "";
        let signature = "";
        let scannedBadgeId = "";

        // 1. Attempt JSON, Base64 JSON, or delimited payload parse
        try {
          let rawToParse = payloadToProcess.trim();
          if (rawToParse.startsWith("ey") && rawToParse.length > 20) {
            try {
              rawToParse = atob(rawToParse);
            } catch {}
          }
          const payloadObj = JSON.parse(rawToParse);
          if (typeof payloadObj === "object" && payloadObj !== null) {
            employeeId = String(payloadObj.employee_id || payloadObj.employeeId || payloadObj.id || payloadObj.empId || payloadObj.userId || "").trim();
            businessId = String(payloadObj.business_id || payloadObj.businessId || "").trim();
            branchId = String(payloadObj.branch_id || payloadObj.branchId || "").trim();
            role = String(payloadObj.role || "").trim();
            signature = String(payloadObj.signature || "").trim();
            scannedBadgeId = String(payloadObj.badge_id || payloadObj.badgeId || "").trim();
          } else if (typeof payloadObj === "string" || typeof payloadObj === "number") {
            employeeId = String(payloadObj).trim();
          }
        } catch {
          // Plain string or delimited fallback
          if (payloadToProcess.includes("::")) {
            const parts = payloadToProcess.split("::");
            if (parts[0] === "FINOPS" || parts[0] === "BADGE") {
              employeeId = parts[1] || "";
              businessId = parts[2] || "";
              signature = parts[3] || "";
            } else if (parts[0] === "HMAC") {
              employeeId = parts[1] || "";
            }
          } else {
            employeeId = payloadToProcess.replace(/^HMAC::/i, "").trim();
          }
        }

        if (!employeeId) {
          employeeId = payloadToProcess.trim();
        }

        const emp = findEmployeeByQrPayload(employeeId, employees);

        if (!emp) {
          playBeep("error");
          addRecentScan("INCONNU", "ERROR");
          setScannerFeedback({
            status: "error",
            message:
              language === "fr"
                ? `Identité non reconnue ("${employeeId.substring(0, 24)}"). Employé introuvable.`
                : `Unrecognized identity ("${employeeId.substring(0, 24)}"). Employee not found.`,
          });
          setIsProcessing(false);
          return;
        }

        const empBadgeList = employeeBadges.filter((b) => b.employeeId === emp.id);
        const activeBadge =
          (scannedBadgeId ? empBadgeList.find((b) => b.id === scannedBadgeId) : undefined) ||
          (signature
            ? empBadgeList.find(
                (b) =>
                  (typeof b.signature === "string" && b.signature.trim() === signature) ||
                  (typeof (b as any).tokenHash === "string" && String((b as any).tokenHash).trim() === signature)
              )
            : undefined) ||
          (!scannedBadgeId
            ? empBadgeList.find((b) => String((b as any).status || "").trim().toUpperCase() === "ACTIVE") ||
              empBadgeList[0]
            : undefined);
        const badgeSec = verifyScannedBadgeSecurity({
          emp,
          activeBadge,
          allEmployeeBadges: employeeBadges,
          signature,
          payloadBusinessId: businessId,
          currentBusinessId: current_business_id,
          requireSignature: true
        });
        if (!badgeSec.valid) {
          if (onAddForensicLog) {
            onAddForensicLog({
              id: "f_sec_" + Math.random().toString(36).substring(2, 9),
              timestamp: new Date().toISOString(),
              userId: currentUser?.id || "sys_kiosk",
              userName: currentUser?.name || "Borne Entrée Sécurisée",
              userRole: currentRole || "UNKNOWN",
              business_id: current_business_id || emp.business_id || "global",
              action: `ATTENDANCE_${badgeSec.reasonCode || "SECURITY_REJECTED"}`,
              beforeState: JSON.stringify({ current_business_id }),
              afterState: JSON.stringify({ attemptedPayload: payloadToProcess, targetEmp: emp.id }),
              ipAddress: getLocalIP(),
              userAgent: window.navigator.userAgent,
              signature: "threat_seal_" + Math.random().toString(36).substring(2, 8),
            });
          }
          playBeep("error");
          addRecentScan(emp.name || "INCONNU", "ERROR");
          setScannerFeedback({
            status: "breach",
            message: badgeSec.message || "Validation de sécurité du badge refusée.",
          });
          setIsProcessing(false);
          return;
        }

        const now = new Date();
        const devMeta = getDeviceMetadata();
        const timeStr = getDeviceLocalTime(now);
        const dateStr = getDeviceLocalDate(now);

        const exists = findAttendanceRecordForEmployee(emp, attendanceRecords, dateStr);
        let targetMode = mode;

        if (targetMode === "AUTO") {
          targetMode = exists && exists.checkIn && !exists.checkOut ? "OUT" : "IN";
        }

        const authenticatedActor = resolveClientAuthenticatedActor({
          currentUser,
          currentRole,
          currentBusinessId: current_business_id,
          employees
        });
        const authDecision = authorizeAttendanceAction({
          action: targetMode === "IN" ? "check_in" : "check_out",
          actor: authenticatedActor,
          targetEmployee: toTrustedAttendanceTarget(emp),
          claimedBusinessId: current_business_id
        });
        if (!authDecision.allowed) {
          playBeep("error");
          addRecentScan(emp.name, "ERROR");
          setScannerFeedback({
            status: "breach",
            message: authDecision.reason,
          });
          setIsProcessing(false);
          return;
        }

        const repoActorPayload = {
          id: authenticatedActor.uid,
          name: authenticatedActor.displayName || authenticatedActor.email || authenticatedActor.uid,
          role: String(authDecision.canonicalRole || authenticatedActor.role || ""),
          businessId: authenticatedActor.business_id || current_business_id,
          branchId: authenticatedActor.branchId || undefined,
          departmentId: authenticatedActor.departmentId || undefined,
          employeeId: authenticatedActor.employeeId || undefined,
          authorizedBranchIds: authenticatedActor.authorizedBranchIds || undefined,
          authorizedDepartmentIds: authenticatedActor.authorizedDepartmentIds || undefined,
          authorizedTeamIds: authenticatedActor.authorizedTeamIds || undefined,
          explicitAttendanceDelegation: authenticatedActor.explicitAttendanceDelegation,
          isSuperAdmin: authenticatedActor.isSuperAdmin
        };

        if (targetMode === "IN") {
          if (exists && exists.checkIn) {
            playBeep("error");
            setScannerFeedback({
              status: "error",
              message:
                language === "fr"
                  ? `Pointage d'arrivée déjà enregistré à ${exists.checkIn} pour ${emp.name}.`
                  : `Check-in already registered at ${exists.checkIn} for ${emp.name}.`,
            });
            setIsProcessing(false);
            return;
          }

          if (isOffline) {
            const newRecord: AttendanceRecord = {
              id: "att_" + Math.random().toString(36).substring(2, 9),
              employeeId: emp.id,
              employeeName: emp.name,
              business_id: emp.business_id,
              branchId: emp.branchId,
              date: dateStr,
              checkIn: timeStr,
              checkOut: null,
              plannedHours: 8,
              realHours: 0,
              variance: -8,
              status: "NORMAL",
            };

            await queueAttendanceLog({
              id: newRecord.id,
              business_id: newRecord.business_id,
              employeeId: newRecord.employeeId,
              branchId: emp.branchId || "",
              actorId: authenticatedActor.uid,
              actorName: authenticatedActor.displayName,
              actorRole: String(authDecision.canonicalRole || authenticatedActor.role || ""),
              deviceId: devMeta.deviceId,
              badgeId: scannedBadgeId || activeBadge?.id,
              qrSignature: signature || undefined,
              badgePayload: payloadToProcess,
              idempotencyKey: `offline_${newRecord.id}`,
              timestamp: new Date().toISOString(),
              type: "CHECK_IN",
              method: "QR",
            });

            if (onUpdateAttendance) {
              onUpdateAttendance([newRecord, ...attendanceRecords]);
            }

            if (onAddEvent) {
              onAddEvent({
                id: "ev_" + Math.random().toString(36).substring(2, 9),
                timestamp: now.toISOString(),
                type: "ATTENDANCE",
                business_id: current_business_id,
                payload: { action: "SECURE_QR_CHECKIN_OFFLINE", record: newRecord, employeeId: emp.id },
                status: "DLQ",
                retryCount: 0,
              });
            }

            playBeep("success");
            addRecentScan(emp.name, "IN");
            setScannerFeedback({
              status: "success",
              message:
                language === "fr"
                  ? `[HORS-LIGNE] ENTRÉE VALIDÉE ✓ Bienvenue, ${emp.name}. Arrivée à ${timeStr}.`
                  : language === "ht"
                  ? `[DEKONEKTE] ANTREE VALIDE ✓ Byenveni, ${emp.name}. Rive a ${timeStr}.`
                  : `[OFFLINE] ENTRY VALIDATED ✓ Welcome, ${emp.name}. Arrived at ${timeStr}.`,
            });
          } else {
            // SSOT Online Check-In via AttendanceRepository (server clock authoritative)
            const canonicalBizId = authDecision.canonicalBusinessId || emp.business_id;
            const attemptKeyScope = `IN:${canonicalBizId}:${emp.id}:${dateStr}`;
            let scanIdempotencyKey = pendingIdempotencyKeysRef.current.get(attemptKeyScope);
            if (!scanIdempotencyKey) {
              scanIdempotencyKey = `qr_in_${emp.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              pendingIdempotencyKeysRef.current.set(attemptKeyScope, scanIdempotencyKey);
            }
            try {
              const session = await AttendanceRepository.checkIn({
                employeeId: emp.id,
                businessId: canonicalBizId,
                branchId: emp.branchId || "BRANCH_DEFAULT",
                method: "QR",
                deviceId: devMeta.deviceId,
                location: "Kiosk Terminal",
                actor: repoActorPayload,
                deviceTimezone: devMeta.deviceTimezone,
                deviceInfo: devMeta.userAgent,
                badgeId: scannedBadgeId || activeBadge?.id,
                qrSignature: signature || undefined,
                badgePayload: payloadToProcess,
                idempotencyKey: scanIdempotencyKey
              });
              pendingIdempotencyKeysRef.current.delete(attemptKeyScope);

              const resolvedDate = session.date || dateStr;
              const resolvedCheckIn = session.checkIn || timeStr;
              const resolvedPlanned = typeof session.plannedHours === "number" ? session.plannedHours : 8;
              const newRecord: AttendanceRecord = {
                id: session.sessionId,
                employeeId: session.employeeId,
                employeeName: emp.name,
                business_id: session.businessId,
                branchId: session.branchId || emp.branchId || "BRANCH_DEFAULT",
                departmentId: emp.departmentId || "DEPT_DEFAULT",
                date: resolvedDate,
                checkIn: resolvedCheckIn,
                checkOut: null,
                plannedHours: resolvedPlanned,
                realHours: 0,
                actualHours: 0,
                lateMinutes: session.lateMinutes ?? 0,
                variance: -resolvedPlanned,
                status: (session.status as any) || "IN_PROGRESS",
              };

              if (onUpdateAttendance) {
                onUpdateAttendance([newRecord, ...attendanceRecords.filter(r => r.id !== newRecord.id)]);
              }

              if (onAddEvent) {
                onAddEvent({
                  id: "ev_" + Math.random().toString(36).substring(2, 9),
                  timestamp: now.toISOString(),
                  type: "ATTENDANCE",
                  business_id: current_business_id,
                  payload: { action: "SECURE_QR_CHECKIN", record: newRecord, employeeId: emp.id },
                  status: "PROCESSED",
                  retryCount: 0,
                });
              }

              playBeep("success");
              addRecentScan(emp.name, "IN");
              setScannerFeedback({
                status: "success",
                message:
                  language === "fr"
                    ? `ENTRÉE VALIDÉE ✓ Bienvenue, ${emp.name}. Arrivée à ${timeStr}.`
                    : language === "ht"
                    ? `ANTREE VALIDE ✓ Byenveni, ${emp.name}. Rive a ${timeStr}.`
                    : `ENTRY VALIDATED ✓ Welcome, ${emp.name}. Arrived at ${timeStr}.`,
              });
            } catch (err: any) {
              if (!isUncertainAttendanceError(err)) {
                pendingIdempotencyKeysRef.current.delete(attemptKeyScope);
              }
              playBeep("error");
              setScannerFeedback({
                status: "error",
                message: err?.message || "Échec de l'enregistrement de l'entrée.",
              });
            }
          }
        } else {
          // Check-out processing
          const targetIdx = attendanceRecords.findIndex(
            (r) => r.employeeId === emp.id && normalizeDateStr(r.date) === normalizeDateStr(dateStr)
          );
          if (targetIdx === -1) {
            playBeep("error");
            setScannerFeedback({
              status: "error",
              message:
                language === "fr"
                  ? "Aucun pointage d'arrivée trouvé pour aujourd'hui."
                  : language === "ht"
                  ? "Pa gen pwentaj antre yo jwenn pou jodi a."
                  : "No check-in found for today.",
            });
            setIsProcessing(false);
            return;
          }

          const record = attendanceRecords[targetIdx];

          if (record.checkOut) {
            playBeep("error");
            setScannerFeedback({
              status: "error",
              message:
                language === "fr"
                  ? "Sortie déjà enregistrée pour aujourd'hui."
                  : language === "ht"
                  ? "Soti a deja anrejistre pou jodi a."
                  : "Check-out already registered for today.",
            });
            setIsProcessing(false);
            return;
          }

          if (isOffline) {
            const [inH = 0, inM = 0, inS = 0] = String(record.checkIn || "00:00:00").split(":").map(Number);
            const [outH = 0, outM = 0, outS = 0] = String(timeStr || "00:00:00").split(":").map(Number);
            const startSec = inH * 3600 + inM * 60 + inS;
            let endSec = outH * 3600 + outM * 60 + outS;
            // Handle overnight shifts crossing midnight without producing negative duration
            if (endSec < startSec) {
              endSec += 86400;
            }
            const rawHours = Math.max(0, (endSec - startSec) / 3600);
            const isOverLimit = rawHours > 16;
            const hoursClocked = isOverLimit ? 0 : Math.round(rawHours * 100) / 100;

            const updated = [...attendanceRecords];
            const updatedRecord = { ...updated[targetIdx] };
            updatedRecord.checkOut = timeStr;
            updatedRecord.realHours = hoursClocked;
            updatedRecord.actualHours = hoursClocked;
            updatedRecord.variance = calculateAttendanceVariance(hoursClocked, updatedRecord.plannedHours);
            updatedRecord.status = isOverLimit ? "FLAGGED" : "NORMAL";
            updated[targetIdx] = updatedRecord;

            await queueAttendanceLog({
              id: record.id + "_out",
              business_id: record.business_id,
              employeeId: record.employeeId,
              branchId: record.branchId || emp.branchId || "",
              actorId: authenticatedActor.uid,
              actorName: authenticatedActor.displayName,
              actorRole: String(authDecision.canonicalRole || authenticatedActor.role || ""),
              deviceId: devMeta.deviceId,
              badgeId: scannedBadgeId || activeBadge?.id,
              qrSignature: signature || undefined,
              badgePayload: payloadToProcess,
              idempotencyKey: `offline_${record.id}_out`,
              timestamp: new Date().toISOString(),
              type: "CHECK_OUT",
              method: "QR",
            });

            if (onUpdateAttendance) {
              onUpdateAttendance(updated);
            }

            if (onAddEvent) {
              onAddEvent({
                id: "ev_" + Math.random().toString(36).substring(2, 9),
                timestamp: now.toISOString(),
                type: "ATTENDANCE",
                business_id: current_business_id,
                payload: { action: "SECURE_QR_CHECKOUT_OFFLINE", record: updatedRecord, employeeId: emp.id },
                status: "DLQ",
                retryCount: 0,
              });
            }

            playBeep("success");
            addRecentScan(emp.name, "OUT");
            const formattedVarianceStr = formatAttendanceVariance(updatedRecord.variance);
            setScannerFeedback({
              status: "success",
              message:
                language === "fr"
                  ? `[HORS-LIGNE] SORTIE ENREGISTRÉE ✓ Bon repos, ${emp.name}. Départ à ${timeStr}. (${hoursClocked}h, Écart: ${formattedVarianceStr})`
                  : language === "ht"
                  ? `[DEKONEKTE] SOTI ANREJISTRE ✓ Repo, ${emp.name}. Pati a ${timeStr}. (${hoursClocked}h, Écart: ${formattedVarianceStr})`
                  : `[OFFLINE] DEPARTURE REGISTERED ✓ Goodbye, ${emp.name}. Left at ${timeStr}. (${hoursClocked}h, Variance: ${formattedVarianceStr})`,
            });
          } else {
            // SSOT Online Check-Out via AttendanceRepository (server clock authoritative)
            const canonicalBizIdOut = authDecision.canonicalBusinessId || emp.business_id;
            const attemptKeyScopeOut = `OUT:${canonicalBizIdOut}:${emp.id}:${record.id}`;
            let scanIdempotencyKeyOut = pendingIdempotencyKeysRef.current.get(attemptKeyScopeOut);
            if (!scanIdempotencyKeyOut) {
              scanIdempotencyKeyOut = `qr_out_${emp.id}_${record.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              pendingIdempotencyKeysRef.current.set(attemptKeyScopeOut, scanIdempotencyKeyOut);
            }
            try {
              const session = await AttendanceRepository.checkOut({
                sessionId: record.id,
                employeeId: emp.id,
                businessId: canonicalBizIdOut,
                method: "QR",
                actor: repoActorPayload,
                deviceId: devMeta.deviceId,
                deviceTimezone: devMeta.deviceTimezone,
                deviceInfo: devMeta.userAgent,
                badgeId: scannedBadgeId || activeBadge?.id,
                qrSignature: signature || undefined,
                badgePayload: payloadToProcess,
                idempotencyKey: scanIdempotencyKeyOut
              });
              pendingIdempotencyKeysRef.current.delete(attemptKeyScopeOut);

              const updated = [...attendanceRecords];
              const item = { ...updated[targetIdx] };
              const computedHours =
                typeof session.realHours === "number"
                  ? session.realHours
                  : (typeof session.totalMinutes === "number"
                      ? Number((session.totalMinutes / 60).toFixed(2))
                      : 0);
              item.checkOut = session.checkOut || timeStr;
              item.realHours = computedHours;
              item.actualHours = computedHours;
              item.variance = typeof session.variance === "number"
                ? session.variance
                : calculateAttendanceVariance(item.realHours, item.plannedHours);
              item.overtimeMinutes = session.overtimeMinutes ?? item.overtimeMinutes;
              item.earlyDepartureMinutes = session.earlyDepartureMinutes ?? item.earlyDepartureMinutes;
              item.status = (session.status as any) || "NORMAL";
              updated[targetIdx] = item;

              if (onUpdateAttendance) {
                onUpdateAttendance(updated);
              }

              if (onAddEvent) {
                onAddEvent({
                  id: "ev_" + Math.random().toString(36).substring(2, 9),
                  timestamp: now.toISOString(),
                  type: "ATTENDANCE",
                  business_id: current_business_id,
                  payload: { action: "SECURE_QR_CHECKOUT", record: item, employeeId: emp.id },
                  status: "PROCESSED",
                  retryCount: 0,
                });
              }

              playBeep("success");
              addRecentScan(emp.name, "OUT");
              const formattedVarianceStr = formatAttendanceVariance(item.variance);
              setScannerFeedback({
                status: "success",
                message:
                  language === "fr"
                    ? `SORTIE COMPTABILISÉE ✓ Au revoir, ${emp.name}. (${item.realHours}h, Écart: ${formattedVarianceStr})`
                    : language === "ht"
                    ? `SOTI ANREJISTRE ✓ Orevwa, ${emp.name}. (${item.realHours}h, Écart: ${formattedVarianceStr})`
                    : `EXIT LOGGED ✓ Goodbye, ${emp.name}. (${item.realHours}h, Variance: ${formattedVarianceStr})`,
              });
            } catch (err: any) {
              if (!isUncertainAttendanceError(err)) {
                pendingIdempotencyKeysRef.current.delete(attemptKeyScopeOut);
              }
              playBeep("error");
              setScannerFeedback({
                status: "error",
                message: err?.message || "Échec de l'enregistrement de la sortie.",
              });
            }
          }
        }
      } catch (err) {
        playBeep("error");
        setScannerFeedback({
          status: "error",
          message:
            language === "fr"
              ? "Erreur technique de décodage durant la numérisation du QR."
              : language === "ht"
              ? "Erre teknoloji pandan pwentaj kòd QR badge."
              : "Decoding error during scanner virtualization check.",
        });
      } finally {
        setIsProcessing(false);
      }
    },
    [
      scannedQrString,
      language,
      employees,
      employeeBadges,
      attendanceRecords,
      current_business_id,
      currentRole,
      currentUser,
      isOffline,
      onAddForensicLog,
      onAddEvent,
      onUpdateAttendance,
      playBeep,
      addRecentScan,
    ]
  );

  return {
    isScannerOpen,
    isCameraActive,
    isProcessing,
    scannedQrString,
    scannerFeedback,
    recentScans,
    isMuted,
    openScanner,
    closeScanner,
    setScannedQrString,
    toggleMute,
    processSecureScan,
  };
}
