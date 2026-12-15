import { useMemo } from 'react';
import { LedgerTransaction } from '../types';
import { useRealtimeSubscription } from './useRealtimeSubscription';
import { useFilters } from './useFilters';
import {
  LedgerQueryOptions,
  LedgerReadError,
  classifyLedgerReadError
} from '../repositories/LedgerRepository';
import { LedgerFilterParams } from '../components/ledger/types';
import { filterLedgerTransactions, extractTxDateString } from '../services/cfo/LedgerFilterEngine';

export interface UseLedgerTransactionsOptions extends LedgerQueryOptions {
  useStoreFilters?: boolean;
  namespace?: string;
}

export interface UseLedgerTransactionsStateResult {
  data: LedgerTransaction[];
  loading: boolean;
  error: LedgerReadError | null;
  isEmpty: boolean;
  retry: () => void;
}

/**
 * Structured hook returning General Ledger transactions alongside explicit loading,
 * error, empty, and retry states so authorization/network errors are never mistaken for empty data.
 */
export function useLedgerTransactionsState(
  business_id: string | undefined,
  options?: UseLedgerTransactionsOptions
): UseLedgerTransactionsStateResult {
  const namespace = options?.namespace || 'gl';
  const { filters: storeFilters } = useFilters<LedgerFilterParams>(namespace);

  const { data, loading, error: rawError, refresh } = useRealtimeSubscription<LedgerTransaction>(
    'ledger_transactions',
    business_id ? [{ field: 'business_id', operator: '==', value: business_id }] : [],
    {
      enabled: Boolean(business_id),
      businessId: business_id,
      orderByField: 'date',
      orderDirection: 'desc',
      limitCount: options?.limitTo || 500
    }
  );

  const classifiedError = useMemo<LedgerReadError | null>(() => {
    if (!rawError) return null;
    return classifyLedgerReadError(rawError);
  }, [rawError]);

  const filteredData = useMemo(() => {
    if (classifiedError) return [];
    if (!data || data.length === 0) return [];

    const sortedData = [...data].sort((a, b) => {
      const dateA = extractTxDateString(a.date || (a as any).transaction_date || (a as any).transactionDate || (a as any).createdAt || (a as any).created_at);
      const dateB = extractTxDateString(b.date || (b as any).transaction_date || (b as any).transactionDate || (b as any).createdAt || (b as any).created_at);
      return dateB.localeCompare(dateA);
    });

    const effectiveFilters = options?.useStoreFilters ? storeFilters : options;

    if (!effectiveFilters) {
      return sortedData;
    }

    return filterLedgerTransactions(sortedData, effectiveFilters as LedgerFilterParams, {
      businessId: business_id
    });
  }, [data, classifiedError, options, storeFilters, business_id]);

  const effectiveLoading = Boolean(business_id) && loading && !classifiedError;
  const isEmpty = Boolean(business_id) && !effectiveLoading && !classifiedError && filteredData.length === 0;

  return {
    data: filteredData,
    loading: effectiveLoading,
    error: classifiedError,
    isEmpty,
    retry: refresh
  };
}

/**
 * Backward-compatible hook returning General Ledger transactions array.
 * Consumers needing explicit error/loading/retry states should use `useLedgerTransactionsState`.
 */
export function useLedgerTransactions(
  business_id: string | undefined,
  options?: UseLedgerTransactionsOptions
) {
  return useLedgerTransactionsState(business_id, options).data;
}

export default useLedgerTransactions;
