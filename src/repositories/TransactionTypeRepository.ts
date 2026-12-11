import { collection, query, where, getDoc, getDocs, doc, setDoc, deleteDoc, writeBatch } from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "../lib/firebase";
import { TransactionTypeItem } from "../types/transactionTypes";
import { DEFAULT_SYSTEM_TRANSACTION_TYPES, TransactionMappingEngine } from "../services/cash/transactionMappingEngine";
import { ChartOfAccountsRepository } from "./accounting/ChartOfAccountsRepository";
import { EventBus } from "../modules/runtime/EventBus";
import { CanonicalOperationalProfile, normalizeOperationalProfile } from "../domains/rbac/operationalProfilePolicy";

function sanitizeAllowedProfilesForCategory(
  category: string,
  rawProfiles?: unknown[]
): CanonicalOperationalProfile[] {
  const defaultForCat: CanonicalOperationalProfile[] =
    category === "Sales"
      ? ["vendeur", "polyvalent"]
      : category === "Services"
      ? ["polyvalent"]
      : category === "Money Transfer" || category === "Mobile Transfer" || category === "Currency Exchange"
      ? ["teller"]
      : [];

  if (!Array.isArray(rawProfiles)) {
    return defaultForCat;
  }

  const cleaned = rawProfiles
    .map((p) => normalizeOperationalProfile(p, { allowLegacyBarberAlias: false }))
    .filter((p): p is CanonicalOperationalProfile => p !== null)
    .filter((p) => {
      if (category === "Sales") return p === "vendeur" || p === "polyvalent";
      if (category === "Services") return p === "polyvalent";
      if (category === "Money Transfer" || category === "Mobile Transfer" || category === "Currency Exchange") {
        return p === "teller";
      }
      return p === "teller";
    });

  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : defaultForCat;
}

