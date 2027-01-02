import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Banknote,
  Bike,
  CreditCard,
  Loader2,
  MapPin as MapPinIcon,
  Minus,
  Phone,
  Plus,
  Search,
  ShoppingBag,

  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { DeliveryMap, type MapPin as MapPinData } from "@/components/DeliveryMap";
import { geocodeCustomers } from "@/lib/geo.functions";
import { DELIVERY_MENU, type DeliveryMenuItem } from "@/lib/delivery-menu";
import { takeawayPrice } from "@/lib/takeaway-pricing";
import { PIZZA_TOPPINGS, isPizzaItem, toppingPrice } from "@/lib/pizza-toppings";
import { printBill, printOrderToStations, TAKEAWAY_VAT_RATE, type ReceiptItem } from "@/lib/receipt";
import { isAutoPrintEnabled, isDesktopApp } from "@/lib/printer-bridge";
import { sendOrderReceivedSms } from "@/lib/order-sms.functions";
import { searchStreets } from "@/lib/addresses.functions";
import { CALL_START_EVENT, CALL_START_KEY, type CallStart } from "@/components/IncomingCallAlert";




export const Route = createFileRoute("/lieferung")({
  head: () => ({
    meta: [
      { title: "Lieferung — Piratino POS" },
      { name: "description", content: "Lieferbestellungen mit Kundenadresse und Lieferkarte erfassen." },
      { property: "og:title", content: "Lieferung — Piratino POS" },
      { property: "og:description", content: "Lieferbestellungen mit Kundenadresse und Lieferkarte erfassen." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Lieferung,
});

type Step = "customer" | "order" | "checkout";

interface Customer {
  id: string;
  last_name: string;
  first_name: string;
  street: string;
  house_no: string;
  zip: string;
  city: string;
  phone: string;
  phone2: string | null;
  note: string | null;
}

interface CartLine {
  key: string;
  item: DeliveryMenuItem;
  category: string;
  qty: number;
  note?: string;
  /** Aufpreis für zusätzliche Beilagen (pro Stück) */
  extra?: number;
}

interface DeliveryReceipt {
  orderId: string;
  customerName: string;
  address: string;
  phone: string;
  note: string;
  customerNote: string;
  items: { name: string; qty: number; price: number }[];
  total: number;
  createdAt: string;
  paid?: boolean;
  payMethod?: "open" | "cash" | "card";
  orderNumber?: number | null;
}

function customerName(c: Customer) {
  return [c.last_name, c.first_name].filter(Boolean).join(" ").trim() || "Ohne Namen";
}
function customerAddress(c: Customer) {
  return `${c.street} ${c.house_no}, ${c.zip} ${c.city}`.replace(/\s+/g, " ").trim();
}

const EMPTY_FORM = {
  last_name: "",
  first_name: "",
  street: "",
  house_no: "",
  zip: "",
  city: "",
  phone: "",
  note: "",
};

const STEPS: { key: Step; label: string }[] = [
  { key: "customer", label: "Kundenadresse" },
  { key: "order", label: "Bestellung" },
  { key: "checkout", label: "Lieferbestellung" },
];

const TAKEAWAY_STEPS: { key: Step; label: string }[] = [
  { key: "customer", label: "Telefonnummer" },
  { key: "order", label: "Bestellung" },
  { key: "checkout", label: "Takeaway-Bestellung" },
];

/** Grobe Abholzeit-Schätzung in Minuten: meist 10 Min., bei vielen Artikeln 15 Min. */
function estimateMinutes(itemCount: number) {
  return itemCount > 4 ? 15 : 10;
}

const fmtTime = (d: Date) => d.toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit" });

/** Bestellzeit + voraussichtliche Lieferzeit (Bestellung + 45 Minuten) */
function etaLabel(openedAt: string) {
  const t = new Date(openedAt);
  const eta = new Date(t.getTime() + 45 * 60000);
  return `Bestellt ${fmtTime(t)} · Lieferung bis ${fmtTime(eta)}`;
}

function Lieferung() {
  const qc = useQueryClient();
  const { operator } = useAuth();

  const [mode, setMode] = useState<"delivery" | "takeaway">("delivery");
  const [taName, setTaName] = useState("");
  const [taPhone, setTaPhone] = useState("");

  const [step, setStep] = useState<Step>("customer");
  const [search, setSearch] = useState("");
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_FORM });

  // Strassen-Autocomplete: komplette Strassenliste der PLZ einmal laden, danach sofort lokal filtern
  const [streetQuery, setStreetQuery] = useState("");
  const [streetOpen, setStreetOpen] = useState(false);

  const streetsQuery = useQuery({
    queryKey: ["streets", form.zip],
    enabled: form.zip.length === 4,
    staleTime: 60 * 60 * 1000,
    queryFn: () => searchStreets({ data: { zip: form.zip } }),
  });
  const streetOptions: string[] = useMemo(() => {
    const all: string[] = streetsQuery.data?.streets ?? [];
    const q = streetQuery.trim().toLowerCase();
    if (!q) return all;
    const starts = all.filter((s) => s.toLowerCase().startsWith(q));
    const contains = all.filter((s) => !s.toLowerCase().startsWith(q) && s.toLowerCase().includes(q));
    return [...starts, ...contains];
  }, [streetsQuery.data?.streets, streetQuery]);

  // Ort automatisch aus der PLZ übernehmen
  useEffect(() => {
    const city = streetsQuery.data?.city;
    if (city) setForm((f) => (f.city ? f : { ...f, city }));
  }, [streetsQuery.data?.city]);



  const [activeCategory, setActiveCategory] = useState(DELIVERY_MENU[0]?.category ?? "");
  const [productSearch, setProductSearch] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [deliveryNote, setDeliveryNote] = useState("");
  const [receipt, setReceipt] = useState<DeliveryReceipt | null>(null);

  const { data: customers = [], isFetching: searching } = useQuery({
    queryKey: ["customers", search],
    enabled: search.trim().length >= 2,
    queryFn: async (): Promise<Customer[]> => {
      const like = `%${search.trim()}%`;
      const { data, error } = await supabase
        .from("customers")
        .select("id, last_name, first_name, street, house_no, zip, city, phone, phone2, note")
        .or(
          `last_name.ilike.${like},first_name.ilike.${like},street.ilike.${like},phone.ilike.${like},city.ilike.${like},zip.ilike.${like}`,
        )
        .order("last_name")
        .limit(40);
      if (error) throw error;
      return (data ?? []) as Customer[];
    },
  });

  const { data: couriers = [] } = useQuery({
    queryKey: ["team_members", "couriers"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("team_members")
        .select("id, name, role")
        .eq("active", true)
        .ilike("name", "Kurier%")
        .order("name");
      if (error) throw error;
      return data ?? [];
    },
  });

  const assignCourier = useMutation({
    mutationFn: async ({ orderId, courierId }: { orderId: string; courierId: string | null }) => {
      const c = couriers.find((x: any) => x.id === courierId) as any;
      const { error } = await (supabase.from("orders") as any)
        .update({
          courier_id: courierId,
          courier_name: c?.name ?? null,
          courier_assigned_at: courierId ? new Date().toISOString() : null,
        })
        .eq("id", orderId);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["orders", "delivery"] });
      toast.success("Kurier zugewiesen");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Fehler"),
  });

  const { data: openDeliveries = [] } = useQuery({
    queryKey: ["orders", "delivery", "open"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("orders")
        .select("id, total, opened_at, delivery_address, delivery_note, courier_started_at, courier_id, courier_name, order_number")
        .eq("order_type", "delivery")
        .eq("status", "open")
        .is("courier_started_at", null)
        .order("opened_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
    refetchInterval: 10000,
  });

  // Tageshistorie: alle Lieferungen von heute
  const { data: todayDeliveries = [] } = useQuery({
    queryKey: ["orders", "delivery", "today"],
    queryFn: async () => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const { data, error } = await supabase
        .from("orders")
        .select("id, total, status, opened_at, delivery_address, delivery_note, customer_id, courier_started_at, courier_name, order_number")
        .eq("order_type", "delivery")
        .gte("opened_at", start.toISOString())
        .order("opened_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as any[];
    },
    refetchInterval: 15000,
  });


  // Kundenhistorie: letzte Lieferungen des gewählten Kunden
  const { data: customerHistory = [] } = useQuery({
    queryKey: ["orders", "delivery", "customer", customer?.id],
    enabled: !!customer?.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("orders")
        .select("id, total, status, opened_at, delivery_note")
        .eq("order_type", "delivery")
        .eq("customer_id", customer!.id)
        .order("opened_at", { ascending: false })
        .limit(10);
      if (error) throw error;
      return (data ?? []) as any[];
    },
  });

  // ── Takeaway-Übersicht ────────────────────────────────────────────
  const [showTakeawayList, setShowTakeawayList] = useState(false);
  const [payingTakeaway, setPayingTakeaway] = useState<any | null>(null);

  const { data: takeawayOrders = [] } = useQuery({
    queryKey: ["orders", "takeaway", "today"],
    enabled: showTakeawayList,
    queryFn: async () => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const { data, error } = await supabase
        .from("orders")
        .select("id, total, status, opened_at, closed_at, delivery_address, delivery_note, contact_name, contact_phone, order_number")
        .eq("order_type", "takeaway")
        .gte("opened_at", start.toISOString())
        .order("opened_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as any[];
    },
    refetchInterval: 10000,
  });

  const payTakeaway = useMutation({
    mutationFn: async ({ order, method }: { order: any; method: "cash" | "card_terminal" }) => {
      const amount = Number(order.total || 0);
      const label = order.contact_name || "Takeaway";
      const { error: payErr } = await supabase.from("payment_requests").insert({
        order_id: order.id,
        table_name: `TAKEAWAY · ${label}`,
        amount,
        tip: 0,
        method,
        status: "paid",
        handled_at: new Date().toISOString(),
        note: `Takeaway · ${method === "cash" ? "Bar" : "Karte"}`,
      });
      if (payErr) throw payErr;
      const { error } = await supabase
        .from("orders")
        .update({ status: "paid", closed_at: new Date().toISOString() })
        .eq("id", order.id);
      if (error) throw error;
      if (isDesktopApp()) {
        try {
          const [{ data: printers }, { data: its }] = await Promise.all([
            supabase.from("printers").select("*").eq("active", true),
            supabase.from("order_items").select("product_name, qty, unit_price, category, modifiers, note").eq("order_id", order.id),
          ]);
          const items: ReceiptItem[] = (its ?? []).map((it: any) => ({
            product_name: it.product_name,
            qty: it.qty,
            unit_price: Number(it.unit_price),
            category: it.category,
            modifiers: Array.isArray(it.modifiers) ? it.modifiers : [],
            note: it.note ?? null,
          }));
          const err = await printBill({
            printers: (printers ?? []) as any,
            tableName: `Takeaway · ${label}`,
            items,
            total: amount,
            tip: 0,
            paymentMethod: method === "cash" ? "Bar" : "Karte",
            note: order.delivery_note ?? null,
            orderNo: order.order_number != null ? String(order.order_number) : undefined,
            vatRate: TAKEAWAY_VAT_RATE,
          });
          if (err) toast.error(`Druck: ${err}`);
        } catch (e) {
          toast.error(`Druck: ${e instanceof Error ? e.message : "Fehler"}`);
        }
      }
    },
    onSuccess: () => {
      setPayingTakeaway(null);
      qc.invalidateQueries({ queryKey: ["orders", "takeaway", "today"] });
      toast.success("Takeaway-Bestellung abgeschlossen");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Fehler"),
  });


  const createCustomer = useMutation({
    mutationFn: async () => {
      if (!form.street.trim() || !form.zip.trim() || !form.city.trim())
        throw new Error("Strasse, PLZ und Ort sind Pflicht");
      const { data, error } = await supabase
        .from("customers")
        .insert({
          last_name: form.last_name.trim(),
          first_name: form.first_name.trim(),
          street: form.street.trim(),
          house_no: form.house_no.trim(),
          zip: form.zip.trim(),
          city: form.city.trim(),
          phone: form.phone.trim(),
          note: form.note.trim() || null,
        })
        .select("id, last_name, first_name, street, house_no, zip, city, phone, phone2, note")
        .single();
      if (error) throw error;
      return data as Customer;
    },
    onSuccess: (c) => {
      setCustomer(c);
      setShowForm(false);
      setForm({ ...EMPTY_FORM });
      qc.invalidateQueries({ queryKey: ["customers"] });
      toast.success("Kunde gespeichert");
      setStep("order");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Fehler"),
  });

  const [configItem, setConfigItem] = useState<(DeliveryMenuItem & { category: string }) | null>(null);

  const menuItems = useMemo(() => {
    const term = productSearch.trim().toLowerCase();
    if (term) {
      return DELIVERY_MENU.flatMap((c) => c.items.map((i) => ({ ...i, category: c.category }))).filter((i) =>
        i.name.toLowerCase().includes(term),
      );
    }
    const cat = DELIVERY_MENU.find((c) => c.category === activeCategory);
    return (cat?.items ?? []).map((i) => ({ ...i, category: cat!.category }));
  }, [activeCategory, productSearch]);

  const addItem = (
    item: DeliveryMenuItem & { category: string },
    note?: string,
    extra = 0,
    qty = 1,
  ) =>
    setCart((prev) => {
      const found = prev.find(
        (l) => l.item.id === item.id && (l.note ?? "") === (note ?? "") && (l.extra ?? 0) === extra,
      );
      if (found) return prev.map((l) => (l.key === found.key ? { ...l, qty: l.qty + qty } : l));
      return [
        ...prev,
        { key: `${item.id}-${Date.now()}`, item, category: item.category, qty, note, extra },
      ];
    });

  const changeQty = (key: string, delta: number) =>
    setCart((prev) => prev.map((l) => (l.key === key ? { ...l, qty: l.qty + delta } : l)).filter((l) => l.qty > 0));

  const priceOf = useCallback(
    (item: { name: string; price: number }, category: string) =>
      mode === "takeaway" ? takeawayPrice({ name: item.name, category, price: item.price }) : item.price,
    [mode],
  );

  const lineUnit = useCallback(
    (l: CartLine) => priceOf(l.item, l.category) + (l.extra ?? 0),
    [priceOf],
  );

  const subtotal = cart.reduce((s, l) => s + lineUnit(l) * l.qty, 0);
  const itemCount = cart.reduce((s, l) => s + l.qty, 0);

  const resetAll = () => {
    setCart([]);
    setDeliveryNote("");
    setCustomer(null);
    setSearch("");
    setProductSearch("");
    setTaName("");
    setTaPhone("");
    setStep("customer");
  };


  const saveOrder = useMutation({
    mutationFn: async ({ pay }: { pay: "open" | "cash" | "card" }) => {
      const isTakeaway = mode === "takeaway";
      if (!isTakeaway && !customer) throw new Error("Bitte zuerst eine Kundenadresse erfassen");
      if (isTakeaway && taPhone.trim().length < 6) throw new Error("Bitte Telefonnummer erfassen");
      if (cart.length === 0) throw new Error("Keine Produkte gewählt");

      const guestName = isTakeaway ? taName.trim() || "Takeaway" : customerName(customer!);
      const guestPhone = isTakeaway ? taPhone.trim() : customer!.phone;
      const address = isTakeaway ? "Abholung im Lokal" : customerAddress(customer!);
      const eta = estimateMinutes(itemCount);

      const { data: order, error } = await supabase
        .from("orders")
        .insert({
          status: "open",
          order_type: isTakeaway ? "takeaway" : "delivery",
          customer_id: isTakeaway ? null : customer!.id,
          contact_phone: isTakeaway ? guestPhone : null,
          contact_name: isTakeaway ? guestName : null,
          delivery_address: isTakeaway
            ? `TAKEAWAY · ${guestName}${guestPhone ? ` · ${guestPhone}` : ""}`
            : `${guestName} · ${address}${guestPhone ? ` · ${guestPhone}` : ""}`,
          delivery_note: deliveryNote.trim() || null,
          total: 0,
          opened_by_name: operator?.name ?? null,
        } as any)
        .select("id, order_number")
        .single();
      if (error) throw error;

      const { error: itemErr } = await supabase.from("order_items").insert(
        cart.map((l) => ({
          order_id: order.id,
          product_id: l.item.id,
          product_name: l.item.name,
          category: l.category,
          unit_price: lineUnit(l),
          qty: l.qty,
          modifiers: l.note ? l.note.split(" · ") : [],
          note: l.note ?? null,
        })),
      );
      if (itemErr) throw itemErr;

      // Zahlung erfolgt erst beim Kunden / bei der Abholung — Bestellung bleibt offen.
      if (subtotal > 0) {
        await supabase.from("orders").update({ total: subtotal }).eq("id", order.id);
      }

      // Bestätigungs-SMS an den Kunden (darf die Bestellung nicht blockieren)
      void sendOrderReceivedSms({
        data: { orderId: order.id as string, ...(isTakeaway ? { etaMinutes: eta } : {}) },
      }).catch(() => undefined);

      try {
        if (isDesktopApp() && isAutoPrintEnabled()) {
          const { data: printers } = await supabase
            .from("printers")
            .select("id, name, type, ip_address, port")
            .eq("active", true);
          const items: ReceiptItem[] = cart.map((l) => ({
            product_name: l.item.name,
            qty: l.qty,
            unit_price: lineUnit(l),
             category: l.category,
             description: l.item.description,
            modifiers: l.note ? l.note.split(" · ") : [],
          }));
           // Stationsbons druckt die Druckzentrale (StationPrintHub).
           const billError = await printBill({
            printers: (printers ?? []) as any,
            tableName: isTakeaway
              ? `TAKEAWAY · ${guestName}`
              : "Lieferung",
            deliveryRecipient: !isTakeaway && customer ? {
              name: guestName,
              street: `${customer.street} ${customer.house_no}`.trim(),
              postal: `${customer.zip} ${customer.city}`.trim(),
              phone: guestPhone,
              note: [customer.note, deliveryNote.trim()].filter(Boolean).join(" · "),
            } : undefined,
            note: isTakeaway ? deliveryNote.trim() : undefined,
            items,
            total: subtotal,
             copies: 2,
             paymentMethod: pay === "cash" ? "Bar" : pay === "card" ? "Karte" : null,
             orderNo: order.order_number != null ? String(order.order_number) : undefined,
             interim: true,
            title: isTakeaway ? "TAKEAWAY" : "LIEFERSCHEIN",
            vatRate: isTakeaway ? TAKEAWAY_VAT_RATE : undefined,
            footerNote: isTakeaway
              ? `Offen — bei Abholung kassieren · ca. ${eta} Min.`
              : pay === "cash"
                ? "Offen — bar beim Kunden kassieren"
                : pay === "card"
                  ? "Offen — mit Karte beim Kunden kassieren"
                  : "Offen — beim Kunden kassieren",

            ...(isTakeaway
              ? {}
              : {
                  qrUrl: `${typeof window !== "undefined" ? window.location.origin : ""}/kurier/${order.id}`,
                }),
          });
           if (billError) toast.error(`Lieferschein: ${billError}`);
        }
      } catch (err) {
        // Druckfehler darf die Bestellung nicht abbrechen
        toast.error(
          err instanceof Error ? `Druckfehler: ${err.message}` : "Druckfehler",
        );
      }

      return {
        pay,
        receipt: {
          orderId: order.id as string,
          customerName: guestName,
          address,
          phone: guestPhone,
          note: deliveryNote.trim(),
          customerNote: isTakeaway ? `Abholbereit in ca. ${eta} Min.` : customer?.note ?? "",
          items: cart.map((l) => ({ name: l.item.name, qty: l.qty, price: lineUnit(l) })),
          total: subtotal,
          createdAt: new Date().toISOString(),
          orderNumber: order.order_number ?? null,
        } as DeliveryReceipt,

      };
    },
    onSuccess: ({ pay, receipt }) => {
      toast.success(
        mode === "takeaway"
          ? "Takeaway-Bestellung erfasst — SMS an den Kunden gesendet"
          : "Lieferbestellung erfasst — Zahlung beim Kunden",
      );
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["order_items"] });
      setReceipt({ ...receipt, paid: false, payMethod: pay });
      setShowWizard(false);
      resetAll();
    },

    onError: (e) => toast.error(e instanceof Error ? e.message : "Fehler"),
  });

  const steps = mode === "takeaway" ? TAKEAWAY_STEPS : STEPS;
  const stepIndex = steps.findIndex((s) => s.key === step);


  // ── Karten-Daten ────────────────────────────────
  const [showWizard, setShowWizard] = useState(false);

  // Eingehender Anruf → Bestellfenster mit Kundendaten öffnen
  useEffect(() => {
    const consume = async () => {
      const raw = sessionStorage.getItem(CALL_START_KEY);
      if (!raw) return;
      sessionStorage.removeItem(CALL_START_KEY);
      let start: CallStart;
      try {
        start = JSON.parse(raw);
      } catch {
        return;
      }
      setCart([]);
      setDeliveryNote("");
      setSearch("");
      setMode(start.mode);
      if (start.mode === "takeaway") {
        setCustomer(null);
        setTaPhone(start.phone);
        setTaName(start.name ?? "");
        setStep(start.name ? "order" : "customer");
      } else {
        setTaPhone("");
        setTaName("");
        let found: Customer | null = null;
        if (start.customerId) {
          const { data } = await supabase
            .from("customers")
            .select("id, last_name, first_name, street, house_no, zip, city, phone, phone2, note")
            .eq("id", start.customerId)
            .maybeSingle();
          found = (data as Customer | null) ?? null;
        }
        setCustomer(found);
        if (found) {
          setShowForm(false);
          setStep("order");
        } else {
          setForm({ ...EMPTY_FORM, phone: start.phone });
          setShowForm(true);
          setStep("customer");
        }
      }
      setShowWizard(true);
    };
    void consume();
    const onEvt = () => void consume();
    window.addEventListener(CALL_START_EVENT, onEvt);
    return () => window.removeEventListener(CALL_START_EVENT, onEvt);
  }, []);

  const { data: mapOrders = [] } = useQuery({
    queryKey: ["orders", "delivery", "map"],
    queryFn: async () => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const { data, error } = await supabase
        .from("orders")
        .select(
          "id, total, status, opened_at, delivery_address, delivery_note, courier_id, courier_name, courier_started_at, courier_delivered_at, customer_id, order_number, customers:customer_id(id, first_name, last_name, street, house_no, zip, city, phone, lat, lng)",
        )
        .eq("order_type", "delivery")
        .gte("opened_at", start.toISOString())
        .order("opened_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as any[];
    },
    refetchInterval: 10000,
  });

  const { data: courierLocations = [] } = useQuery({
    queryKey: ["courier_locations"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("courier_locations")
        .select("member_id, lat, lng, updated_at, team_members:member_id(name)");
      if (error) throw error;
      return (data ?? []) as any[];
    },
    refetchInterval: 5000,
    refetchIntervalInBackground: true,
  });

  // Live: Kurier-Standorte sofort übernehmen
  useEffect(() => {
    const ch = supabase
      .channel("courier-locations-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "courier_locations" }, () => {
        qc.invalidateQueries({ queryKey: ["courier_locations"] });
      })
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [qc]);

  // Fehlende Koordinaten automatisch nachtragen
  const geocode = useServerFn(geocodeCustomers);
  useEffect(() => {
    const missing = Array.from(
      new Set(
        mapOrders
          .filter((o) => o.customers && o.customers.lat == null)
          .map((o) => o.customers.id as string),
      ),
    );
    if (missing.length === 0) return;
    geocode({ data: { ids: missing.slice(0, 40) } })
      .then((r: any) => {
        if (r?.updated) qc.invalidateQueries({ queryKey: ["orders", "delivery", "map"] });
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapOrders.length]);

  const isDelivered = (o: any) => !!o.courier_delivered_at;
  const todoOrders = useMemo(
    () => mapOrders.filter((o) => o.status !== "cancelled" && !isDelivered(o) && !o.courier_started_at),
    [mapOrders],
  );
  const enrouteOrders = useMemo(
    () => mapOrders.filter((o) => o.status !== "cancelled" && o.courier_started_at && !isDelivered(o)),
    [mapOrders],
  );
  const doneOrders = useMemo(() => mapOrders.filter(isDelivered), [mapOrders]);

  const pins: MapPinData[] = useMemo(() => {
    const out: MapPinData[] = [];
    const push = (o: any, kind: "todo" | "enroute") => {
      const c = o.customers;
      if (!c || c.lat == null || c.lng == null) return;
      out.push({
        id: o.id,
        lat: Number(c.lat),
        lng: Number(c.lng),
        kind,
        badge: o.order_number != null ? String(o.order_number) : undefined,
        label: `${o.order_number != null ? `#${o.order_number} · ` : ""}${[c.last_name, c.first_name].filter(Boolean).join(" ")} · CHF ${Number(o.total).toFixed(2)}`,
        sublabel: `${c.street} ${c.house_no}, ${c.zip} ${c.city}${
          o.courier_name ? ` — Kurier: ${o.courier_name}` : ""
        }${kind === "enroute" ? " (unterwegs)" : ""}<br/>${etaLabel(o.opened_at)}`,
      });
    };
    todoOrders.forEach((o) => push(o, "todo"));
    enrouteOrders.forEach((o) => push(o, "enroute"));

    courierLocations.forEach((l) => {
      const name = l.team_members?.name ?? "Kurier";
      const load = enrouteOrders.filter((o) => o.courier_id === l.member_id);
      out.push({
        id: `courier-${l.member_id}`,
        lat: Number(l.lat),
        lng: Number(l.lng),
        kind: "courier",
        label: `${name} (${load.length} unterwegs)`,
        sublabel:
          load.map((o: any) => o.delivery_address ?? "Lieferung").join("<br/>") ||
          "Keine aktive Lieferung",
      });
    });
    return out;
  }, [todoOrders, enrouteOrders, courierLocations]);

  // Routen Kurier -> Kunde für laufende Lieferungen
  const mapRoutes = useMemo(() => {
    const out: { id: string; from: { lat: number; lng: number }; to: { lat: number; lng: number } }[] = [];
    enrouteOrders.forEach((o: any) => {
      const c = o.customers;
      const loc = courierLocations.find((l: any) => l.member_id === o.courier_id);
      if (!c || c.lat == null || c.lng == null || !loc) return;
      out.push({
        id: o.id,
        from: { lat: Number(loc.lat), lng: Number(loc.lng) },
        to: { lat: Number(c.lat), lng: Number(c.lng) },
      });
    });
    return out;
  }, [enrouteOrders, courierLocations]);

  const [routeInfo, setRouteInfo] = useState<Record<string, { km: number; minutes: number }>>({});
  const handleRouteInfo = useCallback((id: string, info: { km: number; minutes: number }) => {
    setRouteInfo((prev) =>
      prev[id]?.km === info.km && prev[id]?.minutes === info.minutes ? prev : { ...prev, [id]: info },
    );
  }, []);


  const wizard = (
    <div className="h-full flex flex-col p-4 lg:p-6 pb-28 md:pb-6 max-w-[1800px] mx-auto w-full">

      {/* Kopf mit Schritten */}
      <header className="flex items-center gap-3 mb-4 shrink-0">
        {step !== "customer" && (
          <button
            onClick={() => setStep(step === "checkout" ? "order" : "customer")}
            className="w-11 h-11 rounded-xl glass flex items-center justify-center active:scale-95 transition-transform"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
            {mode === "takeaway" ? "Takeaway" : "Lieferung"}
          </div>
          <h1 className="text-xl font-semibold truncate">
            {stepIndex + 1}. {steps[stepIndex].label}
            {mode === "delivery" && customer && step !== "customer" && (
              <span className="text-sm font-normal text-muted-foreground">
                {" "}
                · {customerName(customer)}, {customerAddress(customer)}
              </span>
            )}
            {mode === "takeaway" && taPhone && step !== "customer" && (
              <span className="text-sm font-normal text-muted-foreground">
                {" "}
                · {taName || "Takeaway"} · {taPhone}
              </span>
            )}
          </h1>
        </div>
        <div className="hidden sm:flex items-center gap-1.5 shrink-0">
          {steps.map((s, i) => (
            <div
              key={s.key}
              className={`h-1.5 rounded-full transition-all ${
                i <= stepIndex ? "bg-accent w-10" : "bg-white/10 w-6"
              }`}
            />
          ))}
        </div>
      </header>

      <AnimatePresence mode="wait">
        {/* ── SCHRITT 1 (TAKEAWAY): TELEFONNUMMER ──── */}
        {step === "customer" && mode === "takeaway" && (
          <motion.div
            key="takeaway-contact"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="flex-1 min-h-0 overflow-y-auto"
          >
            <div className="max-w-xl mx-auto space-y-4">
              <div className="glass-strong rounded-3xl p-5 space-y-3">
                <h2 className="font-semibold flex items-center gap-2">
                  <ShoppingBag className="w-4 h-4 text-accent" /> Takeaway — Kontakt
                </h2>
                <p className="text-xs text-muted-foreground">
                  Nummer erfassen, mit der der Kunde angerufen hat. Er erhält automatisch eine SMS mit der
                  voraussichtlichen Abholzeit.
                </p>
                <div className="space-y-1">
                  <label className="text-[10px] uppercase tracking-wider text-muted-foreground">Telefon *</label>
                  <input
                    autoFocus
                    inputMode="tel"
                    value={taPhone}
                    onChange={(e) => setTaPhone(e.target.value)}
                    placeholder="z.B. 076 442 21 60"
                    className="glass rounded-xl px-3 py-3 w-full text-base outline-none bg-transparent"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[10px] uppercase tracking-wider text-muted-foreground">Name</label>
                  <input
                    value={taName}
                    onChange={(e) => setTaName(e.target.value)}
                    placeholder="Name des Kunden"
                    className="glass rounded-xl px-3 py-3 w-full text-base outline-none bg-transparent"
                  />
                </div>
                <button
                  onClick={() => setStep("order")}
                  disabled={taPhone.trim().length < 6}
                  className="w-full rounded-xl py-3 bg-primary text-primary-foreground text-sm font-medium disabled:opacity-40 flex items-center justify-center gap-2"
                >
                  Weiter zur Bestellung <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </motion.div>
        )}

        {/* ── SCHRITT 1: KUNDENADRESSE ─────────────── */}
        {step === "customer" && mode === "delivery" && (
          <motion.div
            key="customer"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="flex-1 min-h-0 overflow-y-auto"
          >

            <div className="max-w-3xl mx-auto space-y-4">
              <div className="glass-strong rounded-3xl p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold flex items-center gap-2">
                    <Bike className="w-4 h-4 text-accent" /> Kunde suchen
                  </h2>
                  <button
                    onClick={() => setShowForm((v) => !v)}
                    className="text-xs glass rounded-lg px-3 py-1.5 flex items-center gap-1.5 hover:border-accent/40"
                  >
                    <UserPlus className="w-3 h-3" /> Neuer Kunde
                  </button>
                </div>

                <div className="glass rounded-xl flex items-center gap-2 px-3 py-3">
                  <Search className="w-4 h-4 text-muted-foreground" />
                  <input
                    autoFocus
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Name, Telefon, Strasse oder Ort suchen…"
                    className="bg-transparent outline-none text-base flex-1 placeholder:text-muted-foreground"
                  />
                  {searching && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
                </div>

                {search.trim().length >= 2 && (
                  <div className="mt-3 space-y-1.5 max-h-[45vh] overflow-y-auto">
                    {customers.map((c) => (
                      <button
                        key={c.id}
                        onClick={() => {
                          setCustomer(c);
                          setSearch("");
                          setStep("order");
                        }}
                        className="w-full text-left glass rounded-xl px-4 py-3 hover:border-accent/40 transition-colors"
                      >
                        <div className="text-sm font-medium">{customerName(c)}</div>
                        <div className="text-xs text-muted-foreground">
                          {customerAddress(c)}
                          {c.phone ? ` · ${c.phone}` : ""}
                        </div>
                      </button>
                    ))}
                    {customers.length === 0 && !searching && (
                      <div className="text-sm text-muted-foreground px-1 py-3">Keine Kunden gefunden</div>
                    )}
                  </div>
                )}

                <AnimatePresence>
                  {showForm && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }}
                      className="overflow-hidden"
                    >
                      <div className="grid grid-cols-2 gap-2 mt-4">
                        {(
                          [
                            ["last_name", "Name"],
                            ["first_name", "Vorname"],
                          ] as const
                        ).map(([key, label]) => (
                          <div key={key} className="space-y-1">
                            <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                              {label}
                            </label>
                            <input
                              value={(form as any)[key]}
                              onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                              className="glass rounded-xl px-3 py-2.5 w-full text-sm outline-none bg-transparent"
                            />
                          </div>
                        ))}

                        {/* PLZ zuerst — daraus werden Ort und Strassenliste geladen */}
                        <div className="space-y-1">
                          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">PLZ *</label>
                          <input
                            inputMode="numeric"
                            value={form.zip}
                            onChange={(e) => {
                              const zip = e.target.value.replace(/\D/g, "").slice(0, 4);
                              setForm((f) => ({ ...f, zip, street: "", house_no: "" }));
                              setStreetQuery("");
                            }}
                            placeholder="8048"
                            className="glass rounded-xl px-3 py-2.5 w-full text-sm outline-none bg-transparent"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">Ort</label>
                          <input
                            value={form.city}
                            onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))}
                            placeholder={streetsQuery.isFetching ? "wird geladen…" : "Ort"}
                            className="glass rounded-xl px-3 py-2.5 w-full text-sm outline-none bg-transparent"
                          />
                        </div>

                        {/* Strasse mit Vorschlägen aus der PLZ */}
                        <div className="space-y-1 col-span-2 relative">
                          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                            Strasse * {form.zip.length === 4 ? `(PLZ ${form.zip})` : "— zuerst PLZ eingeben"}
                          </label>
                          <input
                            disabled={form.zip.length !== 4}
                            value={form.street}
                            onFocus={() => setStreetOpen(true)}
                            onChange={(e) => {
                              setForm((f) => ({ ...f, street: e.target.value }));
                              setStreetQuery(e.target.value);
                              setStreetOpen(true);
                            }}
                            placeholder={
                              form.zip.length !== 4
                                ? "Zuerst PLZ erfassen"
                                : streetsQuery.isFetching
                                  ? "Strassen werden geladen…"
                                  : "Strasse suchen / wählen"
                            }
                            className="glass rounded-xl px-3 py-2.5 w-full text-sm outline-none bg-transparent disabled:opacity-40"
                          />
                          {streetOpen && form.zip.length === 4 && (
                            <div className="absolute z-30 left-0 right-0 top-full mt-1 max-h-56 overflow-y-auto glass-strong rounded-xl p-1">
                              {streetsQuery.isFetching && (
                                <div className="px-3 py-2 text-xs text-muted-foreground">Strassen werden geladen…</div>
                              )}
                              {!streetsQuery.isFetching && streetOptions.length === 0 && (
                                <div className="px-3 py-2 text-xs text-muted-foreground">
                                  Keine Strasse gefunden — frei eintippen möglich
                                </div>
                              )}
                              {streetOptions.map((s) => (
                                <button
                                  key={s}
                                  onClick={() => {
                                    setForm((f) => ({ ...f, street: s }));
                                    setStreetOpen(false);
                                  }}
                                  className="w-full text-left px-3 py-2 rounded-lg text-sm hover:bg-white/10"
                                >
                                  {s}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>

                        {(
                          [
                            ["house_no", "Nr."],
                            ["phone", "Telefon"],
                            ["note", "Notiz"],
                          ] as const
                        ).map(([key, label]) => (
                          <div key={key} className="space-y-1">
                            <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                              {label}
                            </label>
                            <input
                              value={(form as any)[key]}
                              onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                              className="glass rounded-xl px-3 py-2.5 w-full text-sm outline-none bg-transparent"
                            />
                          </div>
                        ))}
                      </div>

                      <button
                        onClick={() => createCustomer.mutate()}
                        disabled={createCustomer.isPending}
                        className="mt-3 w-full rounded-xl py-3 bg-primary text-primary-foreground text-sm font-medium disabled:opacity-40"
                      >
                        {createCustomer.isPending ? "Speichern…" : "Kunde speichern & weiter"}
                      </button>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {customer && (
                <button
                  onClick={() => setStep("order")}
                  className="w-full glass-strong rounded-2xl p-4 flex items-center justify-between hover:border-accent/40"
                >
                  <div className="text-left text-sm">
                    <div className="font-medium">{customerName(customer)}</div>
                    <div className="text-muted-foreground">{customerAddress(customer)}</div>
                  </div>
                  <ArrowRight className="w-4 h-4 text-accent" />
                </button>
              )}

              {openDeliveries.length > 0 && (
                <section className="glass-strong rounded-3xl p-5">
                  <div className="flex items-center justify-between mb-3">
                    <h2 className="font-semibold">Offene Lieferungen</h2>
                    <a href="/kurier" className="text-xs text-accent hover:underline">
                      Kurier-Login
                    </a>
                  </div>

                  <div className="space-y-2">
                    {openDeliveries.map((o: any) => (
                      <div key={o.id} className="glass rounded-xl px-3 py-2 flex items-center justify-between gap-3 flex-wrap">
                        <div className="text-sm min-w-0 flex-1">
                          <div className="truncate">{o.delivery_address ?? "Lieferung"}</div>
                          {o.delivery_note && (
                            <div className="text-xs text-muted-foreground truncate">{o.delivery_note}</div>
                          )}
                          {o.courier_name && (
                            <div className="text-xs text-accent">Kurier: {o.courier_name}</div>
                          )}
                        </div>
                        <select
                          value={o.courier_id ?? ""}
                          onChange={(e) => assignCourier.mutate({ orderId: o.id, courierId: e.target.value || null })}
                          className="glass rounded-lg px-2 py-1.5 text-xs bg-transparent outline-none shrink-0"
                        >
                          <option value="">Kurier zuweisen…</option>
                          {couriers.map((c: any) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <div className="text-sm font-semibold tabular-nums shrink-0">
                          CHF {Number(o.total).toFixed(2)}
                        </div>
                      </div>

                    ))}
                  </div>
                </section>
              )}

              {customer && customerHistory.length > 0 && (
                <section className="glass-strong rounded-3xl p-5">
                  <h2 className="font-semibold mb-3">Kundenhistorie — {customerName(customer)}</h2>
                  <div className="space-y-2">
                    {customerHistory.map((o) => (
                      <div key={o.id} className="glass rounded-xl px-3 py-2 flex items-center justify-between gap-3">
                        <div className="text-sm min-w-0">
                          <div>
                            {new Date(o.opened_at).toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "2-digit" })}
                            {" · "}
                            {new Date(o.opened_at).toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit" })}
                          </div>
                          {o.delivery_note && (
                            <div className="text-xs text-muted-foreground truncate">{o.delivery_note}</div>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className={`text-[10px] uppercase tracking-wider ${o.status === "paid" ? "text-emerald-400" : "text-amber-400"}`}>
                            {o.status === "paid" ? "Bezahlt" : o.status === "cancelled" ? "Storniert" : "Offen"}
                          </span>
                          <span className="text-sm font-semibold tabular-nums">CHF {Number(o.total).toFixed(2)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="glass-strong rounded-3xl p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Tageshistorie</h2>
                  <div className="text-xs text-muted-foreground tabular-nums">
                    {todayDeliveries.length} Lieferungen · CHF{" "}
                    {todayDeliveries.reduce((s2, o) => s2 + Number(o.total || 0), 0).toFixed(2)}
                  </div>
                </div>
                {todayDeliveries.length === 0 ? (
                  <div className="text-sm text-muted-foreground">Heute noch keine Lieferungen.</div>
                ) : (
                  <div className="space-y-2 max-h-[40vh] overflow-y-auto">
                    {todayDeliveries.map((o) => (
                      <div key={o.id} className="glass rounded-xl px-3 py-2 flex items-center justify-between gap-3">
                         <div className="text-sm min-w-0">
                           <div className="truncate">{o.order_number != null ? `#${o.order_number} · ` : ""}{o.delivery_address ?? "Lieferung"}</div>
                            <div className="text-xs text-muted-foreground">
                              {etaLabel(o.opened_at)}
                              {o.courier_name ? ` · ${o.courier_name}` : ""}
                              {o.courier_started_at ? " · unterwegs" : ""}

                           </div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className={`text-[10px] uppercase tracking-wider ${o.status === "paid" ? "text-emerald-400" : "text-amber-400"}`}>
                            {o.status === "paid" ? "Bezahlt" : o.status === "cancelled" ? "Storniert" : "Offen"}
                          </span>
                          <span className="text-sm font-semibold tabular-nums">CHF {Number(o.total).toFixed(2)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </motion.div>
        )}

        {/* ── SCHRITT 2: BESTELLUNG (gross) ────────── */}
        {step === "order" && (
          <motion.div
            key="order"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="flex-1 min-h-0 flex flex-col"
          >
            <div className="glass rounded-xl flex items-center gap-2 px-3 py-3 mb-3 max-w-md">
              <Search className="w-4 h-4 text-muted-foreground" />
              <input
                value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)}
                placeholder="Produkt suchen…"
                className="bg-transparent outline-none text-base flex-1 placeholder:text-muted-foreground"
              />
            </div>

            {!productSearch && (
              <div className="flex gap-2 overflow-x-auto pb-2 -mx-1 px-1 shrink-0">
                {DELIVERY_MENU.map((c) => (
                  <button
                    key={c.category}
                    onClick={() => setActiveCategory(c.category)}
                    className={`shrink-0 px-5 py-2.5 rounded-xl text-sm font-medium transition-all ${
                      activeCategory === c.category
                        ? "bg-primary text-primary-foreground shadow-lg"
                        : "glass text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {c.category}
                  </button>
                ))}
              </div>
            )}

            <div className="flex-1 min-h-0 overflow-y-auto mt-3 pb-28">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3">
                {menuItems.map((item) => {
                  const inCart = cart.filter((l) => l.item.id === item.id).reduce((s, l) => s + l.qty, 0);
                  return (
                    <motion.button
                      key={item.id}
                      whileTap={{ scale: 0.96 }}
                      onClick={() => setConfigItem(item)}
                      className="glass rounded-2xl p-4 text-left min-h-28 flex flex-col justify-between hover:border-accent/40 transition-colors relative"
                    >
                      {inCart > 0 && (
                        <span className="absolute top-2 right-2 min-w-6 h-6 px-1.5 rounded-full bg-accent text-accent-foreground text-xs font-semibold flex items-center justify-center tabular-nums">
                          {inCart}
                        </span>
                      )}
                      <div>
                        <div className="text-sm font-medium leading-tight pr-6">{item.name}</div>
                        {item.description && (
                          <div className="text-[10px] text-muted-foreground mt-1 line-clamp-2">
                            {item.description}
                          </div>
                        )}
                      </div>
                      <div className="text-base font-semibold tabular-nums mt-2">
                        CHF {priceOf(item, item.category).toFixed(2)}
                      </div>

                    </motion.button>
                  );
                })}
              </div>
            </div>

            {/* Sticky Warenkorb-Leiste */}
            <AnimatePresence>
              {cart.length > 0 && (
                <motion.div
                  initial={{ y: 100 }}
                  animate={{ y: 0 }}
                  exit={{ y: 100 }}
                  transition={{ type: "spring", damping: 25, stiffness: 250 }}
                  className="fixed bottom-20 md:bottom-6 left-4 right-4 lg:left-auto lg:right-6 lg:w-[520px] z-40"
                >
                  <button
                    onClick={() => setStep("checkout")}
                    className="w-full rounded-2xl py-4 px-5 bg-gradient-to-br from-accent to-neutral-300 text-accent-foreground font-semibold shadow-[var(--shadow-gold)] flex items-center justify-between"
                  >
                    <span className="text-sm">
                      {itemCount} Artikel · CHF {subtotal.toFixed(2)}
                    </span>
                    <span className="flex items-center gap-2">
                      Weiter <ArrowRight className="w-4 h-4" />
                    </span>
                  </button>
                </motion.div>
              )}
            </AnimatePresence>

            {configItem && (
              <MenuConfigDialog
                item={configItem}
                basePrice={priceOf(configItem, configItem.category)}
                onClose={() => setConfigItem(null)}
                onConfirm={({ note, extra, qty }) => {
                  addItem(configItem, note, extra, qty);
                  setConfigItem(null);
                }}
              />
            )}
          </motion.div>
        )}

        {/* ── SCHRITT 3: LIEFERBESTELLUNG ──────────── */}
        {step === "checkout" && (
          <motion.div
            key="checkout"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="flex-1 min-h-0 overflow-y-auto"
          >
            <div className="max-w-3xl mx-auto space-y-4">
              {mode === "takeaway" ? (
                <div className="glass-strong rounded-3xl p-5">
                  <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Takeaway</div>
                  <div className="text-sm font-medium">{taName || "Abholung"}</div>
                  <div className="text-sm text-muted-foreground flex items-center gap-1 mt-0.5">
                    <Phone className="w-3 h-3" /> {taPhone}
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">
                    Abholbereit in ca. {estimateMinutes(itemCount)} Min.
                  </div>
                </div>
              ) : (
                customer && (
                <div className="glass-strong rounded-3xl p-5">
                  <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Lieferadresse</div>
                  <div className="text-sm font-medium">{customerName(customer)}</div>
                  <div className="text-sm text-muted-foreground">{customerAddress(customer)}</div>
                  {customer.phone && (
                    <div className="text-sm text-muted-foreground flex items-center gap-1 mt-0.5">
                      <Phone className="w-3 h-3" /> {customer.phone}
                    </div>
                  )}
                </div>
                )
              )}

              <div className="glass-strong rounded-3xl p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">{mode === "takeaway" ? "Takeaway-Bestellung" : "Lieferbestellung"}</h2>

                  <button
                    onClick={() => setCart([])}
                    className="text-xs text-muted-foreground hover:text-destructive flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" /> Leeren
                  </button>
                </div>

                <div className="space-y-2">
                  {cart.length === 0 && (
                    <div className="text-center text-sm text-muted-foreground py-8">Keine Produkte gewählt</div>
                  )}
                  {cart.map((l) => (
                    <div key={l.key} className="flex items-start gap-3 p-2.5 rounded-xl bg-white/[0.03]">
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium truncate">{l.item.name}</div>
                        {l.note && (
                          <div className="text-[11px] text-accent mt-0.5 leading-snug">{l.note}</div>
                        )}
                        <div className="text-xs text-muted-foreground tabular-nums">
                          CHF {lineUnit(l).toFixed(2)}
                        </div>

                      </div>
                      <div className="flex items-center gap-1 glass rounded-lg p-0.5 shrink-0">
                        <button
                          onClick={() => changeQty(l.key, -1)}
                          className="w-8 h-8 rounded-md flex items-center justify-center hover:bg-white/10"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <span className="w-6 text-center text-sm tabular-nums">{l.qty}</span>
                        <button
                          onClick={() => changeQty(l.key, 1)}
                          className="w-8 h-8 rounded-md flex items-center justify-center hover:bg-white/10"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </div>
                      <div className="text-sm font-semibold tabular-nums w-16 text-right shrink-0">
                        {(lineUnit(l) * l.qty).toFixed(2)}
                      </div>

                    </div>
                  ))}
                </div>

                <button
                  onClick={() => setStep("order")}
                  className="mt-3 w-full glass rounded-xl py-2.5 text-sm hover:border-accent/40"
                >
                  + Weitere Produkte
                </button>
              </div>

              <div className="glass-strong rounded-3xl p-5 space-y-3">
                <div className="space-y-1">
                  <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                    {mode === "takeaway" ? "Notiz" : "Liefernotiz"}
                  </label>
                  <input
                    value={deliveryNote}
                    onChange={(e) => setDeliveryNote(e.target.value)}
                    placeholder={mode === "takeaway" ? "z.B. ohne Zwiebeln" : "z.B. 3. Stock, klingeln bei Meier"}
                    className="glass rounded-xl px-3 py-3 w-full text-sm outline-none bg-transparent"
                  />
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Gesamt</span>
                  <span className="text-3xl font-semibold tabular-nums text-gradient-gold">
                    CHF {subtotal.toFixed(2)}
                  </span>
                </div>

                {mode === "takeaway" ? (
                  <button
                    onClick={() => saveOrder.mutate({ pay: "open" })}
                    disabled={taPhone.trim().length < 6 || cart.length === 0 || saveOrder.isPending}
                    className="w-full rounded-2xl py-5 bg-primary text-primary-foreground flex items-center justify-center gap-2 text-sm font-medium disabled:opacity-40"
                  >
                    {saveOrder.isPending ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      <ShoppingBag className="w-5 h-5" />
                    )}
                    Takeaway-Bestellung senden
                  </button>
                ) : (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={() => saveOrder.mutate({ pay: "card" })}
                    disabled={!customer || cart.length === 0 || saveOrder.isPending}
                    className="rounded-2xl py-5 glass flex flex-col items-center gap-1.5 text-sm font-medium hover:border-accent/40 disabled:opacity-40"
                  >
                    {saveOrder.isPending ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      <CreditCard className="w-5 h-5" />
                    )}
                    Zahlt mit Karte
                  </button>
                  <button
                    onClick={() => saveOrder.mutate({ pay: "cash" })}
                    disabled={!customer || cart.length === 0 || saveOrder.isPending}
                    className="rounded-2xl py-5 glass flex flex-col items-center gap-1.5 text-sm font-medium hover:border-accent/40 disabled:opacity-40"
                  >
                    {saveOrder.isPending ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      <Banknote className="w-5 h-5" />
                    )}
                    Zahlt mit Bar
                  </button>
                </div>
                )}


              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {receipt && <DeliveryReceiptOverlay receipt={receipt} onClose={() => setReceipt(null)} />}
    </div>
  );

  return (
    <div className="h-full min-h-0 relative w-full">
      {/* Vollflächige Karte */}
      <div className="absolute inset-0">
        <DeliveryMap
          pins={pins}
          routes={mapRoutes}
          onRouteInfo={handleRouteInfo}
          className="absolute inset-0"
        />
        {pins.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-sm text-white/80">
            Noch keine Lieferungen auf der Karte
          </div>
        )}
      </div>

      {/* Kopf */}
      <header className="absolute top-0 left-0 right-0 z-20 flex items-center gap-3 px-4 lg:px-6 pt-4 pb-3 pointer-events-none [&>*]:pointer-events-auto">
        <div className="min-w-0 flex-1 glass-map rounded-2xl px-4 py-2">
          <div className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">Piratino</div>
          <h1 className="text-xl font-semibold">Lieferkarte</h1>
        </div>
        <div className="hidden sm:flex items-center gap-4 text-xs glass-map rounded-2xl px-4 py-3">
          <Legend color="bg-amber-500" label={`Zu erledigen (${todoOrders.length})`} />
          <Legend color="bg-sky-400" label={`Unterwegs (${enrouteOrders.length})`} />
          <Legend color="bg-emerald-400" label={`Kuriere (${courierLocations.length})`} />
        </div>

        <button
          onClick={() => {
            resetAll();
            setMode("delivery");
            setShowWizard(true);
          }}
          className="rounded-2xl px-4 py-3 text-sm font-semibold bg-gradient-to-br from-accent to-neutral-300 text-accent-foreground flex items-center gap-2 active:scale-95 transition-transform"
        >
          <Plus className="w-4 h-4" /> Neue Bestellung
        </button>
        <button
          onClick={() => setShowTakeawayList(true)}
          className="rounded-2xl px-4 py-3 text-sm font-semibold glass-map flex items-center gap-2 active:scale-95 transition-transform"
        >
          <ShoppingBag className="w-4 h-4" /> Takeaway
        </button>


      </header>

      <div className="absolute inset-0 z-10 pointer-events-none px-4 lg:px-6 pt-24 pb-4 flex justify-end">
        {/* Listen als Overlay über der Karte */}
        <div className="pointer-events-auto w-full sm:max-w-[380px] min-h-0 max-h-full overflow-y-auto space-y-4 pb-24 lg:pb-0">

          <OrderGroup
            title="Zu erledigen"
            dot="bg-amber-500"
            orders={todoOrders}
            couriers={couriers}
            onAssign={(orderId, courierId) => assignCourier.mutate({ orderId, courierId })}
          />
          <OrderGroup
            title="Unterwegs"
            dot="bg-sky-400"
            orders={enrouteOrders}
            couriers={couriers}
            routeInfo={routeInfo}
            onAssign={(orderId, courierId) => assignCourier.mutate({ orderId, courierId })}
          />
          <section className="glass-map rounded-3xl p-4">
            <h2 className="font-semibold mb-3 text-sm">Kuriere</h2>
            {courierLocations.length === 0 ? (
              <div className="text-xs text-muted-foreground">
                Noch keine Standorte. Kuriere müssen die Kurier-Seite offen haben und den Standort freigeben.
              </div>
            ) : (
              <div className="space-y-2">
                {courierLocations.map((l: any) => {
                  const load = enrouteOrders.filter((o) => o.courier_id === l.member_id);
                  return (
                    <div key={l.member_id} className="glass rounded-xl px-3 py-2 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium flex items-center gap-1.5">
                          <Bike className="w-3.5 h-3.5 text-emerald-400" />
                          {l.team_members?.name ?? "Kurier"}
                        </span>
                        <span className="text-[10px] text-muted-foreground">
                          {new Date(l.updated_at).toLocaleTimeString("de-CH", {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {load.length === 0
                          ? "Keine aktive Lieferung"
                          : load.map((o: any) => o.delivery_address ?? "Lieferung").join(" · ")}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="glass-map rounded-3xl p-4">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-sm">Heute erledigt</h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {doneOrders.length} · CHF {doneOrders.reduce((s, o) => s + Number(o.total || 0), 0).toFixed(2)}
              </span>
            </div>
            {doneOrders.length === 0 ? (
              <div className="text-xs text-muted-foreground">Heute noch nichts geliefert.</div>
            ) : (
              <div className="space-y-2">
                {doneOrders.map((o: any) => (
                  <div key={o.id} className="glass rounded-xl px-3 py-2 text-sm flex items-center justify-between gap-2">
                     <div className="min-w-0">
                       <div className="truncate">{o.order_number != null ? `#${o.order_number} · ` : ""}{o.delivery_address ?? "Lieferung"}</div>
                       <div className="text-xs text-muted-foreground">
                         {etaLabel(o.opened_at)}
                         {o.courier_name ? ` · ${o.courier_name}` : ""}
                       </div>
                    </div>
                    <span className="tabular-nums font-semibold shrink-0">CHF {Number(o.total).toFixed(2)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Mobile: neue Bestellung unten */}
      <button
        onClick={() => {
          resetAll();
          setShowWizard(true);
        }}
        className="lg:hidden fixed bottom-20 right-4 z-30 rounded-full px-5 py-4 shadow-2xl bg-gradient-to-br from-accent to-neutral-300 text-accent-foreground font-semibold flex items-center gap-2"
      >
        <Plus className="w-4 h-4" /> Bestellung
      </button>

      {/* Takeaway-Übersicht */}
      <AnimatePresence>
        {showTakeawayList && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-40 bg-background/90 backdrop-blur-md overflow-y-auto"
          >
            <div className="max-w-2xl mx-auto p-4 pt-6 pb-28">
              <div className="flex items-center gap-3 mb-4">
                <div className="flex-1 min-w-0">
                  <div className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">Piratino</div>
                  <h1 className="text-xl font-semibold flex items-center gap-2">
                    <ShoppingBag className="w-5 h-5 text-accent" /> Takeaway
                  </h1>
                </div>
                <button
                  onClick={() => {
                    resetAll();
                    setMode("takeaway");
                    setShowTakeawayList(false);
                    setShowWizard(true);
                  }}
                  className="rounded-2xl px-4 py-3 text-sm font-semibold bg-gradient-to-br from-accent to-neutral-300 text-accent-foreground flex items-center gap-2"
                >
                  <Plus className="w-4 h-4" /> Neue Bestellung
                </button>
                <button
                  onClick={() => setShowTakeawayList(false)}
                  className="w-11 h-11 rounded-xl glass flex items-center justify-center"
                  aria-label="Schliessen"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {(() => {
                const open = takeawayOrders.filter((o) => o.status === "open");
                const done = takeawayOrders.filter((o) => o.status !== "open");
                const Card = ({ o, openState }: { o: any; openState: boolean }) => (
                  <div key={o.id} className="glass rounded-2xl px-4 py-3 flex items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium truncate">
                        {o.contact_name || "Takeaway"}
                        {o.contact_phone ? ` · ${o.contact_phone}` : ""}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {new Date(o.opened_at).toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit" })}
                        {o.delivery_note ? ` · ${o.delivery_note}` : ""}
                      </div>
                    </div>
                    <span className="tabular-nums font-semibold shrink-0">CHF {Number(o.total).toFixed(2)}</span>
                    {openState ? (
                      <button
                        onClick={() => setPayingTakeaway(o)}
                        className="shrink-0 rounded-xl px-3 py-2 text-xs font-semibold bg-accent/20 text-accent hover:bg-accent/30"
                      >
                        Abschliessen
                      </button>
                    ) : (
                      <span className="shrink-0 text-xs text-emerald-400">Bezahlt</span>
                    )}
                  </div>
                );
                return (
                  <div className="space-y-6">
                    <section>
                      <h2 className="text-sm font-semibold mb-2">Offen ({open.length})</h2>
                      {open.length === 0 ? (
                        <div className="text-xs text-muted-foreground">Keine offenen Takeaway-Bestellungen.</div>
                      ) : (
                        <div className="space-y-2">
                          {open.map((o) => (
                            <Card key={o.id} o={o} openState />
                          ))}
                        </div>
                      )}
                    </section>
                    <section>
                      <h2 className="text-sm font-semibold mb-2">Heute abgeschlossen ({done.length})</h2>
                      {done.length === 0 ? (
                        <div className="text-xs text-muted-foreground">Noch nichts abgeschlossen.</div>
                      ) : (
                        <div className="space-y-2">
                          {done.map((o) => (
                            <Card key={o.id} o={o} openState={false} />
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                );
              })()}
            </div>

            {payingTakeaway && (
              <div
                className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
                onClick={() => !payTakeaway.isPending && setPayingTakeaway(null)}
              >
                <div className="glass-strong rounded-3xl p-6 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
                  <div className="text-center mb-5">
                    <div className="text-xs uppercase tracking-wider text-muted-foreground">
                      {payingTakeaway.contact_name || "Takeaway"}
                    </div>
                    <div className="text-3xl font-semibold tabular-nums mt-1">
                      CHF {Number(payingTakeaway.total).toFixed(2)}
                    </div>
                    <div className="text-xs text-muted-foreground mt-2">Womit wurde bezahlt?</div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      disabled={payTakeaway.isPending}
                      onClick={() => payTakeaway.mutate({ order: payingTakeaway, method: "cash" })}
                      className="rounded-2xl py-5 glass flex flex-col items-center gap-1.5 text-sm font-medium disabled:opacity-40"
                    >
                      {payTakeaway.isPending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Banknote className="w-5 h-5" />}
                      Bar
                    </button>
                    <button
                      disabled={payTakeaway.isPending}
                      onClick={() => payTakeaway.mutate({ order: payingTakeaway, method: "card_terminal" })}
                      className="rounded-2xl py-5 glass flex flex-col items-center gap-1.5 text-sm font-medium disabled:opacity-40"
                    >
                      {payTakeaway.isPending ? <Loader2 className="w-5 h-5 animate-spin" /> : <CreditCard className="w-5 h-5" />}
                      Karte
                    </button>
                  </div>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Wizard als Overlay */}

      <AnimatePresence>
        {showWizard && (
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 24 }}
            className="fixed inset-0 z-40 bg-background/95 backdrop-blur-md"
          >
            <button
              onClick={() => setShowWizard(false)}
              className="absolute top-4 right-4 z-50 w-11 h-11 rounded-xl glass flex items-center justify-center"
              aria-label="Schliessen"
            >
              <X className="w-5 h-5" />
            </button>
            {wizard}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5 glass rounded-full px-2.5 py-1 text-xs">
      <span className={`w-2.5 h-2.5 rounded-full ${color}`} />
      {label}
    </span>
  );
}

function OrderGroup({
  title,
  dot,
  orders,
  couriers,
  routeInfo = {},
  onAssign,
}: {
  title: string;
  dot: string;
  orders: any[];
  couriers: any[];
  routeInfo?: Record<string, { km: number; minutes: number }>;
  onAssign: (orderId: string, courierId: string | null) => void;
}) {
  return (
    <section className="glass-strong rounded-3xl p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className={`w-2.5 h-2.5 rounded-full ${dot}`} />
        <h2 className="font-semibold text-sm">
          {title} ({orders.length})
        </h2>
      </div>
      {orders.length === 0 ? (
        <div className="text-xs text-muted-foreground">Nichts vorhanden.</div>
      ) : (
        <div className="space-y-2">
          {orders.map((o) => (
            <div key={o.id} className="glass rounded-xl px-3 py-2 space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                 <div className="text-sm min-w-0">
                    <div className="truncate">{o.order_number != null ? `#${o.order_number} · ` : ""}{o.delivery_address ?? "Lieferung"}</div>
                   <div className="text-xs text-muted-foreground">{etaLabel(o.opened_at)}</div>
                   {o.delivery_note && (
                     <div className="text-xs text-muted-foreground truncate">{o.delivery_note}</div>
                   )}
                  {o.customers && o.customers.lat == null && (
                    <div className="text-[10px] text-amber-400 flex items-center gap-1">
                      <MapPinIcon className="w-3 h-3" /> Adresse nicht auf Karte
                    </div>
                  )}
                  {routeInfo[o.id] && (
                    <div className="text-[11px] text-sky-300 flex items-center gap-1 mt-0.5 tabular-nums">
                      <Bike className="w-3 h-3" /> noch {routeInfo[o.id].km.toFixed(1)} km · ca.{" "}
                      {routeInfo[o.id].minutes} Min.
                    </div>
                  )}
                </div>

                <span className="text-sm font-semibold tabular-nums shrink-0">
                  CHF {Number(o.total).toFixed(2)}
                </span>
              </div>
              <select
                value={o.courier_id ?? ""}
                onChange={(e) => onAssign(o.id, e.target.value || null)}
                className="glass rounded-lg px-2 py-1.5 text-xs bg-transparent outline-none w-full"
              >
                <option value="">Kurier zuweisen…</option>
                {couriers.map((c: any) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}


function DeliveryReceiptOverlay({ receipt, onClose }: { receipt: DeliveryReceipt; onClose: () => void }) {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const courierUrl = `${origin}/kurier/${receipt.orderId}`;
  const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&margin=6&data=${encodeURIComponent(
    courierUrl,
  )}`;

  // Ohne Print-Agent (kein Direktdruck möglich): Browser-Druckdialog öffnen.
  useEffect(() => {
    if (isDesktopApp()) return;
    if (!isAutoPrintEnabled()) return;
    const t = setTimeout(() => window.print(), 600);
    return () => clearTimeout(t);
  }, []);



  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 print:bg-white print:p-0">
      <div className="w-full max-w-sm max-h-[92vh] overflow-y-auto rounded-3xl glass-strong p-6 print:max-h-none print:rounded-none print:bg-white print:text-black">
        <div className="text-center">
          <div className="text-[10px] uppercase tracking-[0.25em] text-muted-foreground print:text-black">
            Piratino Lieferung
          </div>
          <h2 className="text-xl font-semibold mt-1">Lieferschein</h2>
          <div className="text-xs text-muted-foreground print:text-black">
            #{receipt.orderNumber ?? receipt.orderId.slice(0, 8).toUpperCase()} ·{" "}
            {new Date(receipt.createdAt).toLocaleString("de-CH", { dateStyle: "short", timeStyle: "short" })}
          </div>
        </div>

        <div className="mt-4 text-sm">
          <div className="font-semibold">{receipt.customerName}</div>
          <div className="mt-3 font-semibold">{receipt.address.split(", ")[0]}</div>
          <div className="mt-3 font-semibold">{receipt.address.split(", ").slice(1).join(", ")}</div>
          {receipt.phone && <div className="text-muted-foreground print:text-black">Tel. {receipt.phone}</div>}
          {receipt.customerNote && (
            <div className="text-muted-foreground print:text-black">Kunde: {receipt.customerNote}</div>
          )}
          {receipt.note && <div className="text-accent print:text-black">Notiz: {receipt.note}</div>}
        </div>

        <div className="mt-4 border-t border-white/10 pt-3 space-y-1.5 text-sm">
          {receipt.items.map((i, idx) => (
            <div key={idx} className="flex gap-2">
              <span className="w-7 tabular-nums">{i.qty}×</span>
              <span className="flex-1 min-w-0">{i.name}</span>
              <span className="tabular-nums">{(i.qty * i.price).toFixed(2)}</span>
            </div>
          ))}
        </div>

        <div className="mt-3 border-t border-white/10 pt-3 flex items-center justify-between">
          <span className="text-sm text-muted-foreground print:text-black">Total</span>
          <span className="text-2xl font-semibold tabular-nums">CHF {receipt.total.toFixed(2)}</span>
        </div>
        <div className="text-xs text-center mt-1 text-muted-foreground print:text-black">
          {receipt.paid
            ? `Bezahlt (${receipt.payMethod === "cash" ? "Bar" : "Karte"})`
            : `Offen — beim Kunden kassieren${
                receipt.payMethod === "cash" ? " (Bar)" : receipt.payMethod === "card" ? " (Karte)" : ""
              }`}

        </div>

        <div className="mt-5 flex flex-col items-center">
          <img
            src={qrSrc}
            alt={`QR-Code zum Lieferauftrag ${receipt.orderId.slice(0, 8)}`}
            className="w-40 h-40 rounded-xl bg-white p-2"
          />
        </div>

        <div className="grid grid-cols-2 gap-2 mt-5 print:hidden">
          <button onClick={() => window.print()} className="rounded-xl py-3 glass text-sm">
            Drucken
          </button>
          <button onClick={onClose} className="rounded-xl py-3 bg-accent/20 text-accent text-sm font-medium">
            Fertig
          </button>
        </div>
      </div>
    </div>
  );
}

const SIDE_OPTIONS = (
  DELIVERY_MENU.find((c) => /beilag/i.test(c.category))?.items ?? []
)
  .map((i) => ({ id: i.id, name: i.name, price: i.price }))
  .sort((a, b) => a.name.localeCompare(b.name));

function MenuConfigDialog({
  item,
  basePrice,
  onClose,
  onConfirm,
}: {
  item: DeliveryMenuItem & { category: string };
  basePrice: number;
  onClose: () => void;
  onConfirm: (r: { note: string; extra: number; qty: number }) => void;
}) {
  const isLunchMenu = /mittagsmen/i.test(item.category);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const [extras, setExtras] = useState<Record<string, number>>({});
  const [note, setNote] = useState("");
  const [qty, setQty] = useState(1);
  const selectedMain = choices["Pizza wählen"] ?? choices["Pasta wählen"] ?? "";
  const groups = (item.modifierGroups ?? []).filter((g) =>
    !/nudelsorte/i.test(g.label) || (!!selectedMain && !/lasagne|cannelloni|tortellini|al forno/i.test(selectedMain)),
  );
  const complete = groups.every((g) => choices[g.label]);

  const selectedDish = isLunchMenu && selectedMain
    ? DELIVERY_MENU.flatMap((c) => c.items).find((p) =>
        p.name.replace(/^pizza\s+/i, "").replace(/\s*-\s*\d+\s*cm$/i, "").toLowerCase() ===
        selectedMain.replace(/^pizza\s+/i, "").replace(/\s*-\s*\d+\s*cm$/i, "").toLowerCase() && !!p.description,
      )
    : null;

  const ingredients = (selectedDish?.description ?? (isLunchMenu ? "" : item.description ?? ""))
    .split(/,|·/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1 && s.length < 30);

  const isPizza = isLunchMenu ? /pizza/i.test(item.name) && !!selectedMain : isPizzaItem(item.name, item.category);
  const toppingOptions = isPizza
    ? PIZZA_TOPPINGS.map((t) => ({ ...t, price: toppingPrice(t, selectedDish?.name ?? item.name, selectedDish ? "Pizza" : item.category) }))
    : [];

  const extraDelta =
    SIDE_OPTIONS.reduce((s, o) => s + (extras[o.id] ?? 0) * o.price, 0) +
    toppingOptions.reduce((s, t) => s + (extras[t.id] ?? 0) * t.price, 0);
  const unit = basePrice + extraDelta;

  const bump = (id: string, d: number) =>
    setExtras((prev) => {
      const next = Math.max(0, (prev[id] ?? 0) + d);
      const out = { ...prev };
      if (next === 0) delete out[id];
      else out[id] = next;
      return out;
    });

  const submit = () => {
    const parts = [
      ...groups.map((g) => `${g.label.replace(" wählen", "")}: ${choices[g.label]}`),
      ...removed.map((r) => `ohne ${r}`),
      ...toppingOptions
        .filter((t) => (extras[t.id] ?? 0) > 0)
        .map((t) => `+ ${t.name}${(extras[t.id] ?? 0) > 1 ? ` x${extras[t.id]}` : ""}`),
      ...SIDE_OPTIONS.filter((o) => (extras[o.id] ?? 0) > 0).map(
        (o) => `+ ${o.name}${(extras[o.id] ?? 0) > 1 ? ` x${extras[o.id]}` : ""}`,
      ),
      ...(note.trim() ? [note.trim()] : []),
    ];
    onConfirm({ note: parts.join(" · "), extra: +extraDelta.toFixed(2), qty });
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-6">
      <div className="glass-strong w-full sm:max-w-2xl rounded-t-3xl sm:rounded-3xl p-5 max-h-[88vh] flex flex-col">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div>
            <h3 className="text-lg font-semibold">{item.name}</h3>
            {item.description && <p className="text-xs text-muted-foreground mt-0.5">{item.description}</p>}
          </div>
          <span className="text-base font-semibold tabular-nums shrink-0">CHF {basePrice.toFixed(2)}</span>
        </div>

        <div className="flex-1 overflow-y-auto space-y-5 pr-1">
          {groups.map((g) => (
            <div key={g.label}>
              <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2">{g.label}</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {g.items.map((opt) => {
                  const active = choices[g.label] === opt.label;
                  return (
                    <button
                      key={opt.label}
                      onClick={() => setChoices((c) => ({ ...c, [g.label]: opt.label }))}
                      className={`rounded-xl px-3 py-2.5 text-xs text-left transition-colors ${
                        active
                          ? "bg-accent text-accent-foreground font-semibold"
                          : "glass hover:border-accent/40"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          {ingredients.length > 0 && (
            <div>
              <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2">
                Zutaten / Beilagen entfernen
              </div>
              <div className="flex flex-wrap gap-2">
                {ingredients.map((ing) => {
                  const active = removed.includes(ing);
                  return (
                    <button
                      key={ing}
                      onClick={() =>
                        setRemoved((prev) =>
                          prev.includes(ing) ? prev.filter((x) => x !== ing) : [...prev, ing],
                        )
                      }
                      className={`px-3 py-2 rounded-full text-xs font-medium border transition-colors ${
                        active
                          ? "bg-destructive/20 text-destructive border-destructive/50"
                          : "glass border-border/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      ohne {ing}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {toppingOptions.length > 0 && (
            <div>
              <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2">
                Pizzabeilagen hinzufügen
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {toppingOptions.map((t) => {
                  const n = extras[t.id] ?? 0;
                  return (
                    <div
                      key={t.id}
                      className={`flex items-center gap-2 rounded-xl px-2.5 py-2 border ${
                        n > 0 ? "bg-accent/10 border-accent/40" : "glass border-border/40"
                      }`}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="text-xs truncate">{t.name}</div>
                        <div className="text-[10px] text-muted-foreground tabular-nums">
                          +CHF {t.price.toFixed(2)}
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          onClick={() => bump(t.id, -1)}
                          className="w-7 h-7 rounded-md flex items-center justify-center active:bg-white/10"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <span className="w-4 text-center text-xs tabular-nums">{n}</span>
                        <button
                          onClick={() => bump(t.id, 1)}
                          className="w-7 h-7 rounded-md flex items-center justify-center active:bg-white/10"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {SIDE_OPTIONS.length > 0 && (
            <div>
              <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2">
                Saucen &amp; Beilagen hinzufügen
              </div>
              <div className="space-y-1.5">
                {SIDE_OPTIONS.map((o) => {
                  const n = extras[o.id] ?? 0;
                  return (
                    <div
                      key={o.id}
                      className={`flex items-center gap-3 rounded-xl px-3 py-2 border ${
                        n > 0 ? "bg-accent/10 border-accent/40" : "glass border-border/40"
                      }`}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="text-sm truncate">{o.name}</div>
                        <div className="text-[11px] text-muted-foreground tabular-nums">
                          +CHF {o.price.toFixed(2)}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 glass rounded-lg p-0.5 shrink-0">
                        <button
                          onClick={() => bump(o.id, -1)}
                          className="w-8 h-8 rounded-md flex items-center justify-center active:bg-white/10"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <span className="w-6 text-center text-sm tabular-nums">{n}</span>
                        <button
                          onClick={() => bump(o.id, 1)}
                          className="w-8 h-8 rounded-md flex items-center justify-center active:bg-white/10"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2">
              Notiz an die Küche
            </div>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              placeholder="z.B. gut durchgebacken, Allergie…"
              className="w-full glass rounded-xl p-3 text-sm bg-transparent outline-none resize-none placeholder:text-muted-foreground"
            />
          </div>
        </div>

        <div className="flex gap-2 pt-4 items-center">
          <div className="flex items-center gap-1 glass rounded-2xl p-1 shrink-0">
            <button
              onClick={() => setQty((q) => Math.max(1, q - 1))}
              className="w-9 h-9 rounded-lg flex items-center justify-center active:bg-white/10"
            >
              <Minus className="w-4 h-4" />
            </button>
            <span className="w-7 text-center text-sm font-semibold tabular-nums">{qty}</span>
            <button
              onClick={() => setQty((q) => q + 1)}
              className="w-9 h-9 rounded-lg flex items-center justify-center active:bg-white/10"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
          <button onClick={onClose} className="glass rounded-2xl px-4 py-3 text-sm flex-1">
            Abbrechen
          </button>
          <button
            disabled={!complete}
            onClick={submit}
            className="rounded-2xl px-4 py-3 text-sm font-semibold flex-[2] bg-gradient-to-br from-accent to-neutral-300 text-accent-foreground disabled:opacity-40"
          >
            Hinzufügen · CHF {(unit * qty).toFixed(2)}
          </button>
        </div>
      </div>
    </div>
  );
}

