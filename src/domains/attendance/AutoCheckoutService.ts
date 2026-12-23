import crypto from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { FinopsException } from "../../modules/runtime/FinopsException";
import {
  AttendanceRulesExtended,
  ShiftScheduleInput,
  calculateCheckOutMetrics,
  formatTimeInBusinessTimezone,
} from "./attendanceCalculator";
import {
  AUTO_CHECKOUT_REASON,
  AUTO_CHECKOUT_SOURCE,
  AUTO_CHECKOUT_STATUS,
  AutoCheckoutRuleApplied,
  AutoCheckoutScheduleSnapshot,
  isAutoCheckoutDue,
  resolveAutoCheckoutTarget,
  zonedLocalDateTimeToUtcMs,
} from "./autoCheckoutCalculator";
import {
  getTodayInBusinessTimezone,
  resolveBusinessTimezone,
} from "./manualOverrideCalculator";
import { ServerAttendanceService } from "./ServerAttendanceService";

export type AutoCheckoutTriggerMode =
  | "SCHEDULED"
  | "MIDNIGHT_SWEEP"
  | "MANUAL_ADMIN";

export type AutoCheckoutSessionOutcome =
  | "AUTO_CLOSED"
  | "SKIPPED_NOT_DUE"
  | "SKIPPED_ALREADY_AUTO_CLOSED"
  | "SKIPPED_ALREADY_CLOSED"
  | "SKIPPED_PAYROLL_LOCKED"
  | "SKIPPED_CROSS_TENANT"
  | "ERROR";

export interface AutoCheckoutSessionResult {
  sessionId: string;
  employeeId: string | null;
  businessId: string;
  outcome: AutoCheckoutSessionOutcome;
  effectiveCheckOutAt?: string;
  effectiveCheckOutDate?: string;
  effectiveCheckOutTime?: string;
  ruleApplied?: AutoCheckoutRuleApplied;
  detail?: string;
}

export interface AutoCheckoutBusinessSummary {
  runId: string;
  mode: AutoCheckoutTriggerMode;
  businessId: string;
  timezone: string;
  executedAt: string;
  scannedCount: number;
  closedCount: number;
  skippedNotDueCount: number;
  skippedAlreadyClosedCount: number;
  skippedPayrollLockedCount: number;
  errorCount: number;
  results: AutoCheckoutSessionResult[];
}

export interface AutoCheckoutGlobalSummary {
  runId: string;
  mode: AutoCheckoutTriggerMode;
  executedAt: string;
  businessesScanned: number;
  totalClosed: number;
  totalSkippedNotDue: number;
  totalSkippedAlreadyClosed: number;
  totalSkippedPayrollLocked: number;
  totalErrors: number;
  businesses: AutoCheckoutBusinessSummary[];
}

function toRecordData(snap: any): Record<string, any> | null {
  if (!snap || !snap.exists) return null;
  const data = typeof snap.data === "function" ? snap.data() : snap.data;
  if (!data || typeof data !== "object") return null;
  return { id: snap.id, ...data };
}

