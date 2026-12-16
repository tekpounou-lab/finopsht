/**
 * FINOPS ERP — Canonical useCashBasisBI Re-export
 * Unified with src/hooks/useCashBasisBI.ts (Gate 17B G17A2-P0-02 & G17A2-P1-09).
 * Eliminates hardcoded dates, fallback business IDs, and duplicate hook divergence.
 */

export {
  useCashBasisBI,
  filterCashBasisRecordsByScope,
  type UseCashBasisBIFilters,
  type UseCashBasisBIResult,
} from '../../../hooks/useCashBasisBI';
