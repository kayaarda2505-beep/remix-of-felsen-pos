import { describe, expect, it } from "vitest";
import { cardReceiptFromSumup, freshSumupPayments } from "./sumup-payments";

const now = new Date("2026-12-14T15:45:00Z");
const tx = (over: Record<string, unknown>) => ({
  id: "a", amount: 11, currency: "CHF", status: "SUCCESSFUL", type: "PAYMENT",
  timestamp: "2026-12-14T15:44:00Z", ...over,
});

describe("freshSumupPayments", () => {
  it("keeps a successful payment that just came in", () => {
    expect(freshSumupPayments([tx({})], now)).toEqual([
      { id: "a", amount: 11, currency: "CHF", timestamp: "2026-12-14T15:44:00Z" },
    ]);
  });
  it("catches up a payment missed during an outage on the same day", () => {
    expect(freshSumupPayments([tx({ timestamp: "2026-12-14T12:45:00Z" })], now)).toHaveLength(1);
  });
  it("never prints an old backlog", () => {
    expect(freshSumupPayments([tx({ timestamp: "2026-12-13T15:45:00Z" })], now)).toEqual([]);
    expect(freshSumupPayments([tx({ timestamp: "2026-07-26T00:05:03Z" })], now)).toEqual([]);
  });
  it("skips failed payments and refunds", () => {
    expect(freshSumupPayments([tx({ status: "FAILED" }), tx({ type: "REFUND" })], now)).toEqual([]);
  });
});

describe("cardReceiptFromSumup", () => {
  it("splits the tip out of the captured total", () => {
    const info = cardReceiptFromSumup(
      { id: "a", amount: 69.3, tip_amount: 6.3, currency: "CHF", entry_mode: "contactless", card: { type: "VISA", last_4_digits: "1234" }, auth_code: "114591" },
      { id: "a", amount: 69.3, currency: "CHF", timestamp: "2026-12-14T15:44:00Z" },
    );
    expect(info.amount).toBe(69.3);
    expect(info.tip).toBe(6.3);
    expect(info.baseAmount).toBe(63);
    expect(info.entryMode).toBe("Kontaktlos");
    expect(info.cardLast4).toBe("1234");
  });
});