function extractCheckInTimestampMs(
  sessionData: Record<string, any>,
  legacyData: Record<string, any> | null,
  timezone: string
): { checkInTimestampMs: number; checkInDate: string; checkInTime: string } | null {
  const rawTs = sessionData?.checkIn?.timestamp;
  let parsedMs: number | null = null;

  if (rawTs?.toDate && typeof rawTs.toDate === "function") {
    const ms = rawTs.toDate().getTime();
    if (Number.isFinite(ms) && ms > 0) parsedMs = ms;
  } else if (typeof rawTs === "string" && rawTs.trim()) {
    const ms = Date.parse(rawTs);
    if (Number.isFinite(ms) && ms > 0) parsedMs = ms;
  } else if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0) {
    parsedMs = rawTs;
  }

  const deviceDate =
    (typeof sessionData?.checkIn?.deviceDate === "string" &&
      sessionData.checkIn.deviceDate.trim()) ||
    (typeof legacyData?.date === "string" && legacyData.date.trim()) ||
    "";
  const deviceTime =
    (typeof sessionData?.checkIn?.deviceTime === "string" &&
      sessionData.checkIn.deviceTime.trim()) ||
    (typeof legacyData?.checkIn === "string" && legacyData.checkIn.trim()) ||
    "";

  if (parsedMs === null && deviceDate && deviceTime) {
    try {
      parsedMs = zonedLocalDateTimeToUtcMs(deviceDate, deviceTime, timezone);
    } catch {
      parsedMs = null;
    }
  }

  if (parsedMs === null) return null;

  const dt = new Date(parsedMs);
  const resolvedDate = deviceDate || getTodayInBusinessTimezone(timezone, dt);
  const resolvedTime = deviceTime || formatTimeInBusinessTimezone(timezone, dt);
  return {
    checkInTimestampMs: parsedMs,
    checkInDate: resolvedDate,
    checkInTime: resolvedTime,
  };
}

function buildScheduleSnapshotFromSession(
  sessionData: Record<string, any>,
  legacyData: Record<string, any> | null,
  checkInDate: string
): AutoCheckoutScheduleSnapshot | null {
  const startTime =
    sessionData?.scheduledStartTime || legacyData?.scheduledStartTime || null;
  const endTime =
    sessionData?.scheduledEndTime || legacyData?.scheduledEndTime || null;
  const shiftId = sessionData?.shiftId || legacyData?.shiftId || null;
  const shiftName = sessionData?.shiftName || legacyData?.shiftName || null;

  if (!startTime && !endTime) return null;

  return {
    id: shiftId,
    name: shiftName,
    date: checkInDate,
    startTime,
    endTime,
    breakMinutes:
      typeof legacyData?.breakMinutes === "number" ? legacyData.breakMinutes : null,
    unpaidBreakMinutes:
      typeof legacyData?.unpaidBreakMinutes === "number"
        ? legacyData.unpaidBreakMinutes
        : null,
    plannedHours:
      typeof legacyData?.plannedHours === "number" ? legacyData.plannedHours : null,
    source: "SESSION_SNAPSHOT",
  };
}

async function lookupShiftForEmployeeDate(
  adminDb: Firestore,
  businessId: string,
  employeeId: string,
  dateStr: string
): Promise<AutoCheckoutScheduleSnapshot | null> {
  const snap = await adminDb
    .collection("shifts")
    .where("business_id", "==", businessId)
    .where("employeeId", "==", employeeId)
    .where("date", "==", dateStr)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const sData = toRecordData(snap.docs[0]);
  if (!sData) return null;
  const startTime = sData.startTime || sData.start_time || null;
  const endTime = sData.endTime || sData.end_time || null;
  if (!startTime && !endTime && !sData.id) return null;
  return {
    id: sData.id || null,
    name: sData.name || sData.title || sData.shiftName || null,
    date: sData.date || dateStr,
    startTime,
    endTime,
    breakMinutes: typeof sData.breakMinutes === "number" ? sData.breakMinutes : null,
    unpaidBreakMinutes:
      typeof sData.unpaidBreakMinutes === "number" ? sData.unpaidBreakMinutes : null,
    plannedHours: typeof sData.plannedHours === "number" ? sData.plannedHours : null,
    source: "SHIFT_LOOKUP",
  };
}

