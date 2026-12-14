import { useEffect } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { isAutoPrintEnabled, isDesktopApp, pingPrintAgent } from "@/lib/printer-bridge";
import { printCardReceipt } from "@/lib/receipt";
import { sumupPaymentReceipt, sumupRecentPayments } from "@/lib/sumup.functions";

/**
 * Läuft auf dem Drucker-PC: holt neue SumUp-Zahlungen (Tap to Pay auf dem iPhone,
 * Kartenleser) ab und druckt je Zahlung genau einen Zahlungsbeleg. Der Eintrag in
 * sumup_printed_transactions verhindert Doppeldrucke über mehrere Geräte hinweg.
 */
export function SumupReceiptHub() {
  const listPayments = useServerFn(sumupRecentPayments);
  const getReceipt = useServerFn(sumupPaymentReceipt);

  useEffect(() => {
    const done = new Set<string>();
    const warned = new Set<string>();
    let busy = false;
    let lastListWarning = 0;

    const tick = async () => {
      if (busy || !isDesktopApp() || !isAutoPrintEnabled()) return;
      busy = true;
      try {
        const { data: session } = await supabase.auth.getSession();
        if (!session.session) return;
        const { payments } = await listPayments();
        const open = payments.filter((p) => !done.has(p.id));
        if (!open.length || !(await pingPrintAgent())) return;
        for (const payment of open) {
          const { error: claimError } = await supabase.from("sumup_printed_transactions").insert({
            transaction_id: payment.id,
            amount: payment.amount,
            paid_at: payment.timestamp,
          });
          if (claimError) {
            // 23505 = bereits von einem Gerät gedruckt/übernommen
            if (claimError.code === "23505") done.add(payment.id);
            else console.warn("SumUp-Beleg konnte nicht übernommen werden", claimError.message);
            continue;
          }
          let failure: string | null;
          try {
            const info = await getReceipt({ data: payment });
            const { data: printers, error } = await supabase
              .from("printers")
              .select("id, name, type, ip_address, port")
              .eq("active", true);
            if (error) throw error;
            failure = await printCardReceipt({
              printers: printers ?? [],
              info: { ...info, title: "Zahlungsbeleg" },
            });
          } catch (e: unknown) {
            failure = e instanceof Error ? e.message : "Unbekannter Druckfehler";
          }
          if (!failure) {
            done.add(payment.id);
            continue;
          }
          // Freigeben, damit der nächste Lauf es erneut versucht.
          await supabase.from("sumup_printed_transactions").delete().eq("transaction_id", payment.id);
          if (!warned.has(payment.id)) {
            warned.add(payment.id);
            toast.error("SumUp-Zahlungsbeleg nicht gedruckt", { description: failure, duration: 12000 });
          }
        }
      } catch (e: unknown) {
        if (Date.now() - lastListWarning > 10 * 60_000) {
          lastListWarning = Date.now();
          toast.error("SumUp-Zahlungen konnten nicht abgerufen werden", {
            description: e instanceof Error ? e.message : undefined,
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
