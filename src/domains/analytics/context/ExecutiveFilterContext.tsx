import React, { createContext, useContext, useState, useMemo, useCallback } from "react";
import { Employee, LedgerTransaction, AttendanceRecord, PayrollRecord, Branch, Role } from "../../../types";
import { toDateOnly, normalizeDateFilter, isDateInRange, isValidIsoDateStr } from "../../../utils/dateNormalization";
import {
  formatLocalCalendarDate,
  buildScopedFilterStorageKey,
  parseAndValidateAnalyticsUrlParams,
  buildSyncedAnalyticsUrlSearch,
  resolveScopedBranchIdStrict,
} from "../../performance/utils/performanceFilterUtils";

export interface ExecutiveFilters {
  startDate: string;
  endDate: string;
  branchId: string; // "ALL" or ID
  departmentId: string; // "ALL" or ID
  employeeId: string; // "ALL" or ID
  contractType: string; // "ALL" or specific type
  transactionType: string; // "ALL" or specific type
  status: string; // "ALL" or specific status
  currency: string; // "HTG" or "USD"
  businessUnit: string; // "ALL" or specific Unit
  accountingBasis: "CASH" | "ACCRUAL";
  presentationMode: "SIMPLIFIED" | "EXPERT";
  /** @deprecated Use accountingBasis instead */
  accountingMode?: "CASH" | "ACCRUAL";
}

export interface ExecutiveFilterContextState {
  filters: ExecutiveFilters;
  setFilters: (updater: React.SetStateAction<ExecutiveFilters>) => void;
  resetFilters: () => void;
  clearPersistedFilters?: () => void;
  updateFilter: <K extends keyof ExecutiveFilters>(key: K, value: ExecutiveFilters[K]) => void;
  setAccountingBasis: (basis: "CASH" | "ACCRUAL") => void;
  setPresentationMode: (mode: "SIMPLIFIED" | "EXPERT") => void;
  setCurrency: (currency: "HTG" | "USD") => void;
  syncTenantCurrency: (businessId: string, tenantCurrency: "HTG" | "USD") => void;
  syncScopeContext: (params: {
    businessId?: string | null;
    userId?: string | null;
    role?: Role | string;
    branch?: Pick<Branch, "id"> | null;
  }) => void;
  
  // High-fidelity centralized filter utility executors to eliminate duplicate rendering logic
  filterEmployees: (employees: Employee[]) => Employee[];
  filterTransactions: (transactions: LedgerTransaction[]) => LedgerTransaction[];
  filterAttendance: (records: AttendanceRecord[]) => AttendanceRecord[];
  filterPayrolls: (records: PayrollRecord[]) => PayrollRecord[];

  filterVersion: number;
  isFiltering: boolean;
  setIsFiltering: React.Dispatch<React.SetStateAction<boolean>>;
  pendingFilter: ExecutiveFilters | null;
  applyPendingFilter: () => void;
}

const STORAGE_KEY_V3 = "finops_executive_filters_v3";
const STORAGE_KEY_V2 = "finops_executive_filters_v2";
const PERSISTED_FILTER_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours max session lifetime

const getTrailingStartDate = (refDate: Date = new Date()) => {
  const d = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
  d.setDate(d.getDate() - 30);
  return formatLocalCalendarDate(d);
};

export const createDefaultExecutiveFilters = (refDate: Date = new Date()): ExecutiveFilters => ({
  startDate: getTrailingStartDate(refDate),
  endDate: formatLocalCalendarDate(refDate),
  branchId: "ALL",
  departmentId: "ALL",
  employeeId: "ALL",
  contractType: "ALL",
  transactionType: "ALL",
  status: "ALL",
  currency: "HTG",
  businessUnit: "ALL",
  accountingBasis: "CASH",
  presentationMode: "SIMPLIFIED",
  accountingMode: "CASH",
});

