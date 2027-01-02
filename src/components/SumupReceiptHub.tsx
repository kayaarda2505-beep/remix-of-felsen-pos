import { useEffect } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { isAutoPrintEnabled, isDesktopApp, pingPrintAgent } from "@/lib/printer-bridge";
import { printBill, printCardReceipt, TAKEAWAY_VAT_RATE } from "@/lib/receipt";
import { sumupPaymentReceipt, sumupRecentPayments } from "@/lib/sumup.functions";
import { SUMUP_PRINT_WINDOW_MS } from "@/lib/sumup-payments";

async function activePrinters() {
  const { data, error } = await supabase
    .from("printers")
    .select("id, name, type, ip_address, port")
    .eq("active", true);
  if (error) throw error;
  return data ?? [];
}

/**
 * Läuft auf dem Drucker-PC: holt neue SumUp-Zahlungen (Tap to Pay auf dem iPhone,
 * Kartenleser) und Online-Zahlungen (Stripe) ab und druckt je Zahlung genau einen
 * Beleg – auch nachträglich, wenn Cloud oder Drucker zwischendurch weg waren. Der Eintrag
 * in sumup_printed_transactions verhindert Doppeldrucke über mehrere Geräte hinweg.
 */
export function SumupReceiptHub() {
  const listPayments = useServerFn(sumupRecentPayments);
  const getReceipt = useServerFn(sumupPaymentReceipt);

  useEffect(() => {
    const done = new Set<string>();
    const warned = new Set<string>();
    let busy = false;
    let lastListWarning = 0;

    const printOnce = async (
      payment: { id: string; amount: number; timestamp: string },
      label: string,
      print: () => Promise<string | null>,
    ) => {
      const { error: claimError } = await supabase.from("sumup_printed_transactions").insert({
        transaction_id: payment.id,
        amount: payment.amount,
        paid_at: payment.timestamp,
      });
      if (claimError) {
        // 23505 = bereits von einem Gerät gedruckt/übernommen
        if (claimError.code === "23505") done.add(payment.id);
        else console.warn("Zahlungsbeleg konnte nicht übernommen werden", claimError.message);
        return;
      }
      let failure: string | null;
      try {
        failure = await print();
      } catch (e: unknown) {
        failure = e instanceof Error ? e.message : "Unbekannter Druckfehler";
      }
      if (!failure) {
        done.add(payment.id);
        return;
      }
      // Freigeben, damit der nächste Lauf es erneut versucht.
      await supabase.from("sumup_printed_transactions").delete().eq("transaction_id", payment.id);
      if (!warned.has(payment.id)) {
        warned.add(payment.id);
        toast.error(`${label} nicht gedruckt`, { description: failure, duration: 12000 });
      }
    };

    const printSumup = async () => {
      const { payments } = await listPayments();
      const open = payments.filter((p) => !done.has(p.id));
      if (!open.length || !(await pingPrintAgent())) return;
      for (const payment of open) {
        await printOnce(payment, "SumUp-Zahlungsbeleg", async () => {
          const info = await getReceipt({ data: payment });
          return printCardReceipt({
            printers: await activePrinters(),
            info: { ...info, title: "Zahlungsbeleg" },
          });
        });
      }
    };

    const printOnline = async () => {
      const { data, error } = await supabase
        .from("payment_requests")
        .select("id, order_id, table_name, amount, created_at")
        .eq("method", "stripe")
        .eq("status", "paid")
        .gte("created_at", new Date(Date.now() - SUMUP_PRINT_WINDOW_MS).toISOString())
        .order("created_at", { ascending: true });
      if (error) throw error;
      const open = (data ?? []).filter((p) => !done.has(`stripe-${p.id}`));
      if (!open.length || !(await pingPrintAgent())) return;
      for (const p of open) {
        const payment = { id: `stripe-${p.id}`, amount: Number(p.amount), timestamp: p.created_at };
        await printOnce(payment, "Beleg der Online-Zahlung", async () => {
          const { data: items, error: itemsError } = p.order_id
            ? await supabase
                .from("order_items")
                .select("product_name, qty, unit_price, modifiers")
                .eq("order_id", p.order_id)
            : { data: [], error: null };
          if (itemsError) throw itemsError;
          // Abholung wird mit dem reduzierten Satz gedruckt.
          let orderType: string | null = null;
          if (p.order_id) {
            const { data: ord } = await supabase
              .from("orders")
              .select("order_type")
              .eq("id", p.order_id);
            orderType = ord?.[0]?.order_type ?? null;
          }
          return printBill({
            printers: await activePrinters(),
            tableName: p.table_name ?? "?",
            items: (items ?? []).map((it) => ({
              product_name: it.product_name,
              qty: Number(it.qty),
              unit_price: Number(it.unit_price),
              modifiers: Array.isArray(it.modifiers)
                ? it.modifiers.filter((m): m is string => typeof m === "string")
                : [],
            })),
            total: Number(p.amount),
            paymentMethod: "Online (Stripe)",
            vatRate: orderType === "takeaway" ? TAKEAWAY_VAT_RATE : undefined,
          });
        });
      }
    };

    const tick = async () => {
      if (busy || !isDesktopApp() || !isAutoPrintEnabled()) return;
      busy = true;
      try {
        const { data: session } = await supabase.auth.getSession();
        if (!session.session) return;
        // Unabhängig voneinander: fällt SumUp aus, drucken Online-Zahlungen trotzdem.
        const results = await Promise.allSettled([printSumup(), printOnline()]);
        const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failed && Date.now() - lastListWarning > 10 * 60_000) {
          lastListWarning = Date.now();
          toast.error("Zahlungen konnten nicht abgerufen werden", {
            description: failed.reason instanceof Error ? failed.reason.message : undefined,
          });
        }
      } finally {
        busy = false;
      }
    };

    void tick();
    const interval = window.setInterval(() => void tick(), 8000);
    return () => window.clearInterval(interval);
  }, [listPayments, getReceipt]);

  return null;
}
