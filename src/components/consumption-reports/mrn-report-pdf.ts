import type { MrnReportResult } from '@/app/dashboard/consumption-reports/mrn-actions';

const MATERIALS = ['poly', 'iso'] as const;
type MrnMaterial = (typeof MATERIALS)[number];

const MATERIAL_LABELS: Record<MrnMaterial, string> = {
  poly: 'Poly',
  iso: 'ISO',
};

/** Material-group colours, matching the on-screen MRN Report table. */
const GROUP_FILLS: Record<MrnMaterial, readonly [number, number, number]> = {
  poly: [51, 86, 149], // sheet-600 #335695
  iso: [4, 120, 87], // emerald-700 #047857
};

/** Formats a weight with 2 decimals, matching the on-screen table. */
function kg(value: number): string {
  if (!Number.isFinite(value)) return '-';
  return value.toLocaleString('en-LK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Sum a chemical's per-week MRN values for the weeks in the report, so the
 * Total row matches the visible rows exactly.
 */
function sumWeeks(
  values: Record<number, Record<string, number>>,
  weeks: number[],
  chemical: string
): number {
  return weeks.reduce(
    (total, week) => total + (values[week]?.[chemical] ?? 0),
    0
  );
}

/**
 * Build and save the MRN report as a PDF.
 *
 * jsPDF and the autoTable plugin are imported dynamically so their weight is
 * only paid when the user actually downloads, never on first page load.
 *
 * Layout mirrors the on-screen table: one row per ISO week of the selected
 * year, with Poly and ISO MRN shown separately for each chemical, plus a final
 * totals row.
 */
export async function downloadMrnReportPdf(
  report: MrnReportResult
): Promise<void> {
  const [{ jsPDF }, autoTableModule] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  const autoTable = autoTableModule.default;

  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();

  // ------------------------------------------------------------ Header
  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  doc.text('MRN Report', 40, 44);

  doc.setFontSize(10);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `Year ${report.year}   |   Sri Lanka time (UTC+5:30)   |   ISO weeks`,
    40,
    62
  );

  // ------------------------------------------------------------ Table
  type Row = (string | number)[];

  const chemicalCount = report.chemicals.length;
  const mrnColumnCount = chemicalCount * 2;

  const head = [
    [
      { content: 'Week', rowSpan: 2, styles: { valign: 'middle' as const } },
      ...report.chemicals.map((chemical) => ({
        content: chemical,
        colSpan: 2,
        styles: { halign: 'center' as const },
      })),
    ],
    report.chemicals.flatMap(() =>
      MATERIALS.map((kind) => ({
        content: MATERIAL_LABELS[kind],
        styles: {
          halign: 'center' as const,
          fillColor: [...GROUP_FILLS[kind]] as [number, number, number],
        },
      }))
    ),
  ];

  const body: Row[] = report.weeks.map((week) => [
    `Week ${week}`,
    ...report.chemicals.flatMap((chemical) =>
      MATERIALS.map((kind) =>
        kg(
          (kind === 'poly'
            ? report.polyMrn
            : report.isoMrn)[week][chemical]
        )
      )
    ),
  ]);

  const totalRow: Row = [
    'Total',
    ...report.chemicals.flatMap((chemical) =>
      MATERIALS.map((kind) =>
        kg(
          sumWeeks(
            kind === 'poly' ? report.polyMrn : report.isoMrn,
            report.weeks,
            chemical
          )
        )
      )
    ),
  ];

  // All data cells, including the Total row, are center-aligned.
  type ColumnStyle = { halign: 'center'; fontStyle?: 'normal' | 'bold' };
  const columnStyles: Record<string, ColumnStyle> = { '0': { halign: 'center', fontStyle: 'bold' } };
  for (let i = 1; i <= mrnColumnCount; i += 1) {
    columnStyles[String(i)] = { halign: 'center' };
  }

  autoTable(doc, {
    startY: 80,
    head,
    body,
    foot: [totalRow],
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 4, halign: 'center', textColor: [30, 41, 59], lineColor: [0, 0, 0] },
    headStyles: {
      fillColor: [36, 66, 125],
      textColor: 255,
      fontStyle: 'bold',
      halign: 'center',
    },
    footStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: 'bold',
      halign: 'center',
    },
    columnStyles,
  });

  // ------------------------------------------------------------ Footer
  // Page numbers
  const pageCount = doc.getNumberOfPages();
  for (let i = 1; i <= pageCount; i += 1) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `Page ${i} of ${pageCount}`,
      pageWidth - 40,
      doc.internal.pageSize.getHeight() - 24,
      { align: 'right' }
    );
  }

  doc.save(`mrn-report-${report.year}.pdf`);
}
