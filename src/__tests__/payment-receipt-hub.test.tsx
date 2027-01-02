// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  claims: new Set<string>(),
  tables: {} as Record<string, unknown[]>,
  payments: [] as { id: string; amount: number; currency: string; timestamp: string }[],
  sumupDown: false,
  printCard: vi.fn(),
  printBill: vi.fn(),
  printRaw: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: vi.fn() } }));
vi.mock("@/lib/sumup.functions", () => ({
  sumupRecentPayments: async () => {
    if (h.sumupDown) throw new Error("SumUp-Fehler (500)");
    return { payments: h.payments };
  },
  sumupPaymentReceipt: async ({ data }: { data: object }) => data,
}));
vi.mock("@/lib/printer-bridge", () => ({
  isAutoPrintEnabled: () => true,
  isDesktopApp: () => true,
  pingPrintAgent: async () => true,
  getAgentPrinters: async () => ({ printers: [] }),
  printReceipt: h.printRaw,
}));
vi.mock("@/lib/receipt", () => ({
  printBill: h.printBill,
  printCardReceipt: h.printCard,
  hasPrinterType: () => true,
  TAKEAWAY_VAT_RATE: 2.6,
}));
vi.mock("@/assets/piratino-bestell-alarm.wav.asset.json", () => ({ default: { url: "" } }));
vi.mock("@/integrations/supabase/client", () => {
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "gte", "order", "update"]) q[m] = () => q;
    q["then"] = (ok: (v: unknown) => unknown) =>
      Promise.resolve({ data: h.tables[table] ?? [], error: null }).then(ok);
    q["insert"] = async (row: { transaction_id: string }) => {
      if (h.claims.has(row.transaction_id)) return { error: { code: "23505", message: "dup" } };
      h.claims.add(row.transaction_id);
      return { error: null };
    };
    q["delete"] = () => ({ eq: async (_: string, id: string) => h.claims.delete(id) });
    return q;
  };
  const channel = { on: () => channel, subscribe: () => channel };
  return {
    supabase: {
      auth: { getSession: async () => ({ data: { session: {} } }) },
      from: query,
      channel: () => channel,
      removeChannel: () => undefined,
    },
  };
});

import { SumupReceiptHub } from "@/components/SumupReceiptHub";
import { ReservationAlert } from "@/components/ReservationAlert";

const run = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const missed = { id: "tx-77", amount: 77, currency: "CHF", timestamp: "2027-01-01T17:35:46Z" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.claims.clear();
  h.tables = { printers: [{ id: "p", name: "P", type: "rechnung" }] };
  h.payments = [];
  h.sumupDown = false;
  h.printCard.mockResolvedValue(null);
  h.printBill.mockResolvedValue(null);
  h.printRaw.mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("prints a missed SumUp payment once and leaves already printed ones alone", async () => {
  h.claims.add("tx-41");
  h.payments = [missed, { ...missed, id: "tx-41", amount: 41 }];
  render(<SumupReceiptHub />);
  await run(30_000);
  expect(h.printCard).toHaveBeenCalledTimes(1);
  expect(h.printCard.mock.calls[0]?.[0].info.amount).toBe(77);
});

it("tries again when the printer failed", async () => {
  h.payments = [missed];
  h.printCard.mockResolvedValueOnce("Drucker offline");
  render(<SumupReceiptHub />);
  await run(30_000);
  expect(h.printCard).toHaveBeenCalledTimes(2);
});

it("prints a missed online payment once, even while SumUp is down", async () => {
  h.sumupDown = true;
  h.tables["payment_requests"] = [
    { id: "s1", order_id: "o1", table_name: "12", amount: 30, created_at: "2027-01-01T17:00:00Z" },
  ];
  render(<SumupReceiptHub />);
  await run(30_000);
  expect(h.printBill).toHaveBeenCalledTimes(1);
  expect(h.printBill.mock.calls[0]?.[0].total).toBe(30);
});

it("prints an online takeaway payment with the reduced VAT rate", async () => {
  h.sumupDown = true;
  h.tables["payment_requests"] = [
    { id: "s2", order_id: "o2", table_name: "Takeaway", amount: 25, created_at: "2027-01-01T17:00:00Z" },
  ];
  h.tables["orders"] = [{ id: "o2", order_type: "takeaway" }];
  render(<SumupReceiptHub />);
  await run(30_000);
  expect(h.printBill.mock.calls[0]?.[0].vatRate).toBe(2.6);
});

it("offers to print an accepted reservation again when the print failed", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
  h.tables["reservation_requests"] = [
    { id: "r1", kind: "reservation", name: "Peter", created_at: "2027-01-01T17:00:00Z" },
  ];
  h.printRaw.mockResolvedValueOnce({ ok: false, error: "Drucker offline" });
  render(<ReservationAlert />);
  await run(100);
  fireEvent.click(screen.getByRole("button", { name: /Annehmen/ }));
  await run(100);
  const options = h.toastError.mock.calls[0]?.[1];
  expect(options.action.label).toBe("Nochmal drucken");
  options.action.onClick();
  await run(100);
  expect(h.printRaw).toHaveBeenCalledTimes(2);
});
