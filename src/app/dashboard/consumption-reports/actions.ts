'use server';

import { createServerSupabaseClient } from '@/lib/supabase/server';
import {
  getSLDateParts,
  calculateRecordUsage,
  materialFromTank,
  toFiniteNumber,
  type DailyUsage,
  type MaterialKind,
  type SLDateParts,
} from '@/lib/consumption-reports';

export interface ConsumptionRecord {
  RangeCode: string;
  LineCode: string;
  Chemical: string | null;
  StartWeight: number | null;
  BeforeWeight: number | null;
  AfterWeight: number | null;
  EndWeight: number | null;
  CreatedAt: string;
}

export interface ConsumptionReportResult {
  success: boolean;
  error?: string;
  data?: DailyUsage[];
}

export interface DailyRecord {
  RangeCode: string;
  LineCode: string;
  Chemical: string | null;
  StartWeight: number | null;
  BeforeWeight: number | null;
  AfterWeight: number | null;
  EndWeight: number | null;
  CreatedAt: string;
}

export interface DailyRecordsResult {
  success: boolean;
  error?: string;
  data?: DailyRecord[];
}

/**
 * Fetch individual ChemicalLoadingRecords for a specific Sri Lanka date.
 * Used to populate the day-detail view when a daily card is clicked.
 */
export async function fetchDailyRecords({
  date,
  material,
  chemical,
  week,
  year,
}: {
  date: string; // YYYY-MM-DD in Sri Lanka time
  material?: MaterialKind;
  chemical?: string;
  week?: number;
  year?: number;
}): Promise<DailyRecordsResult> {
  const supabase = createServerSupabaseClient();

  let query = supabase
    .from('ChemicalLoadingRecords')
    .select(
      'RangeCode, LineCode, Chemical, StartWeight, BeforeWeight, AfterWeight, EndWeight, CreatedAt'
    )
    .order('CreatedAt', { ascending: true });

  if (chemical) {
    query = query.eq('Chemical', chemical);
  }

  const { data, error } = await query;

  if (error) {
    return { success: false, error: error.message };
  }

  const records = (data ?? []) as DailyRecord[];

  // Match the report's scoping: same Sri Lanka date, the same year/week the
  // user searched with, and the same material, so the detail view never shows
  // records the report itself excluded.
  const filtered = records.filter((record) => {
    try {
      const parts = getSLDateParts(record.CreatedAt);
      if (parts.isoDate !== date) return false;
      if (year && parts.year !== year) return false;
      if (week && parts.week !== week) return false;
      if (material && materialFromTank(record.LineCode) !== material) return false;
      return true;
    } catch {
      return false;
    }
  });

  return { success: true, data: filtered };
}

/**
 * Fetch consumption report data from ChemicalLoadingRecords.
 *
 * Filters by Injector (RangeCode), Tank (LineCode) and Chemical (Chemical).
 * Converts each UTC CreatedAt to Sri Lanka time, then filters by year and
 * ISO week. Groups remaining records by SL date and sums the daily usage:
 *   [(AfterWeight - BeforeWeight) + StartWeight] - EndWeight
 */
export async function fetchConsumptionReport(filters: {
  material?: MaterialKind;
  chemical?: string;
  week?: number;
  year?: number;
}): Promise<ConsumptionReportResult> {
  const supabase = createServerSupabaseClient();

  let query = supabase
    .from('ChemicalLoadingRecords')
    .select(
      'RangeCode, LineCode, Chemical, StartWeight, BeforeWeight, AfterWeight, EndWeight, CreatedAt'
    )
    .order('CreatedAt', { ascending: true });

  if (filters.chemical) {
    query = query.eq('Chemical', filters.chemical);
  }

  const { data, error } = await query;

  if (error) {
    return { success: false, error: error.message };
  }

  const records = (data ?? []) as ConsumptionRecord[];

  // Filter by year and week using Sri Lanka timezone
  const filtered = records.filter((record) => {
    const parts = getSLDateParts(record.CreatedAt);
    if (filters.year && parts.year !== filters.year) return false;
    if (filters.week && parts.week !== filters.week) return false;
    if (filters.material && materialFromTank(record.LineCode) !== filters.material) return false;
    return true;
  });

  // Group by SL date and calculate total usage
  const byDate = new Map<
    string,
    {
      totalUsage: number;
      totalLoaded: number;
      count: number;
      parts: SLDateParts;
      chemical?: string;
      tank?: string;
    }
  >();

  for (const record of filtered) {
    const parts = getSLDateParts(record.CreatedAt);
    const usage = calculateRecordUsage(record);
    const loaded =
      toFiniteNumber(record.AfterWeight) -
      toFiniteNumber(record.BeforeWeight);
    const existing = byDate.get(parts.isoDate) ?? {
      totalUsage: 0,
      totalLoaded: 0,
      count: 0,
      parts,
    };
    existing.totalUsage += usage;
    existing.totalLoaded += loaded;
    existing.count += 1;
    // Capture chemical and tank from the first record that has them
    if (!existing.chemical && record.Chemical) {
      existing.chemical = record.Chemical;
    }
    if (!existing.tank && record.LineCode) {
      existing.tank = record.LineCode;
    }
    byDate.set(parts.isoDate, existing);
  }

  const result: DailyUsage[] = Array.from(byDate.entries())
    .map(([, data]) => ({
      date: data.parts.isoDate,
      formattedDate: data.parts.formattedDate,
      dayOfWeek: data.parts.dayOfWeek,
      totalUsage: Math.round(data.totalUsage * 100) / 100,
      totalLoaded: Math.round(data.totalLoaded * 100) / 100,
      recordCount: data.count,
      chemical: data.chemical,
      tank: data.tank,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { success: true, data: result };
}
