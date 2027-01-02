import { describe, expect, it, vi } from "vitest";
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
import { buildDailyReport, type DailyReportData } from "./receipt";

const settings = { businessName: "Piratino", currency: "CHF", vatRate: 8.1, vatIncluded: true };
const base: DailyReportData = {
  rangeLabel: "Heute",
  revenue: 100,
  expenseTotal: 0,
  feeTotal: 0,
  profit: 100,
  avgTicket: 100,
  closedOrdersCount: 1,
  byCategory: [],
};

const vatRows = (d: DailyReportData) =>
  buildDailyReport(d, settings).lines
    .filter((l) => "cols" in l && (l.cols?.[0] ?? "").startsWith("MWST"))
    .map((l) => (l as { cols: string[] }).cols);

describe("MwST im Tagesabschluss", () => {
  it("trennt Take Away mit 2.6 % vom Rest mit 8.1 %", () => {
    const rows = vatRows({ ...base, revenue: 200, takeawayRevenue: 100 });
    expect(rows.map((r) => r[0])).toEqual(["MWST inkl. 8.1%", "MWST inkl. 2.6% (Take Away)"]);
    expect(Number(rows[0][1].replace("CHF ", ""))).toBeCloseTo(7.49, 2);
    expect(Number(rows[1][1].replace("CHF ", ""))).toBeCloseTo(2.53, 2);
  });

  it("ohne Take Away bleibt es bei einem Satz", () => {
    expect(vatRows(base).map((r) => r[0])).toEqual(["MWST inkl. 8.1%"]);
  });

  it("Take-Away-Umsatz über dem Gesamtumsatz wird gekappt", () => {
    const rows = vatRows({ ...base, revenue: 100, takeawayRevenue: 500 });
    expect(rows.map((r) => r[0])).toEqual(["MWST inkl. 2.6% (Take Away)"]);
  });
});
