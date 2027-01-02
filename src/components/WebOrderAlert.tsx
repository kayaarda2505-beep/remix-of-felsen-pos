import { useCallback, useEffect, useRef, useState } from "react";
import { Globe, Check } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { printBill, TAKEAWAY_VAT_RATE } from "@/lib/receipt";
import alarmAsset from "@/assets/piratino-bestell-alarm.wav.asset.json";

type WebOrder = {
  id: string;
  order_type: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  delivery_address: string | null;
  delivery_note: string | null;
  payment_preference: string | null;
  scheduled_for?: string | null;
  total: number | null;
  opened_at?: string | null;
  order_number?: number | null;
};

const COLS =
  "id, order_type, contact_name, contact_phone, delivery_address, delivery_note, payment_preference, scheduled_for, total, opened_at, order_number";

const paymentLabels: Record<string, string> = { cash: "Bar", card: "Karte", twint: "TWINT" };

/** Website-Bestellungen: Alarmton + Popup auf jedem Bildschirm, bis jemand annimmt. */
export function WebOrderAlert() {
  const [queue, setQueue] = useState<WebOrder[]>([]);
  const [busy, setBusy] = useState(false);
  const [chosenPayment, setChosenPayment] = useState<Record<string, string>>({});
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const add = useCallback((o: WebOrder) => {
    setQueue((q) => (q.some((x) => x.id === o.id) ? q : [...q, o]));
  }, []);
  const remove = useCallback((id: string) => {
    setQueue((q) => q.filter((x) => x.id !== id));
  }, []);

  const loadPending = useCallback(async () => {
    const since = new Date(Date.now() - 6 * 3600_000).toISOString();
    const { data } = await (supabase as any)
      .from("orders")
      .select(COLS)
      .eq("opened_by_name", "Website")
      .is("web_accepted_at", null)
      .gte("opened_at", since)
      .order("opened_at", { ascending: true });
    const list = (data ?? []) as WebOrder[];
    setQueue((q) => {
      const ids = new Set(list.map((o) => o.id));
      // Von anderem Gerät angenommen → entfernen
      return list.concat(q.filter((x) => ids.has(x.id) && !list.some((l) => l.id === x.id)));
    });
  }, []);

  useEffect(() => {
    void loadPending();
    const ch = supabase
      .channel(`web_orders_${Math.random().toString(36).slice(2)}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "orders" }, (p: any) => {
        const r = p.new;
        if (r?.opened_by_name === "Website" && !r.web_accepted_at) add(r);
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "orders" }, (p: any) => {
        if (p.new?.web_accepted_at) remove(p.new.id);
      })
      .subscribe();
    const poll = window.setInterval(() => void loadPending(), 15000);
    return () => {
      supabase.removeChannel(ch);
      window.clearInterval(poll);
    };
  }, [add, remove, loadPending]);

  // Alarmton in Schleife, solange Bestellungen offen sind
  const active = queue.length > 0;
  useEffect(() => {
    if (!active) {
      audioRef.current?.pause();
      return;
    }
    if (!audioRef.current) {
      audioRef.current = new Audio(alarmAsset.url);
      audioRef.current.loop = true;
    }
    audioRef.current.currentTime = 0;
    void audioRef.current.play().catch(() => {});
    return () => audioRef.current?.pause();
  }, [active]);

  const accept = async (o: WebOrder) => {
    const payment = paymentLabels[o.payment_preference ?? ""] ? o.payment_preference : chosenPayment[o.id];
    if (!payment || !paymentLabels[payment]) {
      toast.error("Bitte Zahlungsart auswählen");
      return;
    }
    setBusy(true);
    try {
      const { error } = await (supabase as any)
        .from("orders")
        .update({ web_accepted_at: new Date().toISOString(), payment_preference: payment })
        .eq("id", o.id)
        .is("web_accepted_at", null);
      if (error) throw error;
      remove(o.id);

      const [{ data: items }, { data: printers }] = await Promise.all([
        (supabase as any)
          .from("order_items")
          .select("product_name, qty, unit_price, category, modifiers, note")
          .eq("order_id", o.id),
        (supabase as any).from("printers").select("*").eq("active", true),
      ]);
      const isDelivery = o.order_type === "delivery";
      const addressParts = (o.delivery_address ?? "").split(" · ");
      const addressText = addressParts[1] ?? "";
      const comma = addressText.lastIndexOf(", ");
      const deliveryRecipient = isDelivery ? {
        name: o.contact_name ?? addressParts[0] ?? "Gast",
        street: comma >= 0 ? addressText.slice(0, comma) : addressText,
        postal: comma >= 0 ? addressText.slice(comma + 2) : "",
        phone: o.contact_phone,
        note: o.delivery_note,
      } : undefined;
      const print = async () => {
      const billError = await printBill({
        printers: (printers ?? []) as any,
        tableName: isDelivery ? "Lieferung" : o.contact_name ?? "Website",
        deliveryRecipient,
        note: isDelivery ? null : o.delivery_note,
        items: ((items ?? []) as any[]).map((i) => ({
          product_name: i.product_name,
          qty: i.qty,
          unit_price: Number(i.unit_price),
          category: i.category,
          modifiers: ((i.modifiers ?? []) as unknown[]).filter((m): m is string => typeof m === "string"),
          note: i.note ? String(i.note) : null,
        })) as any,
        total: Number(o.total ?? 0),
        interim: true,
        title: "WEBSITE",
        vatRate: isDelivery ? undefined : TAKEAWAY_VAT_RATE,
        scheduledFor: o.scheduled_for ?? null,
        compact: true,
        copies: 2,
        paymentMethod: paymentLabels[payment],
        orderNo: o.order_number != null ? String(o.order_number) : undefined,
        footerNote: `Offen — ${paymentLabels[payment]} ${isDelivery ? "beim Kunden" : "bei Abholung"} kassieren`,
        ...(isDelivery
          ? {
              qrUrl: `${window.location.origin}/kurier/${o.id}`,
            }
          : {}),
      });
      if (billError) {
        toast.error(`Quittung ${o.contact_name ?? "Website"} nicht gedruckt`, {
          description: billError,
          duration: Infinity,
          action: { label: "Nochmal drucken", onClick: () => void print() },
        });
      } else toast.success("Bestellung angenommen — zwei Quittungen werden gedruckt");
      };
      await print();
    } catch (e: any) {
      toast.error(e?.message ?? "Annehmen fehlgeschlagen");
    } finally {
      setBusy(false);
    }
  };

  if (!active) return null;
  const o = queue[0];
  const isDelivery = o.order_type === "delivery";
  return (
    <div className="fixed inset-0 z-[210] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-md rounded-3xl bg-card border border-border shadow-2xl overflow-hidden">
        <div className="bg-primary text-primary-foreground p-7 flex flex-col items-center text-center gap-2">
          <Globe className="w-14 h-14 animate-pulse" strokeWidth={1.5} />
          <div className="text-2xl font-bold">Neue Website-Bestellung</div>
          <div className="text-sm font-semibold uppercase tracking-wider opacity-90">
            {isDelivery ? "Lieferung" : "Takeaway"}
          </div>
          {queue.length > 1 && (
            <div className="text-xs opacity-90">+{queue.length - 1} weitere</div>
          )}
        </div>
        <div className="p-5 space-y-1 text-sm">
          <div className="font-semibold text-base">{o.contact_name ?? "Gast"}</div>
          {o.contact_phone && <div className="text-muted-foreground">{o.contact_phone}</div>}
          {isDelivery && o.delivery_address && (
            <div className="text-muted-foreground">{o.delivery_address}</div>
          )}
          {o.scheduled_for && <div className="font-bold text-base text-primary">Geplant: {o.scheduled_for}</div>}
          {o.delivery_note && <div className="italic">„{o.delivery_note}"</div>}
          {paymentLabels[o.payment_preference ?? ""] ? (
            <div>Zahlung: {paymentLabels[o.payment_preference ?? ""]}</div>
          ) : (
            <fieldset className="pt-2">
              <legend className="font-medium mb-1">Zahlt mit</legend>
              <div className="flex gap-2">
                {Object.entries(paymentLabels).map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={chosenPayment[o.id] === value}
                    onClick={() => setChosenPayment((prev) => ({ ...prev, [o.id]: value }))}
                    className={`px-3 py-2 rounded-lg border text-sm ${chosenPayment[o.id] === value ? "bg-accent text-accent-foreground border-accent" : "border-border"}`}>
                    {label}
                  </button>
                ))}
              </div>
            </fieldset>
          )}
          <div className="pt-2 text-lg font-bold">CHF {Number(o.total ?? 0).toFixed(2)}</div>
        </div>
        <div className="p-4 pt-0">
          <button
            disabled={busy}
            onClick={() => void accept(o)}
            className="w-full rounded-xl bg-accent text-accent-foreground py-4 font-semibold text-lg flex items-center justify-center gap-2 disabled:opacity-60"
          >
            <Check className="w-5 h-5" />
            {busy ? "Wird angenommen…" : "Annehmen"}
          </button>
        </div>
      </div>
    </div>
  );
}
