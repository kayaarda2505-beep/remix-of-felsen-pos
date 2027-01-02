import type { ReceiptPayload, PrinterConfig } from "./printer-bridge";
import { printReceipt, getAgentPrinters } from "./printer-bridge";
import { supabase } from "@/integrations/supabase/client";
import { DELIVERY_ITEMS } from "./delivery-menu";
import { formatScheduledTime } from "./scheduled-time";

export type ReceiptItem = {
  product_name: string;
  qty: number;
  unit_price: number;
  category?: string | null;
  description?: string | null;
  modifiers?: string[];
  note?: string | null;
};

// ---------------------------------------------------------------------------
// Stations-Routing
// ---------------------------------------------------------------------------

const BAR_CATS = new Set([
  "Signatures", "Spritz", "Cocktails", "Bier", "Wein",
  "Shots", "Spirituosen", "Softdrinks", "Mocktails", "Homemades", "Café",
  "Salate",
]);

export function routeForCategory(cat?: string | null): "bar" | "kueche" {
  if (cat && BAR_CATS.has(cat)) return "bar";
  return "kueche";
}

/** Feinere Zuordnung für den Küchen-/Bar-Bildschirm inkl. eigener Pizzastation. */
export function routeForItem(cat?: string | null, name?: string | null): "bar" | "kueche" | "pizza" {
  const c = (cat ?? "").toLowerCase();
  const n = (name ?? "").toLowerCase();
  if (c.includes("mittagsmen") && n.includes("pasta")) return "kueche";
  if (c.includes("pizza") || n.includes("pizza") || n.includes("calzone")) return "pizza";
  if (routeForCategory(cat) === "bar") return "bar";
  return "kueche";
}


export function splitByStation(items: ReceiptItem[]) {
  const bar: ReceiptItem[] = [];
  const kueche: ReceiptItem[] = [];
  const pizza: ReceiptItem[] = [];
  for (const it of items) {
    if (/mittagsmen/i.test(it.category ?? "") || /mittagsmen/i.test(it.product_name)) {
      const mods = it.modifiers ?? [];
      const drink = mods.find((m) => /(cola|fanta|sprite|rivella|eistee|ice tea|mineral|wasser|bier|apfelschorle|orangensaft|saft|red bull|schweppes|getränk)/i.test(m));
      const dressing = mods.find((m) => /(french|italien|balsamico|dressing|sosse|soße)/i.test(m));
      const mainMods = mods.filter((m) => m !== drink && m !== dressing);
      const station = routeForItem(it.category, it.product_name);
      (station === "pizza" ? pizza : kueche).push({ ...it, modifiers: mainMods });
      bar.push({ ...it, product_name: drink ? `Menüsalat + ${drink}` : "Menüsalat", category: "Salate", description: null, modifiers: dressing ? [dressing] : [] });
      continue;
    }
    const station = routeForItem(it.category, it.product_name);
    (station === "bar" ? bar : station === "pizza" ? pizza : kueche).push(it);
  }
  return { bar, kueche, pizza };
}

const pizzaName = (item: ReceiptItem) => {
  if (/mittagsmen/i.test(item.category ?? "") || /mittagsmen/i.test(item.product_name)) {
    const chosen = item.modifiers?.find((m) => /pizza|calzone/i.test(m));
    return chosen?.replace(/\s*\(\+CHF[^)]*\)\s*$/i, "").trim() ?? item.product_name;
  }
  return item.product_name;
};

function isPizza(item: ReceiptItem) {
  return routeForItem(item.category, item.product_name) === "pizza";
}

function normalizePizzaName(name: string) {
  return name.toLocaleLowerCase("de-CH").replace(/^pizza\s+/, "").replace(/\s*-\s*\d+\s*cm\s*$/, "").trim();
}

/** Use the menu's ingredients, not recipe stock entries; retain the ordered changes separately. */
async function withPizzaIngredients(items: ReceiptItem[]): Promise<ReceiptItem[]> {
  if (!items.some(isPizza)) return items;
  const { data } = await supabase.from("products").select("name, description, category").eq("active", true);
  const descriptions = [...(data ?? []), ...DELIVERY_ITEMS].filter((p) => p.description);
  return items.map((item) => {
    if (!isPizza(item)) return item;
    const name = pizzaName(item);
    const match = descriptions.find((p) => p.name.toLocaleLowerCase("de-CH") === name.toLocaleLowerCase("de-CH"))
      ?? descriptions.find((p) => normalizePizzaName(p.name) === normalizePizzaName(name));
    return { ...item, description: match?.description ?? item.description };
  });
}

