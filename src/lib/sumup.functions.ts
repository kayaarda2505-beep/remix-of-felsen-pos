import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  SUMUP_PRINT_WINDOW_MS,
  cardReceiptFromSumup,
  freshSumupPayments,
  type SumupPayment,
} from "@/lib/sumup-payments";

const SUMUP_BASE = "https://api.sumup.com";

function getConfig() {
  const apiKey = process.env.SUMUP_API_KEY;
  const merchantCode = process.env.SUMUP_MERCHANT_CODE;
  const readerId = process.env.SUMUP_READER_ID;
  if (!apiKey) throw new Error("SUMUP_API_KEY ist nicht konfiguriert");
  if (!merchantCode) throw new Error("SUMUP_MERCHANT_CODE ist nicht konfiguriert");
  if (!readerId) throw new Error("SUMUP_READER_ID ist nicht konfiguriert");
  return { apiKey, merchantCode, readerId };
}

export const sumupListReaders = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async () => {
    const apiKey = process.env.SUMUP_API_KEY;
    const merchantCode = process.env.SUMUP_MERCHANT_CODE;
    if (!apiKey) throw new Error("SUMUP_API_KEY fehlt");
    if (!merchantCode) throw new Error("SUMUP_MERCHANT_CODE fehlt");
    const res = await fetch(
      `${SUMUP_BASE}/v0.1/merchants/${merchantCode}/readers`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    );
    const text = await res.text();
    if (!res.ok) throw new Error(`SumUp ${res.status}: ${text.slice(0, 400)}`);
    let json: any = {};
    try { json = JSON.parse(text); } catch {}
    const items = json?.items ?? json ?? [];
    return {
      merchantCode,
      readers: (Array.isArray(items) ? items : []).map((r: any) => ({
        id: r.id,
        name: r.name,
        status: r.status,
        device: r.device?.model ?? r.device?.identifier,
      })),
    };
  });

export const sumupSendToReader = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { amount: number; description?: string; currency?: string; tipping?: boolean; tipRates?: number[] }) =>
    z
      .object({
        amount: z.number().positive().max(100000),
        description: z.string().max(120).optional(),
        currency: z.string().length(3).optional(),
        tipping: z.boolean().optional(),
        tipRates: z.array(z.number().min(0).max(1)).max(6).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { apiKey, merchantCode, readerId } = getConfig();
    const currency = data.currency ?? "CHF";
    const minorUnit = 2;
    const value = Math.round(data.amount * 100);
    const tippingEnabled = data.tipping !== false;
    const tipRates = data.tipRates ?? [0.05, 0.1, 0.15];

    const body: Record<string, unknown> = {
      total_amount: { value, currency, minor_unit: minorUnit },
      description: data.description ?? "Kasse",
    };
    if (tippingEnabled) {
      body.tip_rates = tipRates;
    }

    const res = await fetch(
      `${SUMUP_BASE}/v0.1/merchants/${merchantCode}/readers/${readerId}/checkout`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );


    const text = await res.text();
    if (!res.ok) {
      if (res.status === 404) {
        throw new Error(
          `Reader nicht gefunden (SUMUP_READER_ID=${readerId}). ` +
            `Die Seriennummer ist nicht die Reader-ID; SumUp erwartet eine interne rdr_… ID. ` +
            `Bitte in der Kasse „Reader-ID suchen" öffnen. Wenn dort 0 Reader erscheinen, sieht dieser API-Key den Reader nicht.`,
        );
      }
      throw new Error(`SumUp-Fehler (${res.status}): ${text.slice(0, 300)}`);
    }
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {}
    const clientTxId: string | undefined = json?.data?.client_transaction_id ?? json?.client_transaction_id;
    return { clientTransactionId: clientTxId ?? null };
  });

