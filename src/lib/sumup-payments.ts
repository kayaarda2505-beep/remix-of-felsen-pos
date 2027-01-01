import type { CardReceiptInfo } from "@/lib/receipt";

/**
 * Zahlungen der letzten 12 Stunden werden automatisch gedruckt. So werden Belege nach einem
 * Ausfall (Cloud pausiert, Drucker-PC aus) nachgeholt, aber nie ein tagealter Rückstand.
 * Doppeldrucke verhindert sumup_printed_transactions.
 */
export const SUMUP_PRINT_WINDOW_MS = 12 * 60 * 60_000;

export type SumupPayment = {
  id: string;
  amount: number;
  currency: string;
  timestamp: string;
};

type Raw = Record<string, unknown>;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : undefined;
const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Erfolgreiche, frische Kartenzahlungen aus der SumUp-Transaktionsliste (keine Rückerstattungen). */
export function freshSumupPayments(items: unknown, now: Date): SumupPayment[] {
  if (!Array.isArray(items)) return [];
  const out: SumupPayment[] = [];
  for (const raw of items as Raw[]) {
    if (!raw || typeof raw !== "object") continue;
    const id = str(raw["id"]) ?? str(raw["transaction_id"]);
    const amount = num(raw["amount"]);
    const timestamp = str(raw["timestamp"]);
    if (!id || amount == null || amount <= 0 || !timestamp) continue;
    if (String(raw["status"] ?? "").toUpperCase() !== "SUCCESSFUL") continue;
    if (String(raw["type"] ?? "PAYMENT").toUpperCase() !== "PAYMENT") continue;
    const age = now.getTime() - new Date(timestamp).getTime();
    if (!Number.isFinite(age) || age > SUMUP_PRINT_WINDOW_MS) continue;
    out.push({ id, amount, currency: str(raw["currency"]) ?? "CHF", timestamp });
  }
  return out;
}

const ENTRY_MODES: Record<string, string> = {
  contactless: "Kontaktlos",
  chip: "Chip",
  "magnetic stripe": "Magnetstreifen",
};

/** SumUp-Einzeltransaktion → Angaben für den Kartenbeleg. `amount` ist das Total inkl. Trinkgeld. */
export function cardReceiptFromSumup(tx: Raw, fallback: SumupPayment): CardReceiptInfo {
  const amount = num(tx["amount"]) ?? fallback.amount;
  const tip = num(tx["tip_amount"]) ?? 0;
  const card = (tx["card"] && typeof tx["card"] === "object" ? tx["card"] : {}) as Raw;
  const entry = str(tx["entry_mode"]);
  const info: CardReceiptInfo = {
    transactionId: str(tx["id"]) ?? fallback.id,
    amount,
    currency: str(tx["currency"]) ?? fallback.currency,
    timestamp: str(tx["timestamp"]) ?? fallback.timestamp,
  };
  const code = str(tx["transaction_code"]);
  if (code) info.transactionCode = code;
  const cardType = str(card["type"]) ?? str(tx["card_type"]);
  if (cardType) info.cardType = cardType;
  const last4 = str(card["last_4_digits"]);
  if (last4) info.cardLast4 = last4;
  const auth = str(tx["auth_code"]);
  if (auth) info.authCode = auth;
  if (entry) info.entryMode = ENTRY_MODES[entry.toLowerCase()] ?? entry;
  if (tip > 0 && tip < amount) {
    info.tip = tip;
    info.baseAmount = +(amount - tip).toFixed(2);
  }
  return info;
}