const sanitizeRestoredDateBounds = (
  rawStart: unknown,
  rawEnd: unknown,
  fallbackStart: string,
  fallbackEnd: string
): { startDate: string; endDate: string } => {
  const s = typeof rawStart === "string" ? rawStart.trim() : undefined;
  const e = typeof rawEnd === "string" ? rawEnd.trim() : undefined;

  if (s === undefined || e === undefined) {
    return { startDate: fallbackStart, endDate: fallbackEnd };
  }

  // Empty strings represent an explicit unbounded "All Dates" selection
  const sValid = s === "" || isValidIsoDateStr(s);
  const eValid = e === "" || isValidIsoDateStr(e);
  if (!sValid || !eValid) {
    return { startDate: fallbackStart, endDate: fallbackEnd };
  }

  if (s && e && s > e) {
    return { startDate: fallbackStart, endDate: fallbackEnd };
  }

  return { startDate: s, endDate: e };
};

export const loadPersistedExecutiveFilters = (
  refDate: Date = new Date(),
  storageKey: string = STORAGE_KEY_V3,
  options?: {
    urlSearch?: string;
    role?: Role | string;
    branch?: Pick<Branch, "id"> | null;
  }
): ExecutiveFilters => {
  const defaults = createDefaultExecutiveFilters(refDate);
  const todayStr = formatLocalCalendarDate(refDate);
  let restored = defaults;

  try {
    // Purge legacy unvalidated v2 storage key so stale historical dates cannot silently migrate
    if (localStorage.getItem(STORAGE_KEY_V2) !== null) {
      localStorage.removeItem(STORAGE_KEY_V2);
    }

    const rawV3 = localStorage.getItem(storageKey);
    if (rawV3) {
      const parsed = JSON.parse(rawV3);
      if (!parsed || typeof parsed !== "object") {
        localStorage.removeItem(storageKey);
      } else {
        const persistedAt = typeof parsed._persistedAt === "number" ? parsed._persistedAt : 0;
        const persistedDate = typeof parsed._persistedDate === "string" ? parsed._persistedDate : "";
        const isStaleSession =
          !persistedAt ||
          (refDate.getTime() - persistedAt) > PERSISTED_FILTER_TTL_MS ||
          (persistedDate !== "" && persistedDate !== todayStr);

        const basis: "CASH" | "ACCRUAL" =
          parsed.accountingBasis === "ACCRUAL" || parsed.accountingMode === "ACCRUAL"
            ? "ACCRUAL"
            : "CASH";
        const presentationMode: "SIMPLIFIED" | "EXPERT" =
          parsed.presentationMode === "EXPERT" ? "EXPERT" : "SIMPLIFIED";

        if (isStaleSession) {
          restored = {
            ...defaults,
            accountingBasis: basis,
            presentationMode,
            accountingMode: basis,
          };
          localStorage.setItem(
            storageKey,
            JSON.stringify({
              ...restored,
              _persistedAt: refDate.getTime(),
              _persistedDate: todayStr,
            })
          );
        } else {
          const validDates = sanitizeRestoredDateBounds(
            parsed.startDate,
            parsed.endDate,
            defaults.startDate,
            defaults.endDate
          );

          restored = {
            ...defaults,
            startDate: validDates.startDate,
            endDate: validDates.endDate,
            branchId: typeof parsed.branchId === "string" && parsed.branchId ? parsed.branchId : "ALL",
            departmentId: typeof parsed.departmentId === "string" && parsed.departmentId ? parsed.departmentId : "ALL",
            employeeId: typeof parsed.employeeId === "string" && parsed.employeeId ? parsed.employeeId : "ALL",
            contractType: typeof parsed.contractType === "string" && parsed.contractType ? parsed.contractType : "ALL",
            transactionType: typeof parsed.transactionType === "string" && parsed.transactionType ? parsed.transactionType : "ALL",
            status: typeof parsed.status === "string" && parsed.status ? parsed.status : "ALL",
            currency: typeof parsed.currency === "string" && parsed.currency ? parsed.currency : "HTG",
            businessUnit: typeof parsed.businessUnit === "string" && parsed.businessUnit ? parsed.businessUnit : "ALL",
            accountingBasis: basis,
            presentationMode,
            accountingMode: basis,
          };
        }
      }
    }
  } catch (err) {
    console.warn("[ExecutiveFilterContext] Failed to load persisted filters:", err);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // Ignore storage access errors
    }
  }

  // Merge validated URL query parameters (takes precedence on reload, never widens branch scope)
  const searchStr =
    options?.urlSearch !== undefined
      ? options.urlSearch
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  const fromUrl = parseAndValidateAnalyticsUrlParams(searchStr, options?.role, options?.branch);
  const merged: ExecutiveFilters = {
    ...restored,
    ...(fromUrl.startDate && fromUrl.endDate
      ? { startDate: fromUrl.startDate, endDate: fromUrl.endDate }
      : {}),
    ...(fromUrl.branchId ? { branchId: fromUrl.branchId } : {}),
    ...(fromUrl.departmentId ? { departmentId: fromUrl.departmentId } : {}),
    ...(fromUrl.accountingBasis
      ? { accountingBasis: fromUrl.accountingBasis, accountingMode: fromUrl.accountingBasis }
      : {}),
    ...(fromUrl.presentationMode ? { presentationMode: fromUrl.presentationMode } : {}),
    ...(fromUrl.currency ? { currency: fromUrl.currency } : {}),
  };

  merged.branchId = resolveScopedBranchIdStrict(merged.branchId, options?.role, options?.branch);
  return merged;
};