export class AutoCheckoutService {
  /**
   * Server-only transactional & idempotent auto-checkout reconciliation for one tenant.
   * Safe under repeated or concurrent runs: each session is re-read and closed atomically
   * inside a Firestore transaction with strict tenant isolation and payroll lock checks.
   */
  public static async reconcileBusinessOpenSessions(
    adminDb: Firestore,
    params: {
      businessId: string;
      now?: Date;
      runId?: string;
      mode?: AutoCheckoutTriggerMode;
      triggeredBy?: { uid: string; role: string; name?: string };
      maxSessions?: number;
    }
  ): Promise<AutoCheckoutBusinessSummary> {
    const businessId = String(params.businessId || "").trim();
    if (!businessId) {
      throw new FinopsException("MISSING_TENANT_CONTEXT", "businessId is required.");
    }

    const now = params.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const mode: AutoCheckoutTriggerMode = params.mode || "SCHEDULED";
    const runId =
      params.runId?.trim() ||
      `acrun_${now.getTime().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const actorUid = params.triggeredBy?.uid || "SYSTEM_AUTO_CHECKOUT";
    const actorRole = params.triggeredBy?.role || "SYSTEM";
    const actorName = params.triggeredBy?.name || "Système Auto-Checkout";
    const maxSessions = Math.min(500, Math.max(1, params.maxSessions ?? 200));

    const { rules: tenantRules, timezone: rawTimezone } =
      await ServerAttendanceService.loadTenantAttendanceRulesAndTimezone(adminDb, businessId);
    const timezone = resolveBusinessTimezone(rawTimezone);

    const openSnap = await adminDb
      .collection("attendance_sessions")
      .where("business_id", "==", businessId)
      .where("status", "==", "ACTIVE")
      .limit(maxSessions)
      .get();

    const results: AutoCheckoutSessionResult[] = [];
    let closedCount = 0;
    let skippedNotDueCount = 0;
    let skippedAlreadyClosedCount = 0;
    let skippedPayrollLockedCount = 0;
    let errorCount = 0;

    for (const docSnap of openSnap.docs) {
      const sessionId = docSnap.id;
      const preData = toRecordData(docSnap);
      if (!preData) continue;

      const employeeId =
        typeof preData.employeeId === "string" ? preData.employeeId.trim() : null;
      const docBizId = String(preData.business_id || preData.businessId || "").trim();

      if (!docBizId || docBizId !== businessId) {
        results.push({
          sessionId,
          employeeId,
          businessId,
          outcome: "SKIPPED_CROSS_TENANT",
          detail: "Session tenant mismatch.",
        });
        continue;
      }

      if (!employeeId) {
        errorCount++;
        results.push({
          sessionId,
          employeeId: null,
          businessId,
          outcome: "ERROR",
          detail: "Missing employeeId on open attendance session.",
        });
        continue;
      }

      try {
        // Resolve schedule snapshot deterministically BEFORE entering transaction:
        // Prefer the shift snapshot captured at check-in so post-check-in schedule edits
        // never silently alter an in-flight shift; fall back to shifts lookup only if absent.
        const preLegacySnap = await adminDb.collection("attendance_logs").doc(sessionId).get();
        const preLegacyData = toRecordData(preLegacySnap);
        const checkInInfo = extractCheckInTimestampMs(preData, preLegacyData, timezone);

        if (!checkInInfo) {
          errorCount++;
          results.push({
            sessionId,
            employeeId,
            businessId,
            outcome: "ERROR",
            detail: "Invalid or missing check-in timestamp.",
          });
          continue;
        }

        let scheduleSnapshot = buildScheduleSnapshotFromSession(
          preData,
          preLegacyData,
          checkInInfo.checkInDate
        );
        if (!scheduleSnapshot) {
          scheduleSnapshot = await lookupShiftForEmployeeDate(
            adminDb,
            businessId,
            employeeId,
            checkInInfo.checkInDate
          );
        }

        const target = resolveAutoCheckoutTarget({
          checkInTimestampMs: checkInInfo.checkInTimestampMs,
          checkInDate: checkInInfo.checkInDate,
          checkInTime: checkInInfo.checkInTime,
          timezone: preData?.checkIn?.deviceTimezone || timezone,
          scheduleSnapshot,
        });

        // Never close before calculated checkout instant (never record future checkout).
        if (!isAutoCheckoutDue(target, nowMs)) {
          skippedNotDueCount++;
          results.push({
            sessionId,
            employeeId,
            businessId,
            outcome: "SKIPPED_NOT_DUE",
            effectiveCheckOutAt: target.effectiveCheckOutIso,
            effectiveCheckOutDate: target.effectiveCheckOutDate,
            effectiveCheckOutTime: target.effectiveCheckOutTime,
            ruleApplied: target.ruleApplied,
          });
          continue;
        }

        const txOutcome = await adminDb.runTransaction(
          async (transaction: any): Promise<AutoCheckoutSessionResult> => {
            const sessRef = adminDb.collection("attendance_sessions").doc(sessionId);
            const logRef = adminDb.collection("attendance_logs").doc(sessionId);
            const recRef = adminDb.collection("attendance_records").doc(sessionId);
            const statusRef = adminDb.collection("attendance_status").doc(employeeId);

            // 1. ALL reads before any writes
            const [curSessSnap, curLogSnap, curRecSnap, curStatusSnap] = await Promise.all([
              transaction.get(sessRef),
              transaction.get(logRef),
              transaction.get(recRef),
              transaction.get(statusRef),
            ]);

            const sessionData = toRecordData(curSessSnap);
            const logData = toRecordData(curLogSnap);
            const recData = toRecordData(curRecSnap);
            const existingStatus = toRecordData(curStatusSnap);

            if (!sessionData) {
              return {
                sessionId,
                employeeId,
                businessId,
                outcome: "SKIPPED_ALREADY_CLOSED",
                detail: "Session document no longer exists.",
              };
            }

            const txBizId = String(
              sessionData.business_id || sessionData.businessId || ""
            ).trim();
            if (txBizId !== businessId) {
              return {
                sessionId,
                employeeId,
                businessId,
                outcome: "SKIPPED_CROSS_TENANT",
                detail: "Tenant mismatch inside transaction.",
              };
            }

            if (sessionData.status === AUTO_CHECKOUT_STATUS) {
              return {
                sessionId,
                employeeId,
                businessId,
                outcome: "SKIPPED_ALREADY_AUTO_CLOSED",
              };
            }

            if (
              sessionData.status !== "ACTIVE" ||
              sessionData.checkOut ||
              logData?.checkOut ||
              recData?.checkOut
            ) {
              return {
                sessionId,
                employeeId,
                businessId,
                outcome: "SKIPPED_ALREADY_CLOSED",
                detail: "Session already closed manually or by another process.",
              };
            }

            // 2. Transactional payroll lock check (LOCKED, PESSIMISTIC_LOCKED, SEALED, PAID)
            try {
              await ServerAttendanceService.verifyPayrollPeriodUnlockedInTransaction(
                transaction,
                adminDb,
                businessId,
                checkInInfo.checkInDate
              );
            } catch (lockErr: any) {
              if (lockErr instanceof FinopsException && lockErr.code === "PAYROLL_PERIOD_LOCKED") {
                return {
                  sessionId,
                  employeeId,
                  businessId,
                  outcome: "SKIPPED_PAYROLL_LOCKED",
                  detail: lockErr.message,
                };
              }
              throw lockErr;
            }

            // 3. Calculate worked hours using EFFECTIVE check-out time (never execution `now`)
            const explicitPlanned =
              typeof logData?.plannedHours === "number" && Number.isFinite(logData.plannedHours)
                ? logData.plannedHours
                : typeof scheduleSnapshot?.plannedHours === "number" &&
                    Number.isFinite(scheduleSnapshot.plannedHours)
                  ? scheduleSnapshot.plannedHours
                  : undefined;

            const shiftHint: ShiftScheduleInput | null =
              target.scheduleSnapshotUsed.scheduledStartTime ||
              target.scheduleSnapshotUsed.scheduledEndTime
                ? {
                    id: target.scheduleSnapshotUsed.shiftId,
                    name: target.scheduleSnapshotUsed.shiftName,
                    startTime: target.scheduleSnapshotUsed.scheduledStartTime,
                    endTime: target.scheduleSnapshotUsed.scheduledEndTime,
                    breakMinutes: scheduleSnapshot?.breakMinutes ?? null,
                    unpaidBreakMinutes: scheduleSnapshot?.unpaidBreakMinutes ?? null,
                    plannedHours: explicitPlanned ?? null,
                  }
                : null;

            const metrics = calculateCheckOutMetrics({
              date: checkInInfo.checkInDate,
              checkInTime: checkInInfo.checkInTime,
              checkOutTime: target.effectiveCheckOutTime,
              checkInIso: new Date(checkInInfo.checkInTimestampMs).toISOString(),
              checkOutIso: target.effectiveCheckOutIso,
              shift: shiftHint,
              rules: tenantRules as AttendanceRulesExtended,
              explicitPlannedHours: explicitPlanned,
              existingLateMinutes:
                typeof logData?.lateMinutes === "number"
                  ? logData.lateMinutes
                  : typeof sessionData.lateMinutes === "number"
                    ? sessionData.lateMinutes
                    : null,
              requiresSupervisorReview: true,
            });

            const branchId =
              sessionData.branchId || logData?.branchId || recData?.branchId || "BRANCH_DEFAULT";
            const eventId = `ev_auto_${crypto.randomBytes(6).toString("hex")}`;
            const auditHash = crypto
              .createHash("sha256")
              .update(
                `${sessionId}|AUTO_CHECK_OUT|${businessId}|${employeeId}|${target.effectiveCheckOutIso}|${runId}`
              )
              .digest("hex");

            const autoCheckoutMeta = {
              checkOutSource: AUTO_CHECKOUT_SOURCE,
              autoCheckout: true,
              autoCheckoutReason: AUTO_CHECKOUT_REASON,
              autoCheckoutRule: target.ruleApplied,
              autoCheckoutRunId: runId,
              autoCheckoutMode: mode,
              autoClosedExecutedAt: nowIso,
              effectiveCheckOutAt: target.effectiveCheckOutIso,
              scheduleSnapshotUsed: target.scheduleSnapshotUsed,
              requiresSupervisorReview: true,
            };

            const sessionPatch = {
              status: AUTO_CHECKOUT_STATUS,
              checkOut: {
                timestamp: target.effectiveCheckOutIso,
                method: AUTO_CHECKOUT_SOURCE,
                deviceDate: target.effectiveCheckOutDate,
                deviceTime: target.effectiveCheckOutTime,
                deviceTimezone: target.timezone,
                source: AUTO_CHECKOUT_SOURCE,
                reason: AUTO_CHECKOUT_REASON,
                ruleApplied: target.ruleApplied,
              },
              totalMinutes: metrics.netMinutes,
              grossMinutes: metrics.grossMinutes,
              breakMinutes: metrics.breakMinutes,
              lateMinutes: metrics.lateMinutes,
              overtimeMinutes: metrics.overtimeMinutes,
              earlyDepartureMinutes: metrics.earlyDepartureMinutes,
              isOvernightShift: target.isOvernightShift,
              flaggedReason: AUTO_CHECKOUT_REASON,
              ...autoCheckoutMeta,
              updatedAt: nowIso,
            };

            const recordPatch = {
              status: AUTO_CHECKOUT_STATUS,
              checkOut: target.effectiveCheckOutTime,
              checkOutDate: target.effectiveCheckOutDate,
              isOvernightShift: target.isOvernightShift,
              isIncomplete: true,
              isInProgress: false,
              autoFlagged: true,
              flaggedReason: AUTO_CHECKOUT_REASON,
              plannedHours: metrics.plannedHours,
              grossHours: metrics.grossHours,
              realHours: metrics.realHours,
              actualHours: metrics.actualHours,
              paidHours: metrics.paidHours,
              breakMinutes: metrics.breakMinutes,
              unpaidBreakMinutes: metrics.unpaidBreakMinutes,
              lateMinutes: metrics.lateMinutes,
              overtimeMinutes: metrics.overtimeMinutes,
              earlyDepartureMinutes: metrics.earlyDepartureMinutes,
              variance: metrics.variance,
              timezone: target.timezone,
              ...autoCheckoutMeta,
              updatedAt: nowIso,
            };

            transaction.set(sessRef, sessionPatch, { merge: true });
            transaction.set(logRef, { id: sessionId, ...recordPatch }, { merge: true });
            transaction.set(recRef, { id: sessionId, ...recordPatch }, { merge: true });

            // Only clear activeSessionId if it still points to THIS session (protects concurrent newer sessions)
            if (existingStatus?.activeSessionId === sessionId) {
              transaction.set(
                statusRef,
                {
                  activeSessionId: null,
                  lastCheckOut: target.effectiveCheckOutIso,
                  lastCheckOutDate: target.effectiveCheckOutDate,
                  lastCheckOutTime: target.effectiveCheckOutTime,
                  lastCheckOutSource: AUTO_CHECKOUT_SOURCE,
                  updatedAt: nowIso,
                },
                { merge: true }
              );
            }

            transaction.set(adminDb.collection("attendance_events").doc(eventId), {
              eventId,
              sessionId,
              action: "AUTO_CHECK_OUT",
              source: AUTO_CHECKOUT_SOURCE,
              reason: AUTO_CHECKOUT_REASON,
              ruleApplied: target.ruleApplied,
              runId,
              mode,
              employeeId,
              business_id: businessId,
              businessId,
              branchId,
              performedBy: actorUid,
              performedByRole: actorRole,
              actorId: actorUid,
              checkInAt: new Date(checkInInfo.checkInTimestampMs).toISOString(),
              effectiveCheckOutAt: target.effectiveCheckOutIso,
              executedAt: nowIso,
              timestamp: nowIso,
              scheduleSnapshotUsed: target.scheduleSnapshotUsed,
              previousState: JSON.stringify({
                status: sessionData.status,
                checkIn: sessionData.checkIn || null,
                checkOut: null,
              }),
              newState: JSON.stringify({
                status: AUTO_CHECKOUT_STATUS,
                checkOutSource: AUTO_CHECKOUT_SOURCE,
                effectiveCheckOutAt: target.effectiveCheckOutIso,
                effectiveCheckOutDate: target.effectiveCheckOutDate,
                effectiveCheckOutTime: target.effectiveCheckOutTime,
                ruleApplied: target.ruleApplied,
                runId,
              }),
              auditHash,
            });

            ServerAttendanceService.recordAuditEventInTransaction(transaction, adminDb, {
              businessId,
              actorId: actorUid,
              actorName,
              actorRole,
              action: "ATTENDANCE_AUTO_CHECKOUT",
              targetEmployeeId: employeeId,
              result: "SUCCESS",
              details: `Sortie automatique (${target.ruleApplied}) enregistrée pour ${employeeId} : check-out effectif ${target.effectiveCheckOutDate} ${target.effectiveCheckOutTime}.`,
              metadata: {
                sessionId,
                runId,
                mode,
                reason: AUTO_CHECKOUT_REASON,
                ruleApplied: target.ruleApplied,
                checkInAt: new Date(checkInInfo.checkInTimestampMs).toISOString(),
                effectiveCheckOutAt: target.effectiveCheckOutIso,
                executedAt: nowIso,
                scheduleSnapshotUsed: target.scheduleSnapshotUsed,
              },
            });

            return {
              sessionId,
              employeeId,
              businessId,
              outcome: "AUTO_CLOSED",
              effectiveCheckOutAt: target.effectiveCheckOutIso,
              effectiveCheckOutDate: target.effectiveCheckOutDate,
              effectiveCheckOutTime: target.effectiveCheckOutTime,
              ruleApplied: target.ruleApplied,
            };
          }
        );

        if (txOutcome.outcome === "AUTO_CLOSED") closedCount++;
        else if (
          txOutcome.outcome === "SKIPPED_ALREADY_AUTO_CLOSED" ||
          txOutcome.outcome === "SKIPPED_ALREADY_CLOSED"
        ) {
          skippedAlreadyClosedCount++;
        } else if (txOutcome.outcome === "SKIPPED_PAYROLL_LOCKED") {
          skippedPayrollLockedCount++;
        }

        results.push(txOutcome);
      } catch (err: any) {
        errorCount++;
        console.error(
          `[AutoCheckoutService] Failed processing session ${sessionId} for tenant ${businessId}:`,
          err?.message || "unknown"
        );
        results.push({
          sessionId,
          employeeId,
          businessId,
          outcome: "ERROR",
          detail: err?.message || "Temporary persistence error during auto-checkout.",
        });
      }
    }

    return {
      runId,
      mode,
      businessId,
      timezone,
      executedAt: nowIso,
      scannedCount: openSnap.size,
      closedCount,
      skippedNotDueCount,
      skippedAlreadyClosedCount,
      skippedPayrollLockedCount,
      errorCount,
      results,
    };
  }

  /**
   * Reconciles open attendance sessions across all active businesses (used by scheduled/midnight cron).
   * Errors in one tenant never abort processing of other tenants.
   */
  public static async reconcileAllBusinessesOpenSessions(
    adminDb: Firestore,
    params?: {
      now?: Date;
      runId?: string;
      mode?: AutoCheckoutTriggerMode;
      maxBusinesses?: number;
      maxSessionsPerBusiness?: number;
    }
  ): Promise<AutoCheckoutGlobalSummary> {
    const now = params?.now ?? new Date();
    const mode: AutoCheckoutTriggerMode = params?.mode || "SCHEDULED";
    const runId =
      params?.runId?.trim() ||
      `acglobal_${now.getTime().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const maxBusinesses = Math.min(500, Math.max(1, params?.maxBusinesses ?? 200));

    const bizSnap = await adminDb
      .collection("businesses")
      .where("status", "==", "ACTIVE")
      .limit(maxBusinesses)
      .get();

    const businesses: AutoCheckoutBusinessSummary[] = [];
    let totalClosed = 0;
    let totalSkippedNotDue = 0;
    let totalSkippedAlreadyClosed = 0;
    let totalSkippedPayrollLocked = 0;
    let totalErrors = 0;

    for (const bizDoc of bizSnap.docs) {
      const businessId = bizDoc.id;
      try {
        const summary = await this.reconcileBusinessOpenSessions(adminDb, {
          businessId,
          now,
          runId,
          mode,
          maxSessions: params?.maxSessionsPerBusiness,
        });
        businesses.push(summary);
        totalClosed += summary.closedCount;
        totalSkippedNotDue += summary.skippedNotDueCount;
        totalSkippedAlreadyClosed += summary.skippedAlreadyClosedCount;
        totalSkippedPayrollLocked += summary.skippedPayrollLockedCount;
        totalErrors += summary.errorCount;
      } catch (err: any) {
        totalErrors++;
        console.error(
          `[AutoCheckoutService] Tenant sweep failed for ${businessId}:`,
          err?.message || "unknown"
        );
        businesses.push({
          runId,
          mode,
          businessId,
          timezone: "UNKNOWN",
          executedAt: now.toISOString(),
          scannedCount: 0,
          closedCount: 0,
          skippedNotDueCount: 0,
          skippedAlreadyClosedCount: 0,
          skippedPayrollLockedCount: 0,
          errorCount: 1,
          results: [],
        });
      }
    }

    return {
      runId,
      mode,
      executedAt: now.toISOString(),
      businessesScanned: businesses.length,
      totalClosed,
      totalSkippedNotDue,
      totalSkippedAlreadyClosed,
      totalSkippedPayrollLocked,
      totalErrors,
      businesses,
    };
  }
}