function pizzaDetailLines(item: ReceiptItem): string[] {
  if (!isPizza(item)) return [];
  const removed = (item.modifiers ?? [])
    .filter((m) => /^ohne\s+/i.test(m))
    .map((m) => m.replace(/^ohne\s+/i, "").trim().toLocaleLowerCase("de-CH"));
  const ingredients = (item.description ?? "").split(/,|·|\s+und\s+/i).map((s) => s.trim()).filter(Boolean)
    .filter((s) => !removed.includes(s.toLocaleLowerCase("de-CH")));
  return ingredients.length ? [`Zutaten: ${ingredients.join(", ")}`] : [];
}

// ---------------------------------------------------------------------------
// Formatierung – 42 Spalten passen 1:1 auf 80mm Bons (TM-T20III, Font A)
// ---------------------------------------------------------------------------

const COLS = 42;

function fmt(n: number) {
  return n.toFixed(2);
}

function nowStr() {
  return new Date().toLocaleString("de-CH", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}

function shortId() {
  // 6-stelliger Bon-Identifier, reicht für tägliches Auseinanderhalten
  return Math.floor(Math.random() * 1_000_000).toString().padStart(6, "0");
}

// ---------------------------------------------------------------------------
// Einstellungen aus app_settings (gecached pro Session)
// ---------------------------------------------------------------------------

export type ReceiptSettings = {
  businessName: string;
  currency: string;
  vatRate: number;          // Schweiz Standard: 8.1
  vatIncluded: boolean;     // Preise inkl. MWST? (Gastronomie: ja)
};

const DEFAULT_SETTINGS: ReceiptSettings = {
  businessName: "Piratino",
  currency: "CHF",
  vatRate: 8.1,
  vatIncluded: true,
};

// Abholung (Take Away) wird mit dem reduzierten Schweizer Satz besteuert.
export const TAKEAWAY_VAT_RATE = 2.6;

let cached: ReceiptSettings | null = null;
let cacheAt = 0;

export async function loadReceiptSettings(): Promise<ReceiptSettings> {
  if (cached && Date.now() - cacheAt < 60_000) return cached;
  try {
    const { data } = await supabase
      .from("app_settings")
      .select("business_name, currency, region")
      .eq("id", 1)
      .maybeSingle();
    const region = (data?.region ?? "CH").toUpperCase();
    const vatRate =
      region === "CH" ? 8.1 :
      region === "DE" ? 19 :
      region === "AT" ? 20 :
      region === "FR" ? 20 :
      region === "IT" ? 22 :
      0;
    cached = {
      businessName: data?.business_name ?? DEFAULT_SETTINGS.businessName,
      currency: data?.currency ?? DEFAULT_SETTINGS.currency,
      vatRate,
      vatIncluded: true,
    };
    cacheAt = Date.now();
    return cached;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function clearReceiptSettingsCache() {
  cached = null;
}

// ---------------------------------------------------------------------------
// Stations-Bon (Bar / Küche / Pizza)
// ---------------------------------------------------------------------------

export function buildStationTicket(opts: {
  station: "bar" | "kueche" | "pizza";
  tableName: string;
  items: ReceiptItem[];
  orderType?: string;
  operatorName?: string | null;
  orderNo?: string;
  otherStation?: "kueche" | "pizza";
}): ReceiptPayload {
  const lines: ReceiptPayload["lines"] = [];

  const title = opts.station === "bar" ? "*** Barbon ***" : opts.station === "pizza" ? "*** Pizzabon ***" : "*** Küchenbon ***";
  // The sample ticket has a quiet top margin, compact metadata and generous room after the last item.
  lines.push({ text: "" });
  lines.push({ text: title, align: "center", bold: true, size: "double-h" });
  lines.push({ text: "" });
  lines.push({ text: `Tisch:  ${opts.tableName}`, size: "double-h" });
  if (opts.orderType) lines.push({ text: `  ${opts.orderType}`, size: "double-h" });
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  lines.push({ text: `Datum/Zeit: ${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} / ${p(d.getHours())}:${p(d.getMinutes())}` });
  if (opts.operatorName) lines.push({ text: `Benutzer: ${opts.operatorName}` });
  if (opts.otherStation) lines.push({ text: `Tisch hat auch ${opts.otherStation === "kueche" ? "Küche" : "Pizza"} bestellt`, bold: true });
  lines.push({ separator: true });

  opts.items.forEach((it) => {
    lines.push({ text: `${it.qty}  ${it.product_name}`, bold: true, size: "double-h" });
    const details = pizzaDetailLines(it);
    for (const detail of details) lines.push({ text: detail });
    if (it.modifiers?.length) {
      for (const m of it.modifiers) lines.push({ text: `${/^[+\-]/.test(m) ? "" : /^ohne\s/i.test(m) ? "- " : "+ "}${m}`, bold: true });
    }
    if (it.note) lines.push({ text: `! ${it.note}`, bold: true });
    lines.push({ text: (it.unit_price * it.qty).toFixed(2), align: "right" });
    if (it !== opts.items[opts.items.length - 1]) lines.push({ text: "" });
  });
  lines.push({ text: "" });

  return {
    lines,
    cut: true,
  };
}

// ---------------------------------------------------------------------------
// Rechnung / Zwischenrechnung
// ---------------------------------------------------------------------------

const isLunchMenuItem = (it: { product_name: string; category?: string | null }) =>
  /mittagsmen/i.test(it.category ?? "") || /mittagsmen/i.test(it.product_name);

const cleanMod = (m: string) =>
  m.replace(/\s*\(\+?CHF[^)]*\)\s*/gi, " ").replace(/\s*-\s*\d+\s*cm\b/gi, "").replace(/\s+/g, " ").trim();

/**
 * Darstellung einer Position auf der Kundenquittung: keine Zutatenliste,
 * nur bestellte Änderungen und Notizen. Mittagsmenüs kurz: „Menü Pizza“,
 * darunter Gericht, Sosse und Getränk je eine Zeile.
 */
export function billItemView(it: Pick<ReceiptItem, "product_name" | "category" | "modifiers" | "note">): {
  name: string;
  details: string[];
  note: string | null;
} {
  const mods = (it.modifiers ?? []).map(cleanMod).filter(Boolean);
  const note = it.note?.trim() || null;
  const norm = (x: string) => x.toLocaleLowerCase("de-CH").replace(/[^a-zäöüéèà0-9]+/g, "");
  if (isLunchMenuItem(it)) {
    const name = it.product_name.replace(/^mittagsmen(ü|u)\s*/i, "Menü ").trim() || "Menü";
    return { name, details: mods, note: note && !mods.some((m) => norm(m) === norm(note)) ? note : null };
  }
  const details = mods.length ? [mods.map((m) => (/^[+\-]/.test(m) ? m : `+ ${m}`)).join(", ")] : [];
  // Website sendet Änderungen oft zusätzlich als Notiz → nicht doppelt drucken
  const modsKey = norm(mods.join(""));
  const dup = note && modsKey && norm(note.replace(/·/g, "")) === modsKey;
  return { name: it.product_name, details, note: dup ? null : note };
}

export function buildBill(opts: {
  tableName: string;
  items: ReceiptItem[];
  total: number;             // Bruttobetrag inkl. Trinkgeld
  subtotal?: number;         // Wenn nicht gesetzt, aus items berechnet
  tip?: number;
  interim?: boolean;
  paymentMethod?: string | null;
  settings?: ReceiptSettings;
  vatRate?: number;          // überschreibt s.vatRate, z.B. 2.6 bei Abholung
  orderNo?: string;
  title?: string;            // z.B. "LIEFERSCHEIN"
  qrUrl?: string;            // eigener QR-Code (statt Google-Bewertung)
  footerNote?: string;
  deliveryRecipient?: { name: string; street: string; postal: string; phone?: string | null; note?: string | null };
  note?: string | null;
  compact?: boolean;
  scheduledFor?: string | null;
}): ReceiptPayload {
  const s = opts.settings ?? DEFAULT_SETTINGS;
  const vatRate = opts.vatRate ?? s.vatRate;
  const cur = s.currency;
  const lines: ReceiptPayload["lines"] = [];

  // Kopf
  lines.push({ logo: true });
  lines.push({ text: s.businessName, align: "center", bold: true, size: "double-h" });
  lines.push({ text: "Badenerstrasse 696", align: "center", bold: true });
  lines.push({ text: "8048 Altstetten", align: "center", bold: true });

  if (!opts.compact) lines.push({ text: "", align: "center" });
  lines.push({
    text: opts.title ?? (opts.interim ? "ZWISCHENRECHNUNG" : "RECHNUNG"),
    align: "center",
    bold: true,
  });
  if (!opts.compact) lines.push({ text: "", align: "center" });
  if (opts.scheduledFor?.trim()) {
    lines.push({ text: `GEPLANT: ${formatScheduledTime(opts.scheduledFor)}`, align: "center", bold: true, size: "double-h" });
  }
  if (opts.deliveryRecipient) {
    const recipient = opts.deliveryRecipient;
    // Adresse kompakt: Name, Strasse, PLZ/Ort direkt untereinander
    lines.push({ text: recipient.name, bold: true });
    lines.push({ text: recipient.street, bold: true });
    lines.push({ text: recipient.postal, bold: true });
    if (recipient.phone) lines.push({ text: `Tel. ${recipient.phone}` });
    if (recipient.note) lines.push({ text: `Notiz: ${recipient.note}`, bold: true });
  } else if (opts.note) {
    lines.push({ text: `Notiz: ${opts.note}`, bold: true });
    if (!opts.compact) lines.push({ text: "" });
  }
  lines.push({ cols: ["Tisch", opts.tableName] });
  lines.push({ cols: ["Datum", nowStr()] });
  lines.push({ cols: ["Bon-Nr.", opts.orderNo ?? shortId()] });
  lines.push({ separator: true });


  // Spaltenkopf
  lines.push({ cols: ["Artikel", "Betrag"], bold: true });
  lines.push({ separator: true });

  // Positionen
  const subtotal =
    opts.subtotal ?? opts.items.reduce((sum, it) => sum + it.unit_price * it.qty, 0);

  for (const it of opts.items) {
    const lineTotal = it.unit_price * it.qty;
    const view = billItemView(it);
    const name = `${it.qty}x ${view.name}`;
    // Wenn Name + Betrag in eine Zeile passen → cols, sonst zweizeilig
    const right = `${cur} ${fmt(lineTotal)}`;
    if (name.length + right.length + 1 <= COLS) {
      lines.push({ cols: [name, right] });
    } else {
      lines.push({ text: name });
      lines.push({ cols: ["", right] });
    }
    if (it.qty > 1) {
      lines.push({ text: `   à ${cur} ${fmt(it.unit_price)}` });
    }
    // Extra-Zutaten (+ ...) immer fett; Menü-Auswahl (Gericht/Sosse/Getränk) normal
    for (const d of view.details) lines.push({ text: `   ${d}`, bold: /^\s*\+/.test(d) || !isLunchMenuItem(it) });
    if (view.note) lines.push({ text: `   Notiz: ${view.note}`, bold: true });
  }

  lines.push({ separator: true });

  // Summen
  const tip = opts.tip ?? Math.max(0, opts.total - subtotal);
  lines.push({ cols: ["Zwischensumme", `${cur} ${fmt(subtotal)}`] });
  lines.push({ separator: true });
  lines.push({
    cols: ["TOTAL", `${cur} ${fmt(opts.total)}`],
    bold: true,
    size: "double-h",
  });
  if (tip > 0) {
    lines.push({ cols: ["davon Trinkgeld", `${cur} ${fmt(tip)}`], bold: true });
  }

  // MWST-Aufschlüsselung (inkl.)
  if (vatRate > 0 && s.vatIncluded) {
    const net = opts.total / (1 + vatRate / 100);
    const vat = opts.total - net;
    if (!opts.compact) lines.push({ text: "" });
    lines.push({ cols: [`MWST inkl. ${vatRate.toFixed(1)}%`, `${cur} ${fmt(vat)}`] });
    lines.push({ cols: ["Netto", `${cur} ${fmt(net)}`] });
  }

  // Zahlung
  if (opts.paymentMethod && !opts.interim) {
    lines.push({ separator: true });
    lines.push({ text: "BEZAHLT", align: "center", bold: true });
    lines.push({ cols: ["Zahlart", opts.paymentMethod], bold: true });
    lines.push({ cols: ["Bezahlter Betrag", `${cur} ${fmt(opts.total)}`], bold: true });
    lines.push({ cols: ["Warenwert", `${cur} ${fmt(subtotal)}`] });
    lines.push({ cols: ["Trinkgeld", `${cur} ${fmt(tip)}`] });
    lines.push({ cols: ["Bezahlt um", nowStr()] });
  } else if (opts.paymentMethod) {
    lines.push({ separator: true });
    lines.push({ cols: ["Zahlart", opts.paymentMethod] });
  }

  // Fuss
  lines.push({ separator: true });
  lines.push({
    text:
      opts.footerNote ??
      (opts.interim ? "Noch nicht bezahlt" : "Vielen Dank für Ihren Besuch!"),
    align: "center",
    bold: !opts.interim,
  });

  // QR-Code: eigener Link oder Google-Bewertung auf finaler Rechnung
  if (opts.qrUrl) {
    if (!opts.compact) lines.push({ text: "" });
    lines.push({ qr: opts.qrUrl, size: 7 });
    if (!opts.compact) lines.push({ text: "" });
  } else if (!opts.interim) {
    lines.push({ text: "" });
    lines.push({ text: "Bitte bewerten Sie uns auf Google", align: "center", bold: true });
    lines.push({ text: "" });
    lines.push({ qr: "https://share.google/r7ny129TOY9jlwj6E", size: 6 });
    lines.push({ text: "" });
  }

  if (!opts.compact) lines.push({ text: "", align: "center" });
  lines.push({ text: s.businessName, align: "center" });

  return { lines, cut: true };
}

// ---------------------------------------------------------------------------
// High-Level Drucker
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Karten-Beleg (SumUp Terminal)
// ---------------------------------------------------------------------------

export type CardReceiptInfo = {
  transactionId?: string;
  transactionCode?: string;
  cardType?: string;
  cardLast4?: string;
  authCode?: string;
  entryMode?: string;
  amount: number;
  baseAmount?: number;
  tip?: number;
  currency?: string;
  timestamp?: string;
  merchantCode?: string;
  tableName?: string;
  title?: string;
};

export function buildCardReceipt(info: CardReceiptInfo, s: ReceiptSettings): ReceiptPayload {
  const cur = info.currency ?? s.currency;
  const lines: ReceiptPayload["lines"] = [];

  lines.push({ text: s.businessName, align: "center", bold: true, size: "double-h" });
  lines.push({ text: "Badenerstrasse 696", align: "center", bold: true });
  lines.push({ text: "8048 Altstetten", align: "center", bold: true });
  lines.push({ text: "" });
  lines.push({ text: "KARTEN-BELEG", align: "center", bold: true });
  lines.push({ text: info.title ?? "Händlerbeleg", align: "center" });
  lines.push({ separator: true });

  lines.push({ cols: ["Datum", info.timestamp ? new Date(info.timestamp).toLocaleString("de-CH") : nowStr()] });
  if (info.tableName) lines.push({ cols: ["Tisch", info.tableName] });
  if (info.merchantCode) lines.push({ cols: ["Händler", info.merchantCode] });
  if (info.transactionCode) lines.push({ cols: ["Beleg-Nr.", info.transactionCode] });
  if (info.transactionId) lines.push({ cols: ["Trans-ID", info.transactionId.slice(-12)] });
  if (info.cardType) lines.push({ cols: ["Karte", info.cardType] });
  if (info.cardLast4) lines.push({ cols: ["PAN", `**** ${info.cardLast4}`] });
  if (info.entryMode) lines.push({ cols: ["Eingabe", info.entryMode] });
  if (info.authCode) lines.push({ cols: ["Auth-Code", info.authCode] });

  lines.push({ separator: true });
  const tip = Number(info.tip ?? 0);
  if (tip > 0 && info.baseAmount) {
    lines.push({ cols: ["Rechnung", `${cur} ${fmt(info.baseAmount)}`] });
    lines.push({ cols: ["Trinkgeld", `${cur} ${fmt(tip)}`], bold: true });
    lines.push({ separator: true });
  }
  lines.push({
    cols: ["BETRAG", `${cur} ${fmt(info.amount)}`],
    bold: true,
    size: "double-h",
  });
  lines.push({ separator: true });
  lines.push({ text: "Zahlung genehmigt", align: "center", bold: true });
  lines.push({ text: "Vielen Dank!", align: "center" });
  lines.push({ text: "" });
  lines.push({ text: "Abgewickelt über SumUp", align: "center" });

  return { lines, cut: true };
}

export async function printCardReceipt(opts: {
  printers: PrinterConfig[];
  info: CardReceiptInfo;
}): Promise<string | null> {
  let billPrinter: PrinterConfig | undefined =
    opts.printers.find((p) => hasPrinterType(p, "rechnung")) ??
    opts.printers.find((p) => hasPrinterType(p, "bon"));
  if (!billPrinter && opts.printers.length) return "Kein Rechnungsdrucker konfiguriert";

  if (!billPrinter) {
    const r = await getAgentPrinters();
    const def = r.printers?.find((p) => p.isDefault) ?? r.printers?.[0];
    if (!def) return null; // kein Drucker → still überspringen, kein Fehler
    billPrinter = { id: "agent-default", name: def.name, type: "bon", ip_address: null, port: null };
  }

  const settings = await loadReceiptSettings();
  const r = await printReceipt(billPrinter, buildCardReceipt(opts.info, settings));
  return r.ok ? null : r.error ?? "Druckfehler";
}

/** Preparation-only bread: no product, payment or customer receipt is changed. */
export function planStationTickets(opts: {
  items: ReceiptItem[];
  isTableOrder?: boolean;
  orderedAt?: Date;
}) {
  const stations = splitByStation(opts.items);
  const hour = Number(new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", hour: "2-digit", hourCycle: "h23" }).formatToParts(opts.orderedAt ?? new Date()).find(part => part.type === "hour")?.value);
  if (opts.isTableOrder && hour >= 14 && stations.kueche.length) {
    stations.pizza.push({ product_name: "Pizzabrot", category: "Pizza", qty: 1, unit_price: 0 });
  }
  // Der Stationshinweis gilt nur für die aktuell gesendeten Positionen –
  // frühere Bestellrunden desselben Tisches lösen keinen Hinweis aus.
  return {
    stations,
    pizzaOtherStation: opts.isTableOrder && stations.kueche.length ? "kueche" as const : undefined,
    kitchenOtherStation: opts.isTableOrder && stations.pizza.length ? "pizza" as const : undefined,
  };
}

export async function printOrderToStations(opts: {
  printers: PrinterConfig[];
  tableName: string;
  items: ReceiptItem[];
  operatorName?: string | null;
  orderType?: string;
  orderNo?: string;
  isTableOrder?: boolean;
  orderedAt?: Date;
}): Promise<string[]> {
  const errors: string[] = [];
  const plan = planStationTickets({ ...opts, items: await withPizzaIngredients(opts.items) });
  const { bar, kueche, pizza } = plan.stations;

  const barPrinter = opts.printers.find((p) => hasPrinterType(p, "bar"));
  const kuechePrinter = opts.printers.find((p) => hasPrinterType(p, "kueche"));
  const pizzaPrinter = opts.printers.find((p) => hasPrinterType(p, "pizza"));
  const orderNo = opts.orderNo ?? shortId();

  for (const [station, items, printer] of [
    ["pizza", pizza, pizzaPrinter],
    ["kueche", kueche, kuechePrinter],
    ["bar", bar, barPrinter ?? kuechePrinter],
  ] as const) {
    if (!items.length) continue;
    const label = station === "pizza" ? "Pizza" : station === "kueche" ? "Küche" : "Bar";
    if (!printer) {
      errors.push(`${label}: Kein ${station === "bar" ? "Bar- oder Küchen-" : `${label}-`}Drucker konfiguriert`);
      continue;
    }
    const r = await printReceipt(printer, buildStationTicket({
      station, tableName: opts.tableName, items,
      orderType: opts.orderType, operatorName: opts.operatorName, orderNo,
      otherStation: station === "pizza" ? plan.pizzaOtherStation : station === "kueche" ? plan.kitchenOtherStation : undefined,
    }));
    if (!r.ok) errors.push(`${label}: ${r.error ?? "Druck fehlgeschlagen"}`);
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Beleg-Nachdruck (Reports): rekonstruiert exakt die Original-Quittung
// aus den gespeicherten Bestelldaten – gleicher Aufbau wie beim Erstdruck.
// ---------------------------------------------------------------------------

export type ReprintOrder = {
  id: string;
  table_id?: string | null;
  order_type?: string | null;
  contact_name?: string | null;
  contact_phone?: string | null;
  delivery_address?: string | null;
  delivery_note?: string | null;
  order_number?: number | null;
  opened_by_name?: string | null;
  payment_preference?: string | null;
  scheduled_for?: string | null;
  total?: number | null;
};

export type ReprintPayment = { method?: string | null; amount?: number | null; tip?: number | null };

export function receiptMethodLabel(m?: string | null): string {
  if (!m) return "";
  const v = m.toLowerCase();
  if (v === "cash" || v === "bar") return "Bar";
  if (v === "card" || v === "card_terminal" || v === "karte") return "Karte";
  if (v === "twint") return "TWINT";
  if (v === "stripe") return "Stripe";
  return m;
}

function parseDeliveryRecipient(order: ReprintOrder):
  | { name: string; street: string; postal: string; phone?: string | null; note?: string | null }
  | undefined {
  const addr = (order.delivery_address ?? "").trim();
  if (!addr || /^takeaway/i.test(addr)) return undefined;
  // Format: "Name · Strasse Nr, PLZ Ort · Telefon"
  const parts = addr.split(" · ").map((s) => s.trim());
  const name = order.contact_name?.trim() || parts[0] || "";
  const phone = order.contact_phone?.trim() || parts[2] || null;
  const addrPart = parts[1] ?? "";
  const commaIdx = addrPart.lastIndexOf(",");
  const street = commaIdx >= 0 ? addrPart.slice(0, commaIdx).trim() : addrPart;
  const postal = commaIdx >= 0 ? addrPart.slice(commaIdx + 1).trim() : "";
  if (!name && !street) return undefined;
  return { name, street, postal, phone, note: order.delivery_note ?? null };
}

/**
 * Baut die printBill-Optionen für den Nachdruck so, wie die Quittung
 * ursprünglich gedruckt wurde (Service, Theke, Takeaway, Lieferung/Website).
 */
export function buildReprintBillOpts(opts: {
  order: ReprintOrder;
  tableName?: string | null; // aufgelöster Tischname (dining_tables)
  items: ReceiptItem[];
  payments: ReprintPayment[];
}): Omit<Parameters<typeof printBill>[0], "printers"> {
  const { order, items, payments } = opts;
  const addr = (order.delivery_address ?? "").trim();
  const isTakeaway =
    order.order_type === "takeaway" || /^takeaway/i.test(addr);
  const isDelivery =
    !isTakeaway && (order.order_type === "delivery" || order.order_type === "website" || !!parseDeliveryRecipient(order));

  // Tisch-/Kanalname wie beim Originaldruck
  let tableName: string;
  if (opts.tableName) tableName = opts.tableName;
  else if (order.table_id) tableName = "Tisch";
  else if (isTakeaway)
    tableName = order.contact_name?.trim() ? `Takeaway · ${order.contact_name.trim()}` : "Takeaway";
  else if (isDelivery) tableName = "Lieferung";
  else tableName = order.opened_by_name?.trim() || "Theke";

  // Zahlungsart: echte Zahlung zuerst, sonst Zahlungswunsch (Website)
  const primaryMethod = payments[0]?.method ?? order.payment_preference ?? null;
  const paymentMethod = primaryMethod ? receiptMethodLabel(primaryMethod) : null;
  const tip = payments.reduce((s, p) => s + Number(p.tip ?? 0), 0);
  const paidSum = payments.reduce((s, p) => s + Number(p.amount ?? 0), 0);
  const total = paidSum > 0 ? paidSum : Number(order.total ?? 0);

  const orderNo = order.order_number != null ? String(order.order_number) : undefined;

  if (isDelivery) {
    // Original: LIEFERSCHEIN mit Empfänger, Kurier-QR und 2 Exemplaren
    return {
      tableName,
      items,
      total,
      tip: tip > 0 ? tip : undefined,
      paymentMethod,
      title: "LIEFERSCHEIN",
      deliveryRecipient: parseDeliveryRecipient(order),
      note: order.delivery_note ?? null,
      qrUrl: `${typeof window !== "undefined" ? window.location.origin : ""}/kurier/${order.id}`,
      copies: 2,
      orderNo,
      scheduledFor: order.scheduled_for ?? null,
      ...(payments.length === 0
        ? {
            interim: true,
            footerNote:
              order.payment_preference === "cash"
                ? "Offen — bar beim Kunden kassieren"
                : order.payment_preference === "card"
                  ? "Offen — mit Karte beim Kunden kassieren"
                  : order.payment_preference === "twint"
                    ? "Offen — mit TWINT beim Kunden kassieren"
                    : "Offen — beim Kunden kassieren",
          }
        : {}),
    };
  }

  // Service / Theke / Takeaway: bezahlte Kundenquittung wie an der Kasse
  return {
    tableName,
    items,
    total,
    tip: tip > 0 ? tip : undefined,
    paymentMethod,
    note: isTakeaway ? (order.delivery_note ?? null) : null,
    orderNo,
    scheduledFor: isTakeaway ? (order.scheduled_for ?? null) : null,
    ...(isTakeaway ? { vatRate: TAKEAWAY_VAT_RATE } : {}),
  };
}

export async function printBill(opts: {
  printers: PrinterConfig[];
  tableName: string;
  items: ReceiptItem[];
  total: number;
  subtotal?: number;
  tip?: number;
  interim?: boolean;
  paymentMethod?: string | null;
  title?: string;
  qrUrl?: string;
  footerNote?: string;
  deliveryRecipient?: { name: string; street: string; postal: string; phone?: string | null; note?: string | null };
  note?: string | null;
  compact?: boolean;
  scheduledFor?: string | null;
  copies?: number;
  orderNo?: string;
  vatRate?: number;
}): Promise<string | null> {
  let billPrinter: PrinterConfig | undefined =
    opts.printers.find((p) => hasPrinterType(p, "rechnung")) ??
    opts.printers.find((p) => hasPrinterType(p, "bon"));
  if (!billPrinter && opts.printers.length) return "Kein Rechnungsdrucker konfiguriert";

  // Fallback: kein Drucker in der DB konfiguriert → Standard-Windows-Drucker
  // vom Print-Agent verwenden, damit der Bon trotzdem rauskommt.
  if (!billPrinter) {
    const r = await getAgentPrinters();
    const def = r.printers?.find((p) => p.isDefault) ?? r.printers?.[0];
    if (!def) {
      return null; // kein Drucker → stillschweigend überspringen
    }
    billPrinter = { id: "agent-default", name: def.name, type: "bon", ip_address: null, port: null };
  }

  const settings = await loadReceiptSettings();
  const payload = buildBill({ ...opts, settings });
  for (let copy = 0; copy < (opts.copies ?? 1); copy++) {
    const r = await printReceipt(billPrinter, payload);
    if (!r.ok) return `${copy} von ${opts.copies ?? 1} Bons gedruckt: ${r.error ?? "Druckfehler"}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tagesumsatz / Z-Report
// ---------------------------------------------------------------------------

export type DailyReportData = {
  rangeLabel: string;            // "Heute · Mittwoch, 17.06.2026" o.ä.
  revenue: number;
  takeawayRevenue?: number;  // Umsatz mit reduziertem Satz (Abholung)
  tipTotal?: number;
  expenseTotal: number;
  feeTotal: number;
  profit: number;
  avgTicket: number;
  closedOrdersCount: number;
  byCategory: [string, number][];
  feesByMethod?: { label: string; sum: number; count: number; volume: number }[];
  expensesByCategory?: [string, number][];
};

export function buildDailyReport(d: DailyReportData, s: ReceiptSettings): ReceiptPayload {
  const cur = s.currency;
  const lines: ReceiptPayload["lines"] = [];

  lines.push({ logo: true });
  lines.push({ text: s.businessName, align: "center", bold: true, size: "double-h" });
  lines.push({ text: "Badenerstrasse 696", align: "center", bold: true });
  lines.push({ text: "8048 Altstetten", align: "center", bold: true });
  lines.push({ text: "" });
  lines.push({ text: "TAGESABSCHLUSS", align: "center", bold: true });
  lines.push({ text: d.rangeLabel, align: "center" });
  lines.push({ text: `Gedruckt: ${nowStr()}`, align: "center" });
  lines.push({ separator: true });

  // Kern-Kennzahlen
  lines.push({ cols: ["Umsatz brutto", `${cur} ${fmt(d.revenue)}`], bold: true });
  if (Number(d.tipTotal ?? 0) > 0) {
    lines.push({ cols: ["Trinkgeld", `${cur} ${fmt(Number(d.tipTotal ?? 0))}`], bold: true });
  }
  lines.push({ cols: ["Abschlüsse", String(d.closedOrdersCount)] });
  lines.push({ cols: ["Ø Bon", `${cur} ${fmt(d.avgTicket)}`] });
  lines.push({ separator: true });

  // Umsatz nach Kategorie
  if (d.byCategory.length > 0) {
    lines.push({ text: "Umsatz nach Kategorie", bold: true });
    for (const [cat, sum] of d.byCategory) {
      lines.push({ cols: [cat, `${cur} ${fmt(sum)}`] });
    }
    lines.push({ separator: true });
  }

  // Zahlungsgebühren
  if (d.feesByMethod && d.feesByMethod.length > 0) {
    lines.push({ text: "Zahlungsgebühren", bold: true });
    for (const f of d.feesByMethod) {
      lines.push({ cols: [`${f.label} (${f.count}x)`, `- ${cur} ${fmt(f.sum)}`] });
    }
    lines.push({ cols: ["Total Gebühren", `- ${cur} ${fmt(d.feeTotal)}`], bold: true });
    lines.push({ separator: true });
  }

  // Ausgaben
  if (d.expensesByCategory && d.expensesByCategory.length > 0) {
    lines.push({ text: "Ausgaben", bold: true });
    for (const [cat, sum] of d.expensesByCategory) {
      lines.push({ cols: [cat, `- ${cur} ${fmt(sum)}`] });
    }
    lines.push({ cols: ["Total Ausgaben", `- ${cur} ${fmt(d.expenseTotal)}`], bold: true });
    lines.push({ separator: true });
  }

  // Gewinn
  lines.push({
    cols: ["GEWINN", `${cur} ${fmt(d.profit)}`],
    bold: true,
    size: "double-h",
  });

  // MWST inkl. (auf Umsatz) – Take Away mit reduziertem Satz
  if (s.vatRate > 0 && s.vatIncluded && d.revenue > 0) {
    const takeaway = Math.min(Math.max(0, Number(d.takeawayRevenue ?? 0)), d.revenue);
    const normal = d.revenue - takeaway;
    let vatTotal = 0;
    lines.push({ text: "" });
    if (normal > 0) {
      const net = normal / (1 + s.vatRate / 100);
      vatTotal += normal - net;
      lines.push({ cols: [`MWST inkl. ${s.vatRate.toFixed(1)}%`, `${cur} ${fmt(normal - net)}`] });
    }
    if (takeaway > 0) {
      const net = takeaway / (1 + TAKEAWAY_VAT_RATE / 100);
      vatTotal += takeaway - net;
      lines.push({ cols: [`MWST inkl. ${TAKEAWAY_VAT_RATE.toFixed(1)}% (Take Away)`, `${cur} ${fmt(takeaway - net)}`] });
    }
    lines.push({ cols: ["Umsatz netto", `${cur} ${fmt(d.revenue - vatTotal)}`] });
  }

  lines.push({ separator: true });
  lines.push({ text: "— Ende Tagesabschluss —", align: "center" });
  lines.push({ text: "" });
  lines.push({ text: s.businessName, align: "center" });

  return { lines, cut: true };
}

export async function printDailyReport(opts: {
  printers: PrinterConfig[];
  data: DailyReportData;
}): Promise<string | null> {
  let billPrinter: PrinterConfig | undefined =
    opts.printers.find((p) => hasPrinterType(p, "rechnung")) ??
    opts.printers.find((p) => hasPrinterType(p, "bon")) ??
    opts.printers[0];

  if (!billPrinter) {
    const r = await getAgentPrinters();
    const def = r.printers?.find((p) => p.isDefault) ?? r.printers?.[0];
    if (!def) return "Kein Drucker konfiguriert – bitte unter Einstellungen › Drucker einen Drucker hinzufügen";
    billPrinter = { id: "agent-default", name: def.name, type: "bon", ip_address: null, port: null };
  }

  const settings = await loadReceiptSettings();
  const r = await printReceipt(billPrinter, buildDailyReport(opts.data, settings));
  return r.ok ? null : r.error ?? "Druckfehler";
}


/** Ein Drucker kann mehrere Bon-Typen haben (kommagetrennt, z.B. "kueche,rechnung,bon"). */
export function hasPrinterType(p: { type?: string | null }, type: string): boolean {
  return (p?.type ?? "").split(",").map((t) => t.trim()).includes(type);
}