const ExecutiveFilterContext = createContext<ExecutiveFilterContextState | null>(null);

/**
 * Removes exclusively the active scoped filter key from localStorage (never touches other tenants/users)
 * and returns fail-closed default filters preserving role branch restrictions.
 */
export function clearScopedExecutiveFilterStorage(
  activeKey: string,
  role?: Role | string,
  branch?: Pick<Branch, "id"> | null,
  refDate: Date = new Date()
): ExecutiveFilters {
  const freshDefaults = createDefaultExecutiveFilters(refDate);
  freshDefaults.branchId = resolveScopedBranchIdStrict(freshDefaults.branchId, role, branch);
  try {
    if (activeKey) {
      localStorage.removeItem(activeKey);
    }
  } catch {
    // Ignore storage access errors
  }
  return freshDefaults;
}

/**
 * Resolves filters when binding or switching tenant/user scope.
 * On a tenant/user switch, NEVER re-imports branchId/departmentId from the previous tenant's URL.
 */
export function resolveFiltersForScopeChange(params: {
  nextStorageKey: string;
  isTenantOrUserSwitch: boolean;
  urlSearch?: string;
  role?: Role | string;
  branch?: Pick<Branch, "id"> | null;
  refDate?: Date;
}): ExecutiveFilters {
  const effectiveUrlSearch = params.isTenantOrUserSwitch ? "" : params.urlSearch;
  return loadPersistedExecutiveFilters(
    params.refDate || new Date(),
    params.nextStorageKey,
    {
      urlSearch: effectiveUrlSearch,
      role: params.role,
      branch: params.branch,
    }
  );
}