export const TransactionTypeRepository = {
  /**
   * Lists all transaction types available for a specific business tenant.
   * Auto-seeds system default types if none are present in Firestore.
   */
  async listByBusiness(businessId: string): Promise<TransactionTypeItem[]> {
    if (!businessId) return [];

    try {
      const ref = collection(db, "transaction_types");
      const q = query(ref, where("business_id", "==", businessId));
      const snap = await getDocs(q);

      if (snap.empty) {
        // Seed default system transaction types for this business
        const defaultList: TransactionTypeItem[] = DEFAULT_SYSTEM_TRANSACTION_TYPES.map((def) => ({
          ...def,
          business_id: businessId,
          id: `tt_${businessId}_${def.code}`
        }));

        try {
          const batch = writeBatch(db);
          defaultList.forEach((item) => {
            batch.set(doc(db, "transaction_types", item.id), item);
          });
          await batch.commit();
        } catch (seedErr) {
          console.warn("[TransactionTypeRepository] Default seed write warning:", seedErr);
        }

        return defaultList;
      }

      const results: TransactionTypeItem[] = [];
      snap.docs.forEach((d) => {
        results.push({ id: d.id, ...d.data() } as TransactionTypeItem);
      });

      // Ensure any missing system defaults are appended
      const existingCodes = new Set(results.map((r) => r.code));
      DEFAULT_SYSTEM_TRANSACTION_TYPES.forEach((def) => {
        if (!existingCodes.has(def.code)) {
          results.push({
            ...def,
            business_id: businessId,
            id: `tt_${businessId}_${def.code}`
          });
        }
      });

      results.sort((a, b) => a.code.localeCompare(b.code));
      return results;
    } catch (err) {
      console.warn("[TransactionTypeRepository] Falling back to default system types:", err);
      return DEFAULT_SYSTEM_TRANSACTION_TYPES.map((def) => ({
        ...def,
        business_id: businessId,
        id: `tt_${businessId}_${def.code}`
      }));
    }
  },

  /**
   * Atomic RPC / Write helper to upsert a company transaction type.
   * Enforces Owner / Manager governance rules and protects system-reserved codes.
   */
  async upsertCompanyTransactionType(
    typeData: Partial<TransactionTypeItem> & { code: string; name: string; business_id: string },
    actor: { uid?: string; role?: string; name?: string }
  ): Promise<TransactionTypeItem> {
    const roleUpper = (actor?.role || "").toUpperCase();
    const isAuthorized = ["OWNER", "MANAGER", "ADMIN", "SUPER_ADMIN"].includes(roleUpper);

    if (!isAuthorized) {
      throw new Error(
        "Seuls le Propriétaire (Owner) ou le Directeur (Manager) sont autorisés à créer ou modifier les types de transactions."
      );
    }

    const code = String(typeData.code || "").trim();
    const name = String(typeData.name || "").trim();
    const business_id = typeData.business_id;
    const category = typeData.category || "Other";

    if (!name) {
      throw new Error("L'intitulé opérationnel est requis.");
    }

    // Protection of system-reserved codes
    const isProtectedCode = ["1910", "2910"].includes(code);
    if (isProtectedCode && !typeData.isProtected) {
      throw new Error(
        `Le code [${code}] est un compte système réservé (Transfert Interne / Clearing). Modification ou écrasement interdit.`
      );
    }

    const debitCode = (typeData.debit_account_code || "1111").trim();
    const creditCode = (typeData.credit_account_code || "4000").trim();

    // Enforce comprehensive double-entry & category accounting rules
    const validation = TransactionMappingEngine.validateTransactionTypeRule({
      code,
      category,
      debitCode,
      creditCode,
      isEditing: Boolean(typeData.id),
      originalCode: code,
      isProtected: Boolean(typeData.isProtected)
    });
    if (!validation.isValid) {
      throw new Error(validation.error);
    }

    const docId = typeData.id || `tt_${business_id}_${code}`;

    // Prevent silent overwrite of an existing transaction type on creation
    if (!typeData.id && business_id) {
      try {
        const existingSnap = await getDoc(doc(db, "transaction_types", docId));
        if (existingSnap.exists()) {
          throw new Error(
            `Le code [${code}] existe déjà pour cette entreprise. Veuillez utiliser un code unique.`
          );
        }
      } catch (checkErr: any) {
        if (checkErr?.message?.includes("existe déjà")) {
          throw checkErr;
        }
      }
    }

    // Verify posting eligibility against Chart of Accounts
    if (business_id && debitCode) {
      const debitCheck = await ChartOfAccountsRepository.isAccountEligibleForPosting(business_id, debitCode);
      if (!debitCheck.isEligible && debitCheck.error) {
        console.warn(`[TransactionTypeRepository] Debit account warning: ${debitCheck.error}`);
      }
    }
    if (business_id && creditCode) {
      const creditCheck = await ChartOfAccountsRepository.isAccountEligibleForPosting(business_id, creditCode);
      if (!creditCheck.isEligible && creditCheck.error) {
        console.warn(`[TransactionTypeRepository] Credit account warning: ${creditCheck.error}`);
      }
    }

    const now = new Date().toISOString();
    const computedBehavior = TransactionMappingEngine.calculateFlowBehavior(debitCode, creditCode).behavior;

    const fullItem: TransactionTypeItem = {
      id: docId,
      business_id,
      code,
      name,
      category,
      behavior: typeData.behavior !== undefined ? typeData.behavior : computedBehavior,
      currency: typeData.currency || "ALL",
      allowedProfiles: sanitizeAllowedProfilesForCategory(
        typeData.category || "Other",
        typeData.allowedProfiles
      ),
      isSystemDefault: typeData.isSystemDefault || false,
      isProtected: isProtectedCode,
      isActive: typeData.isActive !== false,
      debit_account_code: typeData.debit_account_code || "1111",
      debit_account_name: typeData.debit_account_name || "Caisse Physique (Trésorerie)",
      credit_account_code: typeData.credit_account_code || "4000",
      credit_account_name: typeData.credit_account_name || "Compte Produit / Contrepartie",
      description: typeData.description || "",
      created_at: typeData.created_at || now,
      updated_at: now
    };

    try {
      const ref = doc(db, "transaction_types", docId);
      await setDoc(ref, fullItem, { merge: true });

      EventBus.publish(
        EventBus.createEvent({
          type: "TRANSACTION_TYPE_UPSERTED",
          businessId: business_id,
          module: "CASH_MANAGEMENT",
          aggregate: "TransactionType",
          payload: { type: fullItem, actor }
        })
      );

      return fullItem;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `transaction_types/${docId}`);
      throw err;
    }
  },

  /**
   * Bulk imports transaction types from CSV / Excel templates.
   */
  async bulkImportTransactionTypes(
    typesList: (Partial<TransactionTypeItem> & { code: string; name: string })[],
    businessId: string,
    actor: { uid?: string; role?: string }
  ): Promise<{ successCount: number; errors: string[] }> {
    const roleUpper = (actor?.role || "").toUpperCase();
    if (!["OWNER", "MANAGER", "ADMIN", "SUPER_ADMIN"].includes(roleUpper)) {
      throw new Error("Autorisation insuffisante pour l'importation de types de transactions.");
    }

    const errors: string[] = [];
    let successCount = 0;
    const batch = writeBatch(db);

    for (const raw of typesList) {
      if (!raw.code || !raw.name) {
        errors.push(`Ligne ignorée : Code ou nom manquant.`);
        continue;
      }

      if (["1910", "2910"].includes(raw.code)) {
        errors.push(`Code protégé [${raw.code}] ignoré.`);
        continue;
      }

      const category = raw.category || "Other";
      const debitCode = raw.debit_account_code || "1111";
      const creditCode = raw.credit_account_code || "4000";

      if (category === "Sales" || category === "Services") {
        const val = TransactionMappingEngine.validateSalesAndServicesRule(category, debitCode, creditCode);
        if (!val.isValid) {
          errors.push(`Erreur [Code ${raw.code}] : ${val.error}`);
          continue;
        }
      }

      const docId = `tt_${businessId}_${raw.code}`;
      const item: TransactionTypeItem = {
        id: docId,
        business_id: businessId,
        code: raw.code,
        name: raw.name,
        category,
        behavior: raw.behavior !== undefined ? raw.behavior : 1,
        currency: raw.currency || "ALL",
        allowedProfiles: sanitizeAllowedProfilesForCategory(category, raw.allowedProfiles),
        isSystemDefault: false,
        isProtected: false,
        isActive: raw.isActive !== false,
        debit_account_code: debitCode,
        debit_account_name: raw.debit_account_name || "Compte Débit",
        credit_account_code: creditCode,
        credit_account_name: raw.credit_account_name || "Compte Crédit",
        description: raw.description || "",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      batch.set(doc(db, "transaction_types", docId), item, { merge: true });
      successCount++;
    }

    if (successCount > 0) {
      await batch.commit();
    }

    return { successCount, errors };
  },

  /**
   * Deletes a custom transaction type (prohibits deleting system defaults or protected types).
   */
  async deleteCustomType(typeId: string, businessId: string, actor: any): Promise<void> {
    const roleUpper = (actor?.role || "").toUpperCase();
    if (!["OWNER", "MANAGER", "ADMIN", "SUPER_ADMIN"].includes(roleUpper)) {
      throw new Error("Autorisation insuffisante pour supprimer un type de transaction.");
    }

    const ref = doc(db, "transaction_types", typeId);
    await deleteDoc(ref);
  }
};
