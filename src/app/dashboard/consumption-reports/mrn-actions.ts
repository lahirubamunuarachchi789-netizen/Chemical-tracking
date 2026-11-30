'use server';

import { createServerSupabaseClient } from '@/lib/supabase/server';
import { toFiniteNumber } from '@/lib/consumption-reports';
import { NO_CHEMICAL } from '@/lib/chemical-usage';

/** A row from MRNRecords, as far as the MRN report needs it. */
interface MrnRow {
  Chemical: string | null;
  // PostgREST may serialise numeric columns as strings, so accept both.
  Poly: number | string | null;
  ISO: number | string | null;
  week: number | null;
}

/** Sri Lanka calendar date for a given UTC date, as YYYY-MM-DD. */
function slIsoDate(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Calendar dates covered by an ISO week.
 *
 * Jan 4 is always in week 1, so the Monday on or before it is week 1's start.
 * Adding (week - 1) weeks lands on the requested week's Monday.
 */
function isoWeekRange(year: number, week: number): { start: Date; end: Date } {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const offsetToMonday = (jan4.getUTCDay() + 6) % 7;
  const week1Monday = new Date(
    Date.UTC(year, 0, 4 - offsetToMonday + (week - 1) * 7)
  );
  const end = new Date(week1Monday.getTime() + 6 * 86400000);
  return { start: week1Monday, end };
}

function add(map: Map<string, number>, key: string, value: number): void {
  map.set(key, (map.get(key) ?? 0) + value);
}

/** Round to 2 decimals for display; keeps sums stable at the edge. */
function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * MRN Report: for every ISO week of one year, show each chemical's recorded
 * Poly and ISO MRN quantities side by side.
 *
 * MRN values come from MRNRecords.Poly / MRNRecords.ISO, grouped by week and
 * chemical. As in the Weekly and Saving Reports, the MRN week column is not
 * year-scoped (it is only 1-53), so the selected year controls the week labels
 * shown, not which MRN rows are read.
 *
 * A week appears when it has MRN records; a chemical appears when it has a
 * Poly or ISO MRN value in any week.
 */
export interface MrnReportResult {
  year: number;
  weeks: number[]; // ISO week numbers (1-53) that have data, ascending
  chemicals: string[]; // chemical names, ascending
  polyMrn: Record<number, Record<string, number>>; // week -> chemical -> Poly MRN (kg)
  isoMrn: Record<number, Record<string, number>>; // week -> chemical -> ISO MRN (kg)
  weekTotals: Record<number, number>; // week -> sum of chemical MRN (kg)
  chemicalTotals: Record<string, number>; // chemical -> sum across weeks (kg)
  polyChemicalTotals: Record<string, number>; // chemical -> sum of Poly MRN (kg)
  isoChemicalTotals: Record<string, number>; // chemical -> sum of ISO MRN (kg)
  grandTotal: number; // sum of all MRN (kg)
  polyGrandTotal: number; // sum of all Poly MRN (kg)
  isoGrandTotal: number; // sum of all ISO MRN (kg)
  weekRange: Record<number, { start: string; end: string }>; // SL dates, YYYY-MM-DD
}

export interface MrnReportResponse {
  success: boolean;
  data?: MrnReportResult;
  error?: string;
}

export async function fetchMrnReport(year: number): Promise<MrnReportResponse> {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    return { success: false, error: 'Select a valid year.' };
  }

  const supabase = createServerSupabaseClient();

  // ---- MRNRecords: per-material MRN per chemical per week ---------------
  // Poly MRN and ISO MRN are tracked separately, keyed by (week, chemical).
  // The MRN week column is not year-scoped.
  const polyMrnByWeek = new Map<number, Map<string, number>>();
  const isoMrnByWeek = new Map<number, Map<string, number>>();

  const { data: mrnData, error: mrnError } = await supabase
    .from('MRNRecords')
    .select('Chemical, Poly, ISO, week');

  if (mrnError) {
    return { success: false, error: `MRN records: ${mrnError.message}` };
  }

  for (const row of (mrnData ?? []) as MrnRow[]) {
    const week = Number(row.week);
    if (!Number.isInteger(week) || week < 1 || week > 53) continue;

    const chemical = row.Chemical?.trim();
    if (!chemical || chemical === NO_CHEMICAL) continue;

    // A set may record only one of the two materials; skip empty sides so
    // they do not count as a zero MRN entry.
    if (row.Poly !== null && row.Poly !== undefined) {
      let byChemical = polyMrnByWeek.get(week);
      if (!byChemical) {
        byChemical = new Map();
        polyMrnByWeek.set(week, byChemical);
      }
      add(byChemical, chemical, toFiniteNumber(row.Poly));
    }

    if (row.ISO !== null && row.ISO !== undefined) {
      let byChemical = isoMrnByWeek.get(week);
      if (!byChemical) {
        byChemical = new Map();
        isoMrnByWeek.set(week, byChemical);
      }
      add(byChemical, chemical, toFiniteNumber(row.ISO));
    }
  }

  // ---- Combine: weeks and chemicals -------------------------------------
  const weeksSet = new Set<number>([
    ...polyMrnByWeek.keys(),
    ...isoMrnByWeek.keys(),
  ]);
  const weeks = [...weeksSet].sort((a, b) => a - b);

  const chemicalsSet = new Set<string>();
  for (const byChemical of [
    ...polyMrnByWeek.values(),
    ...isoMrnByWeek.values(),
  ]) {
    for (const chemical of byChemical.keys()) chemicalsSet.add(chemical);
  }
  const chemicals = [...chemicalsSet].sort((a, b) => a.localeCompare(b));

  // ---- MRN per week and chemical ----------------------------------------
  const polyValues: Record<number, Record<string, number>> = {};
  const isoValues: Record<number, Record<string, number>> = {};
  const weekTotals: Record<number, number> = {};
  const chemicalTotals: Record<string, number> = {};
  let grandTotal = 0;

  for (const week of weeks) {
    const polyByChemical: Record<string, number> = {};
    const isoByChemical: Record<string, number> = {};
    let weekTotal = 0;

    for (const chemical of chemicals) {
      const polyMrn = round2(polyMrnByWeek.get(week)?.get(chemical) ?? 0);
      const isoMrn = round2(isoMrnByWeek.get(week)?.get(chemical) ?? 0);
      const total = round2(polyMrn + isoMrn);

      polyByChemical[chemical] = polyMrn;
      isoByChemical[chemical] = isoMrn;
      weekTotal += total;
      chemicalTotals[chemical] = round2(
        (chemicalTotals[chemical] ?? 0) + total
      );
    }

    weekTotal = round2(weekTotal);
    polyValues[week] = polyByChemical;
    isoValues[week] = isoByChemical;
    weekTotals[week] = weekTotal;
    grandTotal += weekTotal;
  }

  // ---- Per-material totals -----------------------------------------------
  // Derived from the same per-week values the table renders, so the Total row
  // is always the exact sum of the visible Poly and ISO columns.
  const polyChemicalTotals: Record<string, number> = {};
  const isoChemicalTotals: Record<string, number> = {};
  let polyGrandTotal = 0;
  let isoGrandTotal = 0;

  for (const chemical of chemicals) {
    let polyTotal = 0;
    let isoTotal = 0;

    for (const week of weeks) {
      polyTotal += polyValues[week][chemical] ?? 0;
      isoTotal += isoValues[week][chemical] ?? 0;
    }

    polyChemicalTotals[chemical] = round2(polyTotal);
    isoChemicalTotals[chemical] = round2(isoTotal);
    polyGrandTotal += polyTotal;
    isoGrandTotal += isoTotal;
  }

  // ---- Week date ranges (Sri Lanka time) --------------------------------
  const weekRange: Record<number, { start: string; end: string }> = {};
  for (const week of weeks) {
    const range = isoWeekRange(year, week);
    weekRange[week] = {
      start: slIsoDate(range.start),
      end: slIsoDate(range.end),
    };
  }

  return {
    success: true,
    data: {
      year,
      weeks,
      chemicals,
      polyMrn: polyValues,
      isoMrn: isoValues,
      weekTotals,
      chemicalTotals,
      polyChemicalTotals,
      isoChemicalTotals,
      grandTotal: round2(grandTotal),
      polyGrandTotal: round2(polyGrandTotal),
      isoGrandTotal: round2(isoGrandTotal),
      weekRange,
    },
  };
}