export const ExecutiveFilterProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [filters, setFilters] = useState<ExecutiveFilters>(() =>
    createDefaultExecutiveFilters()
  );
  const [filterVersion, setFilterVersion] = useState(1);
  const [isFiltering, setIsFiltering] = useState(false);
  const [pendingFilter, setPendingFilter] = useState<ExecutiveFilters | null>(null);
  const [activeStorageKey, setActiveStorageKey] = useState<string>(STORAGE_KEY_V3);
  const [isScopeResolved, setIsScopeResolved] = useState<boolean>(false);
  const syncedBusinessIdRef = React.useRef<string | null>(null);
  const scopeKeyRef = React.useRef<string | null>(null);
  const scopeRoleRef = React.useRef<Role | string | undefined>(undefined);
  const scopeBranchRef = React.useRef<Pick<Branch, "id"> | null | undefined>(undefined);
  const userSelectedCurrencyRef = React.useRef<boolean>(false);

  React.useEffect(() => {
    // P3 (Gate 19B-2S): Never persist filters into the unscoped legacy global key before tenant/user scope is resolved
    if (!isScopeResolved) {
      return;
    }
    console.debug("[ExecutiveFilterContext] Filters propagated to application:", {
      filters,
      filterVersion,
      isFiltering,
      hasPending: !!pendingFilter,
      storageKey: activeStorageKey,
    });
    try {
      localStorage.setItem(
        activeStorageKey,
        JSON.stringify({
          ...filters,
          _persistedAt: Date.now(),
          _persistedDate: formatLocalCalendarDate(new Date()),
        })
      );
    } catch (err) {
      console.warn("[ExecutiveFilterContext] Failed to persist filters to localStorage:", err);
    }
    if (typeof window !== "undefined" && window.location.pathname.includes("/dashboard")) {
      try {
        const currentParams = new URLSearchParams(window.location.search);
        const currentTab = currentParams.get("tab");
        if (!currentTab || currentTab === "dashboard" || currentTab === "performance") {
          const nextSearch = buildSyncedAnalyticsUrlSearch(window.location.search, {
            startDate: filters.startDate,
            endDate: filters.endDate,
            branchId: filters.branchId,
            departmentId: filters.departmentId,
            accountingBasis: filters.accountingBasis,
            presentationMode: filters.presentationMode,
            currency: filters.currency,
            biTab: currentParams.get("biTab") || undefined,
          });
          if (nextSearch !== window.location.search) {
            window.history.replaceState(
              window.history.state,
              "",
              `${window.location.pathname}${nextSearch}${window.location.hash || ""}`
            );
          }
        }
      } catch {
        // Ignore history restrictions in non-browser environments
      }
    }
  }, [filters, filterVersion, isFiltering, pendingFilter, activeStorageKey, isScopeResolved]);

  const resetFilters = useCallback(() => {
    const freshDefaults = createDefaultExecutiveFilters();
    freshDefaults.branchId = resolveScopedBranchIdStrict(
      freshDefaults.branchId,
      scopeRoleRef.current,
      scopeBranchRef.current
    );
    console.debug("[ExecutiveFilterContext] resetFilters triggered, target freshDefaults:", freshDefaults);
    try {
      localStorage.removeItem(STORAGE_KEY_V2);
      localStorage.setItem(
        activeStorageKey,
        JSON.stringify({
          ...freshDefaults,
          _persistedAt: Date.now(),
          _persistedDate: formatLocalCalendarDate(new Date()),
        })
      );
    } catch {
      // Ignore storage access errors
    }
    if (isFiltering) {
      setPendingFilter(freshDefaults);
    } else {
      setFilters(freshDefaults);
      setFilterVersion((v) => v + 1);
    }
  }, [isFiltering, activeStorageKey]);

  const clearPersistedFilters = useCallback(() => {
    const freshDefaults = clearScopedExecutiveFilterStorage(
      activeStorageKey,
      scopeRoleRef.current,
      scopeBranchRef.current
    );
    setFilters(freshDefaults);
    setPendingFilter(null);
    setFilterVersion((v) => v + 1);
  }, [activeStorageKey]);

  const updateFilter = useCallback(<K extends keyof ExecutiveFilters>(key: K, value: ExecutiveFilters[K]) => {
    console.debug(`[ExecutiveFilterContext] updateFilter called for key '${key}':`, value);
    setFilters((prev) => {
      if (prev[key] === value) return prev;
      const updated = { ...prev, [key]: value };
      console.debug("[ExecutiveFilterContext] Direct filter update applied:", updated);
      setFilterVersion((v) => v + 1);
      return updated;
    });
    setPendingFilter(null);
  }, []);

  const setAccountingBasis = useCallback((basis: "CASH" | "ACCRUAL") => {
    setFilters((prev) => {
      if (prev.accountingBasis === basis && prev.accountingMode === basis) return prev;
      setFilterVersion((v) => v + 1);
      return { ...prev, accountingBasis: basis, accountingMode: basis };
    });
    setPendingFilter(null);
  }, []);

  const setCurrency = useCallback((currency: "HTG" | "USD") => {
    const normalized: "HTG" | "USD" = currency === "USD" ? "USD" : "HTG";
    userSelectedCurrencyRef.current = true;
    setFilters((prev) => {
      if (prev.currency === normalized) return prev;
      setFilterVersion((v) => v + 1);
      return { ...prev, currency: normalized };
    });
    setPendingFilter(null);
  }, []);

  const syncTenantCurrency = useCallback((businessId: string, tenantCurrency: "HTG" | "USD") => {
    if (!businessId) return;
    if (syncedBusinessIdRef.current === businessId) return;
    const isTenantSwitch = syncedBusinessIdRef.current !== null && syncedBusinessIdRef.current !== businessId;
    syncedBusinessIdRef.current = businessId;
    if (isTenantSwitch) {
      userSelectedCurrencyRef.current = false;
    }
    if (userSelectedCurrencyRef.current) return;
    const normalized: "HTG" | "USD" = tenantCurrency === "USD" ? "USD" : "HTG";
    setFilters((prev) => {
      if (prev.currency === normalized) return prev;
      setFilterVersion((v) => v + 1);
      return { ...prev, currency: normalized };
    });
  }, []);

  const syncScopeContext = useCallback(
    (params: {
      businessId?: string | null;
      userId?: string | null;
      role?: Role | string;
      branch?: Pick<Branch, "id"> | null;
    }) => {
      scopeRoleRef.current = params.role;
      scopeBranchRef.current = params.branch;

      const nextStorageKey = buildScopedFilterStorageKey(params.businessId, params.userId);
      const isTenantOrUserSwitch = scopeKeyRef.current !== null && scopeKeyRef.current !== nextStorageKey;
      const isFirstScopeBind = scopeKeyRef.current === null;
      scopeKeyRef.current = nextStorageKey;

      if (isTenantOrUserSwitch || isFirstScopeBind) {
        setActiveStorageKey(nextStorageKey);
        setIsScopeResolved(true);
        const restored = resolveFiltersForScopeChange({
          nextStorageKey,
          isTenantOrUserSwitch,
          urlSearch: typeof window !== "undefined" ? window.location.search : "",
          role: params.role,
          branch: params.branch,
        });
        if (isTenantOrUserSwitch && typeof window !== "undefined") {
          try {
            const nextSearch = buildSyncedAnalyticsUrlSearch(window.location.search, {
              startDate: restored.startDate,
              endDate: restored.endDate,
              branchId: restored.branchId,
              departmentId: restored.departmentId,
              accountingBasis: restored.accountingBasis,
              presentationMode: restored.presentationMode,
              currency: restored.currency,
            });
            if (nextSearch !== window.location.search) {
              window.history.replaceState(
                window.history.state,
                "",
                `${window.location.pathname}${nextSearch}${window.location.hash || ""}`
              );
            }
          } catch {
            // Ignore history restrictions in non-browser environments
          }
        }
        setFilters(restored);
        setFilterVersion((v) => v + 1);
        return;
      }

      setFilters((prev) => {
        const enforcedBranch = resolveScopedBranchIdStrict(prev.branchId, params.role, params.branch);
        if (enforcedBranch === prev.branchId) return prev;
        setFilterVersion((v) => v + 1);
        return { ...prev, branchId: enforcedBranch };
      });
    },
    []
  );

  const setPresentationMode = useCallback((mode: "SIMPLIFIED" | "EXPERT") => {
    updateFilter("presentationMode", mode);
  }, [updateFilter]);

  const setFiltersWithVersion = useCallback((updater: React.SetStateAction<ExecutiveFilters>) => {
    setFilters((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next === prev) return prev;
      console.debug("[ExecutiveFilterContext] setFilters (active) updated:", next);
      setFilterVersion((v) => v + 1);
      return next;
    });
    setPendingFilter(null);
  }, []);

  const applyPendingFilter = useCallback(() => {
    if (pendingFilter) {
      setFilters(pendingFilter);
      setFilterVersion((v) => v + 1);
      setPendingFilter(null);
    }
  }, [pendingFilter]);

  // Pure memoized central filters
  const filterEmployees = useMemo(() => {
    return (employees: Employee[]): Employee[] => {
      return (employees || []).filter((e) => {
        const eBranch = e.branchId || (e as any).branch_id;
        const eDept = e.departmentId || (e as any).department_id;
        if (filters.branchId !== "ALL" && (!eBranch || eBranch !== filters.branchId)) return false;
        if (filters.departmentId !== "ALL" && (!eDept || eDept !== filters.departmentId)) return false;
        if (filters.employeeId !== "ALL" && (!e.id || e.id !== filters.employeeId)) return false;
        return true;
      });
    };
  }, [filters.branchId, filters.departmentId, filters.employeeId]);

  const filterTransactions = useMemo(() => {
    return (transactions: LedgerTransaction[]): LedgerTransaction[] => {
      const normBounds = normalizeDateFilter(filters.startDate, filters.endDate);
      return (transactions || []).filter((tx) => {
        const txEmp = tx.employeeId || (tx as any).employee_id;
        const txBranch = tx.branchId || (tx as any).branch_id || (tx as any).cost_center_id;
        const txDept = tx.departmentId || (tx as any).department_id || (tx as any).department;
        if (filters.branchId !== "ALL" && (!txBranch || txBranch !== filters.branchId)) return false;
        if (filters.departmentId !== "ALL" && (!txDept || txDept !== filters.departmentId)) return false;
        if (filters.employeeId !== "ALL" && (!txEmp || txEmp !== filters.employeeId)) return false;
        if (filters.transactionType !== "ALL" && tx.type !== filters.transactionType) return false;
        if (filters.status !== "ALL" && tx.status !== filters.status) return false;
        
        // Date range filtering using SSOT date normalization
        const rawDate =
          tx.date ||
          (tx as any).transaction_date ||
          (tx as any).transactionDate ||
          (tx as any).effectiveAccountingDate ||
          (tx as any).effective_date ||
          (tx as any).date_str ||
          (tx as any).dateStr ||
          (tx as any).created_at ||
          (tx as any).createdAt ||
          (tx as any).timestamp;
        const txDate = toDateOnly(rawDate);
        if (normBounds.startDate && (!txDate || txDate < normBounds.startDate)) return false;
        if (normBounds.endDate && (!txDate || txDate > normBounds.endDate)) return false;
        return true;
      });
    };
  }, [filters.branchId, filters.departmentId, filters.employeeId, filters.transactionType, filters.status, filters.startDate, filters.endDate]);

  const filterAttendance = useMemo(() => {
    return (records: AttendanceRecord[]): AttendanceRecord[] => {
      const normBounds = normalizeDateFilter(filters.startDate, filters.endDate);
      return (records || []).filter((rec) => {
        const rBranch = rec.branchId || (rec as any).branch_id;
        const rDept = rec.departmentId || (rec as any).department_id;
        const rEmp = rec.employeeId || (rec as any).employee_id;
        if (filters.branchId !== "ALL" && (!rBranch || rBranch !== filters.branchId)) return false;
        if (filters.departmentId !== "ALL" && (!rDept || rDept !== filters.departmentId)) return false;
        if (filters.employeeId !== "ALL" && (!rEmp || rEmp !== filters.employeeId)) return false;
        
        // Date range filtering using SSOT date normalization
        const rawDate = rec.date || (rec as any).created_at || (rec as any).createdAt;
        const recDate = toDateOnly(rawDate);
        if (normBounds.startDate && (!recDate || recDate < normBounds.startDate)) return false;
        if (normBounds.endDate && (!recDate || recDate > normBounds.endDate)) return false;
        return true;
      });
    };
  }, [filters.branchId, filters.departmentId, filters.employeeId, filters.startDate, filters.endDate]);

  const filterPayrolls = useMemo(() => {
    return (records: PayrollRecord[]): PayrollRecord[] => {
      const normBounds = normalizeDateFilter(filters.startDate, filters.endDate);
      return (records || []).filter((rec) => {
        const rBranchId = rec.branch_id || (rec as any).branchId;
        const rDeptId = rec.department_id || (rec as any).departmentId;
        const rEmpId = rec.employeeId || rec.employee_id;
        if (filters.branchId !== "ALL" && (!rBranchId || rBranchId !== filters.branchId)) return false;
        if (filters.departmentId !== "ALL" && (!rDeptId || rDeptId !== filters.departmentId)) return false;
        if (filters.employeeId !== "ALL" && (!rEmpId || rEmpId !== filters.employeeId)) return false;
        if (filters.status !== "ALL" && rec.status !== filters.status) return false;
        
        // Date range filtering - check work period overlap with filter bounds
        const pStartRaw = rec.period_start || (rec as any).startDate || (rec as any).periodStart || (rec as any).generated_at || (rec as any).paymentDate || (rec as any).created_at || (rec as any).createdAt;
        const pEndRaw = rec.period_end || (rec as any).endDate || (rec as any).periodEnd || (rec as any).effectiveAccountingDate || pStartRaw;
        if (normBounds.startDate || normBounds.endDate) {
          if (!pStartRaw && !pEndRaw) return false;
          const recStart = toDateOnly(pStartRaw || pEndRaw);
          const recEnd = toDateOnly(pEndRaw || pStartRaw);
          if (!recStart || !recEnd) return false;
          if (normBounds.startDate && recEnd < normBounds.startDate) return false;
          if (normBounds.endDate && recStart > normBounds.endDate) return false;
        }
        return true;
      });
    };
  }, [filters.branchId, filters.departmentId, filters.employeeId, filters.status, filters.startDate, filters.endDate]);

  const contextValue = useMemo(() => ({
    filters,
    setFilters: setFiltersWithVersion,
    resetFilters,
    clearPersistedFilters,
    updateFilter,
    setAccountingBasis,
    setPresentationMode,
    setCurrency,
    syncTenantCurrency,
    syncScopeContext,
    filterEmployees,
    filterTransactions,
    filterAttendance,
    filterPayrolls,
    filterVersion,
    isFiltering,
    setIsFiltering,
    pendingFilter,
    applyPendingFilter,
  }), [
    filters,
    setFiltersWithVersion,
    resetFilters,
    clearPersistedFilters,
    updateFilter,
    setAccountingBasis,
    setPresentationMode,
    setCurrency,
    syncTenantCurrency,
    syncScopeContext,
    filterEmployees,
    filterTransactions,
    filterAttendance,
    filterPayrolls,
    filterVersion,
    isFiltering,
    pendingFilter,
    applyPendingFilter,
  ]);

  return (
    <ExecutiveFilterContext.Provider value={contextValue}>
      {children}
    </ExecutiveFilterContext.Provider>
  );
};

export const useExecutiveFilters = () => {
  const ctx = useContext(ExecutiveFilterContext);
  if (!ctx) {
    throw new Error("useExecutiveFilters must be used within an ExecutiveFilterProvider");
  }
  return ctx;
};

export function useFilteredData<T>(
  rawData: T[],
  filterFn: (data: T[]) => T[]
): { data: T[]; isStale: boolean; version: number } {
  const { filterVersion, isFiltering } = useExecutiveFilters();
  const [filtered, setFiltered] = useState<T[]>([]);
  const [lastVersion, setLastVersion] = useState(0);

  React.useEffect(() => {
    if (!isFiltering) {
      setFiltered(filterFn(rawData));
      setLastVersion(filterVersion);
    }
  }, [rawData, filterVersion, isFiltering, filterFn]);

  return {
    data: filtered,
    isStale: isFiltering || lastVersion !== filterVersion,
    version: lastVersion,
  };
}