export const sumupGetTransactionStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { clientTransactionId: string }) =>
    z.object({ clientTransactionId: z.string().min(4).max(128) }).parse(input),
  )
  .handler(async ({ data }) => {
    const { apiKey, merchantCode } = getConfig();
    const url = `${SUMUP_BASE}/v2.1/merchants/${merchantCode}/transactions?client_transaction_id=${encodeURIComponent(
      data.clientTransactionId,
    )}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const text = await res.text();
    if (!res.ok) {
      // 404 = noch keine Transaktion = pending
      if (res.status === 404) return { status: "PENDING" as const };
      throw new Error(`SumUp-Fehler (${res.status}): ${text.slice(0, 300)}`);
    }
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {}
    const items = Array.isArray(json) ? json : json?.items ?? [json];
    const tx = items?.[0];
    const status: string = tx?.status ?? "PENDING";
    const normalizeMoney = (value: any): number | undefined => {
      if (typeof value === "number") return value;
      if (typeof value === "string") return Number(value);
      if (value && typeof value.value === "number") {
        const minorUnit = Number(value.minor_unit ?? 2);
        return value.value / Math.pow(10, minorUnit);
      }
      return undefined;
    };
    const transactionAmount = normalizeMoney(tx?.amount);
    const tipAmount = normalizeMoney(tx?.tip_amount ?? tx?.tip);
    const explicitTotal = normalizeMoney(tx?.total_amount ?? tx?.amount_total);
    const normalizedTip = Number.isFinite(tipAmount) ? tipAmount : undefined;
    // SumUp's transaction `amount` is the captured total on the reader.
    // Do not add `tip` again here, otherwise CHF 15 + CHF 5 tip becomes CHF 25.
    const normalizedAmount = explicitTotal ?? transactionAmount;
    return {
      status: status.toUpperCase() as "SUCCESSFUL" | "FAILED" | "CANCELLED" | "PENDING",
      transactionId: tx?.id as string | undefined,
      transactionCode: (tx?.transaction_code ?? tx?.code) as string | undefined,
      cardType: (tx?.card?.type ?? tx?.payment_type) as string | undefined,
      cardLast4: (tx?.card?.last_4_digits ?? tx?.card?.last4) as string | undefined,
      authCode: tx?.auth_code as string | undefined,
      entryMode: tx?.entry_mode as string | undefined,
      amount: Number.isFinite(normalizedAmount) ? normalizedAmount : undefined,
      baseAmount: typeof transactionAmount === "number" && Number.isFinite(transactionAmount) && normalizedTip != null
        ? +(transactionAmount - normalizedTip).toFixed(2)
        : transactionAmount,
      tip: normalizedTip,
      currency: (tx?.currency ?? tx?.total_amount?.currency) as string | undefined,
      timestamp: (tx?.timestamp ?? tx?.transaction_timestamp) as string | undefined,
      merchantCode: (tx?.merchant_code ?? undefined) as string | undefined,
    };
  });

async function assertStaff(context: { supabase: any; userId: string }) {
  const { data, error } = await context.supabase.rpc("is_staff", { _user_id: context.userId });
  if (error || data !== true) throw new Error("Kein Zugriff");
}

function getReadConfig() {
  const apiKey = process.env.SUMUP_API_KEY;
  const merchantCode = process.env.SUMUP_MERCHANT_CODE;
  if (!apiKey) throw new Error("SUMUP_API_KEY ist nicht konfiguriert");
  if (!merchantCode) throw new Error("SUMUP_MERCHANT_CODE ist nicht konfiguriert");
  return { apiKey, merchantCode };
}

/** Frische, erfolgreiche SumUp-Zahlungen (Tap to Pay, Kartenleser) für den automatischen Belegdruck. */
export const sumupRecentPayments = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertStaff(context);
    const { apiKey, merchantCode } = getReadConfig();
    const now = new Date();
    const oldest = new Date(now.getTime() - SUMUP_PRINT_WINDOW_MS).toISOString();
    const url =
      `${SUMUP_BASE}/v2.1/merchants/${merchantCode}/transactions/history` +
      `?limit=100&order=descending&statuses[]=SUCCESSFUL&oldest_time=${encodeURIComponent(oldest)}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) {
      console.error("SumUp history failed", res.status, (await res.text()).slice(0, 300));
      throw new Error(`SumUp-Fehler (${res.status})`);
    }
    const json: any = await res.json().catch(() => ({}));
    return { payments: freshSumupPayments(json?.items, now) };
  });

export const sumupPaymentReceipt = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: SumupPayment) =>
    z
      .object({
        id: z.string().min(4).max(128).regex(/^[A-Za-z0-9-]+$/),
        amount: z.number().positive(),
        currency: z.string().min(3).max(3),
        timestamp: z.string().max(64),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await assertStaff(context);
    const { apiKey, merchantCode } = getReadConfig();
    const res = await fetch(
      `${SUMUP_BASE}/v2.1/merchants/${merchantCode}/transactions?id=${encodeURIComponent(data.id)}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    );
    // Ohne Details trotzdem drucken: Betrag und Zeit sind aus der Liste bekannt.
    const tx: any = res.ok ? await res.json().catch(() => ({})) : {};
    return cardReceiptFromSumup(tx ?? {}, data);
  });
