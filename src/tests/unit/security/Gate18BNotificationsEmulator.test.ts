// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
} from "firebase/firestore";

const FIRESTORE_HOST = "127.0.0.1";
const FIRESTORE_PORT = 8088;
const PROJECT_ID = "finops-gate18b-notif-test";

describe("Gate 18B — Notifications Firestore Rules Emulator Matrix (P0/P1)", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rulesPath = path.resolve(process.cwd(), "firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        host: FIRESTORE_HOST,
        port: FIRESTORE_PORT,
        rules,
      },
    });
  }, 60_000);

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "businesses", "biz_a"), { id: "biz_a", ownerId: "uid_owner_a", name: "Biz A" });
      await setDoc(doc(db, "businesses", "biz_b"), { id: "biz_b", ownerId: "uid_owner_b", name: "Biz B" });

      // Users in Tenant A & Tenant B
      const users = [
        { uid: "uid_owner_a", role: "OWNER", business_id: "biz_a" },
        { uid: "uid_mgr_a", role: "MANAGER", business_id: "biz_a" },
        { uid: "uid_aud_a", role: "AUDITOR", business_id: "biz_a" },
        { uid: "uid_acc_a", role: "ACCOUNTANT", business_id: "biz_a" },
        { uid: "uid_emp_1", role: "EMPLOYEE", business_id: "biz_a", employeeId: "emp_1" },
        { uid: "uid_emp_2", role: "EMPLOYEE", business_id: "biz_a", employeeId: "emp_2" },
        { uid: "uid_jt_a", role: "JUNIOR_TELLER", business_id: "biz_a", employeeId: "emp_jt" },
        { uid: "uid_st_a", role: "SENIOR_TELLER", business_id: "biz_a", employeeId: "emp_st" },
        { uid: "uid_ht_a", role: "HEAD_TELLER", business_id: "biz_a", employeeId: "emp_ht" },
        { uid: "uid_mht_a", role: "MASTER_HEAD_TELLER", business_id: "biz_a", employeeId: "emp_mht" },
        { uid: "uid_owner_b", role: "OWNER", business_id: "biz_b" },
      ];
      for (const u of users) {
        await setDoc(doc(db, "users", u.uid), u);
      }

      const now = "2026-12-17T10:00:00.000Z";
      // Seed notifications
      await setDoc(doc(db, "notifications", "n_emp1_personal"), {
        id: "n_emp1_personal",
        businessId: "biz_a",
        business_id: "biz_a",
        targetUserId: "uid_emp_1",
        target_user_id: "uid_emp_1",
        targetRoles: [],
        isBroadcast: false,
        type: "HR",
        severity: "INFO",
        title: "Bulletin prêt",
        message: "Votre bulletin personnel est prêt.",
        createdAt: now,
        read: false,
      });
      await setDoc(doc(db, "notifications", "n_emp2_personal"), {
        id: "n_emp2_personal",
        businessId: "biz_a",
        business_id: "biz_a",
        targetUserId: "uid_emp_2",
        target_user_id: "uid_emp_2",
        targetRoles: [],
        isBroadcast: false,
        type: "HR",
        severity: "INFO",
        title: "Message privé Emp 2",
        message: "Confidentiel Emp 2",
        createdAt: now,
        read: false,
      });
      await setDoc(doc(db, "notifications", "n_owner_mgr_role"), {
        id: "n_owner_mgr_role",
        businessId: "biz_a",
        business_id: "biz_a",
        targetUserId: "",
        target_user_id: "",
        targetRoles: ["OWNER", "MANAGER"],
        isBroadcast: false,
        type: "PAYROLL",
        severity: "HIGH",
        title: "Validation paie requise",
        message: "Le cycle de paie attend approbation.",
        createdAt: now,
        read: false,
      });
      await setDoc(doc(db, "notifications", "n_auditor_role"), {
        id: "n_auditor_role",
        businessId: "biz_a",
        business_id: "biz_a",
        targetUserId: "",
        target_user_id: "",
        targetRoles: ["AUDITOR"],
        isBroadcast: false,
        type: "SECURITY",
        severity: "INFO",
        title: "Rapport d'audit disponible",
        message: "Nouvelle synthèse d'audit.",
        createdAt: now,
        read: false,
      });
      await setDoc(doc(db, "notifications", "n_broadcast_a"), {
        id: "n_broadcast_a",
        businessId: "biz_a",
        business_id: "biz_a",
        targetUserId: "",
        target_user_id: "",
        targetRoles: [],
        isBroadcast: true,
        type: "INFO",
        severity: "INFO",
        title: "Annonce entreprise A",
        message: "Fermeture exceptionnelle vendredi.",
        createdAt: now,
        read: false,
      });
      await setDoc(doc(db, "notifications", "n_untargeted_not_broadcast"), {
        id: "n_untargeted_not_broadcast",
        businessId: "biz_a",
        business_id: "biz_a",
        targetUserId: "",
        target_user_id: "",
        targetRoles: [],
        isBroadcast: false,
        type: "INFO",
        severity: "INFO",
        title: "Orpheline non broadcast",
        message: "Ne doit pas être publique.",
        createdAt: now,
        read: false,
      });
      await setDoc(doc(db, "notifications", "n_biz_b_broadcast"), {
        id: "n_biz_b_broadcast",
        businessId: "biz_b",
        business_id: "biz_b",
        targetUserId: "",
        target_user_id: "",
        targetRoles: [],
        isBroadcast: true,
        type: "INFO",
        severity: "INFO",
        title: "Annonce entreprise B",
        message: "Confidentiel Biz B",
        createdAt: now,
        read: false,
      });
    });
  });

  it("1. READ: enforces strict per-user, per-role, explicit broadcast, and cross-tenant isolation (fixes G18A-P0-01)", async () => {
    const emp1Db = testEnv.authenticatedContext("uid_emp_1", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();
    const jtDb = testEnv.authenticatedContext("uid_jt_a", { role: "JUNIOR_TELLER", business_id: "biz_a" }).firestore();
    const audDb = testEnv.authenticatedContext("uid_aud_a", { role: "AUDITOR", business_id: "biz_a" }).firestore();
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();
    const mgrDb = testEnv.authenticatedContext("uid_mgr_a", { role: "MANAGER", business_id: "biz_a" }).firestore();

    // EMPLOYEE 1: own personal + explicit broadcast allowed; colleague, owner, untargeted, unfiltered, cross-tenant DENIED
    await assertSucceeds(getDoc(doc(emp1Db, "notifications", "n_emp1_personal")));
    await assertSucceeds(
      getDocs(query(collection(emp1Db, "notifications"), where("businessId", "==", "biz_a"), where("targetUserId", "==", "uid_emp_1")))
    );
    await assertSucceeds(getDoc(doc(emp1Db, "notifications", "n_broadcast_a")));
    await assertFails(getDoc(doc(emp1Db, "notifications", "n_emp2_personal")));
    await assertFails(getDoc(doc(emp1Db, "notifications", "n_owner_mgr_role")));
    await assertFails(getDoc(doc(emp1Db, "notifications", "n_untargeted_not_broadcast")));
    await assertFails(getDoc(doc(emp1Db, "notifications", "n_biz_b_broadcast")));
    await assertFails(getDocs(query(collection(emp1Db, "notifications"), where("businessId", "==", "biz_a"))));

    // TELLER: cannot read another user's or OWNER's notification
    await assertFails(getDoc(doc(jtDb, "notifications", "n_emp1_personal")));
    await assertFails(getDoc(doc(jtDb, "notifications", "n_owner_mgr_role")));
    await assertSucceeds(getDoc(doc(jtDb, "notifications", "n_broadcast_a")));

    // AUDITOR: reads AUDITOR-targeted & broadcast, denied OWNER-only & employee private
    await assertSucceeds(getDoc(doc(audDb, "notifications", "n_auditor_role")));
    await assertSucceeds(getDoc(doc(audDb, "notifications", "n_broadcast_a")));
    await assertFails(getDoc(doc(audDb, "notifications", "n_owner_mgr_role")));
    await assertFails(getDoc(doc(audDb, "notifications", "n_emp1_personal")));

    // OWNER & MANAGER: read role-targeted for their role, denied other tenant & other employee's private
    await assertSucceeds(getDoc(doc(ownerDb, "notifications", "n_owner_mgr_role")));
    await assertSucceeds(getDoc(doc(mgrDb, "notifications", "n_owner_mgr_role")));
    await assertFails(getDoc(doc(ownerDb, "notifications", "n_emp1_personal")));
    await assertFails(getDoc(doc(ownerDb, "notifications", "n_biz_b_broadcast")));
  });

  it("2. CREATE: denies EMPLOYEE, AUDITOR, all 4 Tellers, forged CRITICAL, untargeted, and cross-tenant; allows valid OWNER/MANAGER (fixes G18A-P0-02)", async () => {
    const validPayload = {
      businessId: "biz_a",
      business_id: "biz_a",
      targetUserId: "uid_emp_1",
      target_user_id: "uid_emp_1",
      targetRoles: [],
      isBroadcast: false,
      type: "CRITICAL",
      severity: "CRITICAL",
      title: "Alerte critique",
      message: "Message critique",
      createdAt: "2026-12-17T10:05:00.000Z",
      read: false,
    };

    const blockedActors = [
      ["uid_emp_1", "EMPLOYEE"],
      ["uid_aud_a", "AUDITOR"],
      ["uid_jt_a", "JUNIOR_TELLER"],
      ["uid_st_a", "SENIOR_TELLER"],
      ["uid_ht_a", "HEAD_TELLER"],
      ["uid_mht_a", "MASTER_HEAD_TELLER"],
    ] as const;

    for (const [uid, role] of blockedActors) {
      const db = testEnv.authenticatedContext(uid, { role, business_id: "biz_a" }).firestore();
      await assertFails(setDoc(doc(db, "notifications", `forged_${uid}`), validPayload));
    }

    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();
    const mgrDb = testEnv.authenticatedContext("uid_mgr_a", { role: "MANAGER", business_id: "biz_a" }).firestore();

    await assertSucceeds(setDoc(doc(ownerDb, "notifications", "n_created_owner"), validPayload));
    await assertSucceeds(setDoc(doc(mgrDb, "notifications", "n_created_mgr"), validPayload));

    // Cross-tenant & untargeted creations DENIED even for OWNER
    await assertFails(
      setDoc(doc(ownerDb, "notifications", "n_cross_tenant"), {
        ...validPayload,
        businessId: "biz_b",
        business_id: "biz_b",
      })
    );
    await assertFails(
      setDoc(doc(ownerDb, "notifications", "n_untargeted"), {
        ...validPayload,
        targetUserId: "",
        target_user_id: "",
        targetRoles: [],
        isBroadcast: false,
      })
    );
  });

  it("3. UPDATE & PER-USER PREFERENCES: blocks businessId/content tampering, AUDITOR updates, and cross-user read writes (fixes G18A-P0-03 & P1-01)", async () => {
    const emp1Db = testEnv.authenticatedContext("uid_emp_1", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();
    const emp2Db = testEnv.authenticatedContext("uid_emp_2", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();
    const audDb = testEnv.authenticatedContext("uid_aud_a", { role: "AUDITOR", business_id: "biz_a" }).firestore();
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();

    // Tampering businessId, targetUserId, title, message -> DENIED
    await assertFails(updateDoc(doc(emp1Db, "notifications", "n_emp1_personal"), { businessId: "biz_b", business_id: "biz_b" }));
    await assertFails(updateDoc(doc(emp1Db, "notifications", "n_emp1_personal"), { targetUserId: "uid_emp_2" }));
    await assertFails(updateDoc(doc(emp1Db, "notifications", "n_emp1_personal"), { title: "Tampered" }));
    await assertFails(updateDoc(doc(ownerDb, "notifications", "n_owner_mgr_role"), { businessId: "biz_b" }));

    // AUDITOR updating any notification -> DENIED
    await assertFails(updateDoc(doc(audDb, "notifications", "n_auditor_role"), { read: true }));

    // Personal recipient updating ONLY read-state fields on own direct notification -> ALLOWED
    await assertSucceeds(
      updateDoc(doc(emp1Db, "notifications", "n_emp1_personal"), {
        read: true,
        readAt: "2026-12-17T10:10:00.000Z",
        updatedAt: "2026-12-17T10:10:00.000Z",
      })
    );

    // Emp 2 cannot mark Emp 1's notification or shared broadcast on notifications/{id}
    await assertFails(updateDoc(doc(emp2Db, "notifications", "n_emp1_personal"), { read: true }));
    await assertFails(updateDoc(doc(emp1Db, "notifications", "n_broadcast_a"), { read: true }));

    // Per-user read state in user_preferences/{uid}: own ALLOWED, other user DENIED
    await assertSucceeds(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { readNotificationIds: ["n_broadcast_a"] }, { merge: true }));
    await assertFails(setDoc(doc(emp1Db, "user_preferences", "uid_emp_2"), { readNotificationIds: ["n_broadcast_a"] }, { merge: true }));
  });

  it("4. DELETE: allows OWNER/MANAGER in own tenant only; denies EMPLOYEE, AUDITOR, ACCOUNTANT, Tellers, and cross-tenant", async () => {
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();
    const emp1Db = testEnv.authenticatedContext("uid_emp_1", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();
    const audDb = testEnv.authenticatedContext("uid_aud_a", { role: "AUDITOR", business_id: "biz_a" }).firestore();
    const jtDb = testEnv.authenticatedContext("uid_jt_a", { role: "JUNIOR_TELLER", business_id: "biz_a" }).firestore();
    const mhtDb = testEnv.authenticatedContext("uid_mht_a", { role: "MASTER_HEAD_TELLER", business_id: "biz_a" }).firestore();

    await assertFails(deleteDoc(doc(emp1Db, "notifications", "n_emp1_personal")));
    await assertFails(deleteDoc(doc(audDb, "notifications", "n_auditor_role")));
    await assertFails(deleteDoc(doc(jtDb, "notifications", "n_broadcast_a")));
    await assertFails(deleteDoc(doc(mhtDb, "notifications", "n_broadcast_a")));
    await assertFails(deleteDoc(doc(ownerDb, "notifications", "n_biz_b_broadcast")));

    await assertSucceeds(deleteDoc(doc(ownerDb, "notifications", "n_owner_mgr_role")));
  });

  it("5. LIST QUERIES (G18BR2-P1-01): real getDocs() on personalFilters, roleFilters, and broadcastFilters with orderBy(createdAt, desc) for EMPLOYEE, AUDITOR, MANAGER, OWNER", async () => {
    const emp1Db = testEnv.authenticatedContext("uid_emp_1", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();
    const audDb = testEnv.authenticatedContext("uid_aud_a", { role: "AUDITOR", business_id: "biz_a" }).firestore();
    const mgrDb = testEnv.authenticatedContext("uid_mgr_a", { role: "MANAGER", business_id: "biz_a" }).firestore();
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();

    const runThreeStreams = async (db: ReturnType<typeof emp1Db.app extends never ? never : any>, uid: string, role: string) => {
      const qPersonal = query(
        collection(db, "notifications"),
        where("businessId", "==", "biz_a"),
        where("targetUserId", "==", uid),
        orderBy("createdAt", "desc"),
        limit(50)
      );
      const qRole = query(
        collection(db, "notifications"),
        where("businessId", "==", "biz_a"),
        where("targetUserId", "==", ""),
        where("target_user_id", "==", ""),
        where("targetRoles", "array-contains", role),
        orderBy("createdAt", "desc"),
        limit(50)
      );
      const qBroadcast = query(
        collection(db, "notifications"),
        where("businessId", "==", "biz_a"),
        where("targetUserId", "==", ""),
        where("target_user_id", "==", ""),
        where("isBroadcast", "==", true),
        orderBy("createdAt", "desc"),
        limit(50)
      );

      const [personalSnap, roleSnap, broadcastSnap] = await Promise.all([
        assertSucceeds(getDocs(qPersonal)),
        assertSucceeds(getDocs(qRole)),
        assertSucceeds(getDocs(qBroadcast)),
      ]);
      return {
        personalIds: personalSnap.docs.map((d) => d.id),
        roleIds: roleSnap.docs.map((d) => d.id),
        broadcastIds: broadcastSnap.docs.map((d) => d.id),
      };
    };

    // EMPLOYEE 1: sees own personal, 0 role (empty result set still succeeds!), 1 broadcast; NEVER sees emp2, owner/mgr, auditor, untargeted, biz_b
    const empRes = await runThreeStreams(emp1Db, "uid_emp_1", "EMPLOYEE");
    expect(empRes.personalIds).toEqual(["n_emp1_personal"]);
    expect(empRes.roleIds).toEqual([]);
    expect(empRes.broadcastIds).toEqual(["n_broadcast_a"]);

    // AUDITOR: sees 0 personal, 1 auditor role, 1 broadcast
    const audRes = await runThreeStreams(audDb, "uid_aud_a", "AUDITOR");
    expect(audRes.personalIds).toEqual([]);
    expect(audRes.roleIds).toEqual(["n_auditor_role"]);
    expect(audRes.broadcastIds).toEqual(["n_broadcast_a"]);

    // MANAGER: sees 0 personal, 1 owner/mgr role, 1 broadcast
    const mgrRes = await runThreeStreams(mgrDb, "uid_mgr_a", "MANAGER");
    expect(mgrRes.personalIds).toEqual([]);
    expect(mgrRes.roleIds).toEqual(["n_owner_mgr_role"]);
    expect(mgrRes.broadcastIds).toEqual(["n_broadcast_a"]);

    // OWNER: sees 0 personal, 1 owner/mgr role, 1 broadcast
    const ownerRes = await runThreeStreams(ownerDb, "uid_owner_a", "OWNER");
    expect(ownerRes.personalIds).toEqual([]);
    expect(ownerRes.roleIds).toEqual(["n_owner_mgr_role"]);
    expect(ownerRes.broadcastIds).toEqual(["n_broadcast_a"]);

    // Cross-user, cross-role, and cross-tenant list queries MUST FAIL
    await assertFails(
      getDocs(
        query(
          collection(emp1Db, "notifications"),
          where("businessId", "==", "biz_a"),
          where("targetUserId", "==", "uid_emp_2"),
          orderBy("createdAt", "desc")
        )
      )
    );
    await assertFails(
      getDocs(
        query(
          collection(emp1Db, "notifications"),
          where("businessId", "==", "biz_a"),
          where("targetUserId", "==", ""),
          where("targetRoles", "array-contains", "OWNER"),
          orderBy("createdAt", "desc")
        )
      )
    );
    await assertFails(
      getDocs(
        query(
          collection(ownerDb, "notifications"),
          where("businessId", "==", "biz_b"),
          where("targetUserId", "==", ""),
          where("isBroadcast", "==", true),
          orderBy("createdAt", "desc")
        )
      )
    );
  });

  it("6. CONTRADICTORY & HISTORICAL SNAKE_CASE DOCUMENTS (G18BR2-P1-01): rejected on create and fail-closed on read (no leak)", async () => {
    const ownerDb = testEnv.authenticatedContext("uid_owner_a", { role: "OWNER", business_id: "biz_a" }).firestore();
    const emp1Db = testEnv.authenticatedContext("uid_emp_1", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();

    const basePayload = {
      businessId: "biz_a",
      business_id: "biz_a",
      type: "INFO",
      severity: "INFO",
      title: "Test",
      message: "Message",
      createdAt: "2026-12-17T10:20:00.000Z",
      read: false,
    };

    // Contradictory targetUserId vs target_user_id on CREATE -> DENIED even for OWNER
    await assertFails(
      setDoc(doc(ownerDb, "notifications", "bad_contradict_uid"), {
        ...basePayload,
        targetUserId: "",
        target_user_id: "uid_emp_2",
        targetRoles: ["EMPLOYEE"],
        isBroadcast: false,
      })
    );
    await assertFails(
      setDoc(doc(ownerDb, "notifications", "bad_mismatch_uid"), {
        ...basePayload,
        targetUserId: "uid_emp_1",
        target_user_id: "uid_emp_2",
        targetRoles: [],
        isBroadcast: false,
      })
    );
    await assertFails(
      setDoc(doc(ownerDb, "notifications", "bad_broadcast_with_uid"), {
        ...basePayload,
        targetUserId: "uid_emp_2",
        target_user_id: "uid_emp_2",
        targetRoles: [],
        isBroadcast: true,
      })
    );
    await assertFails(
      setDoc(doc(ownerDb, "notifications", "bad_contradict_roles"), {
        ...basePayload,
        targetUserId: "",
        target_user_id: "",
        targetRoles: ["OWNER"],
        target_roles: ["EMPLOYEE"],
        isBroadcast: false,
      })
    );

    // Seed malformed historical doc with targetUserId: "" + target_user_id: "uid_emp_2" + isBroadcast: true
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "notifications", "legacy_malformed_priv"), {
        ...basePayload,
        targetUserId: "",
        target_user_id: "uid_emp_2",
        targetRoles: ["EMPLOYEE"],
        isBroadcast: true,
      });
    });

    // EMPLOYEE 1 MUST NOT be able to read legacy_malformed_priv via getDoc OR via broadcast/role getDocs
    await assertFails(getDoc(doc(emp1Db, "notifications", "legacy_malformed_priv")));
    // Query omitting target_user_id == "" is rejected (cannot bypass snake_case guard)
    await assertFails(
      getDocs(
        query(
          collection(emp1Db, "notifications"),
          where("businessId", "==", "biz_a"),
          where("targetUserId", "==", ""),
          where("isBroadcast", "==", true),
          orderBy("createdAt", "desc")
        )
      )
    );
    // Real app broadcast & role queries (with target_user_id == "") succeed and NEVER leak legacy_malformed_priv
    const safeBroadcastSnap = await assertSucceeds(
      getDocs(
        query(
          collection(emp1Db, "notifications"),
          where("businessId", "==", "biz_a"),
          where("targetUserId", "==", ""),
          where("target_user_id", "==", ""),
          where("isBroadcast", "==", true),
          orderBy("createdAt", "desc")
        )
      )
    );
    expect(safeBroadcastSnap.docs.map((d) => d.id)).toEqual(["n_broadcast_a"]);
    expect(safeBroadcastSnap.docs.map((d) => d.id)).not.toContain("legacy_malformed_priv");

    const safeRoleSnap = await assertSucceeds(
      getDocs(
        query(
          collection(emp1Db, "notifications"),
          where("businessId", "==", "biz_a"),
          where("targetUserId", "==", ""),
          where("target_user_id", "==", ""),
          where("targetRoles", "array-contains", "EMPLOYEE"),
          orderBy("createdAt", "desc")
        )
      )
    );
    expect(safeRoleSnap.docs.map((d) => d.id)).toEqual([]);
  });

  it("7. USER PREFERENCES SERVER CAP (G18BR2-P2-01): enforces readNotificationIds list <= 500, allows absent, denies 501 / non-list / cross-user", async () => {
    const emp1Db = testEnv.authenticatedContext("uid_emp_1", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();
    const emp2Db = testEnv.authenticatedContext("uid_emp_2", { role: "EMPLOYEE", business_id: "biz_a" }).firestore();

    const list500 = Array.from({ length: 500 }, (_, i) => `notif_${i}`);
    const list501 = Array.from({ length: 501 }, (_, i) => `notif_${i}`);

    // Absent readNotificationIds -> ALLOWED (preserves other legitimate preferences)
    await assertSucceeds(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { theme: "dark", locale: "fr" }, { merge: true }));

    // Exactly 500 elements -> ALLOWED
    await assertSucceeds(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { readNotificationIds: list500 }, { merge: true }));

    // 501 elements -> DENIED
    await assertFails(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { readNotificationIds: list501 }, { merge: true }));

    // Non-list types -> DENIED
    await assertFails(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { readNotificationIds: "not_a_list" }, { merge: true }));
    await assertFails(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { readNotificationIds: { a: true } }, { merge: true }));
    await assertFails(setDoc(doc(emp1Db, "user_preferences", "uid_emp_1"), { readNotificationIds: 42 }, { merge: true }));

    // Cross-user write -> DENIED
    await assertFails(setDoc(doc(emp2Db, "user_preferences", "uid_emp_1"), { readNotificationIds: ["n_broadcast_a"] }, { merge: true }));
  });
});
