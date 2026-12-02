// src/lib/sales.ts
import { db } from "../firebase";
import {
  doc,
  runTransaction,
  serverTimestamp,
  increment,
  setDoc,
  getDoc,
  collection,
  onSnapshot,
  query,
  where,
  orderBy,
  getDocs,
  writeBatch,
} from "firebase/firestore";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { mesaOk } from "./parsers";
import type { Destination, ItemType } from "./parsers";
import { normalizeResidencyStatus } from "./members";
import { isPaidMealMethod, mealDifferentialAmount, recordedMealDifferentialAmount } from "./mealPricing";

dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = "America/Argentina/Buenos_Aires";

export type PaymentMethod = "EFECTIVO" | "MP" | "SUBVENCIONADO" | "LOTE_PREPAGO";

export type SalesOutsideSanIsidro = Record<"COMEDOR" | "VIANDA", Record<"EFECTIVO" | "MP", number>>;

// Capacidad por mesa
export function tableCapacityFromKey(key: string): number {
  const n = parseInt(String(key).replace(/[^\d]/g, ""), 10);
  if (!Number.isFinite(n)) return 9; // default por las dudas

  if (n >= 24 && n <= 34) {
    return 8; // Anexo
  }
  return 9;   // resto de mesas
}

// ============================================================================
// LÓGICA DE FECHAS (MODIFICADA PARA PREVENTA 27/05)
// ============================================================================

/** * Verifica si una fecha cae en la ventana de preventa.
 * (Del 15 al 26 de Mayo de 2026, de 14:00 a 23:59 hs).
 */
function isPreventaWindow(d: dayjs.Dayjs): boolean {
  return (
    d.year() === 2026 &&
    d.month() === 4 && // Mayo (Enero = 0)
    d.date() >= 15 &&
    d.date() <= 26 &&
    d.hour() >= 14
  );
}

/** Clave de día (TZ AR) */
export const todayKey = () => {
  const now = dayjs().tz(TZ);

  if (isPreventaWindow(now)) {
    return "2026-05-27"; // Bypass de Preventa
  }

  return now.format("YYYY-MM-DD");
};

export const keyFromDate = (date: Date) => {
  const d = dayjs(date).tz(TZ);

  if (isPreventaWindow(d)) {
    return "2026-05-27"; // Bypass de Preventa
  }

  return d.format("YYYY-MM-DD");
};

// ============================================================================

/** Normaliza label de mesa a clave corta p.ej. "M01" */
export function tableKey(table?: string | null) {
  if (!table) return null;
  const n = String(table).toUpperCase().replace(/[^\d]/g, "");
  if (!n) return null;
  return "M" + n.padStart(2, "0");
}

/** A partir de "M01" devuelve "MESA 01" */
export function tableLabelFromKey(key: string) {
  const n = key.replace(/[^\d]/g, "");
  return `MESA ${n.padStart(2, "0")}`;
}

// ---------- SETUP DEL DÍA ----------
export async function ensureDaySettings() {
  const key = todayKey();
  const ref = doc(db, "settings_day", key);
  const snap = await getDoc(ref);

  if (snap.exists()) {
    const data = snap.data() as any;
    const patch: any = {};

    if (!data.cutoffs) {
      patch.cutoffs = { comedor: "00:00", vianda: "00:00" };
    }

    if (!data.limits) {
      patch.limits = {
        MENU: null,
        VEGGIE: null,
        CELIACO: null,
      };
    } else if (data.limits && data.limits.CELIACO === undefined) {
      patch.limits = {
        ...data.limits,
        CELIACO: null,
      };
    }

    if (Object.keys(patch).length > 0) {
      await setDoc(ref, patch, { merge: true });
    }
    return;
  }

  // Si no existe, lo crea desde cero
  const tables: Record<string, number> = {};

  // Mesas 1–23 → 9 lugares
  for (let i = 1; i <= 23; i++) {
    tables[`MESA ${String(i).padStart(2, "0")}`] = 9;
  }

  // Mesas 24–34 → 8 lugares
  for (let i = 24; i <= 34; i++) {
    tables[`MESA ${String(i).padStart(2, "0")}`] = 8;
  }

  await setDoc(ref, {
    cutoffs: { comedor: "23:00", vianda: "23:00" },
    tables,
    limits: {
      MENU: null,
      VEGGIE: null,
      CELIACO: null,
    },
    createdAt: serverTimestamp(),
  });
}

// ---------- ALTA DE VENTA (VERSIÓN OFFLINE-READY + SUBVENCIONADOS Y MEDIOS DE PAGO) ----------
export async function createSaleTx(params: {
  seller: { uid: string; email: string; name: string };
  memberId: string;
  itemType: ItemType;
  dest: Destination;
  allowDouble: boolean;
  paymentMethod: PaymentMethod; // <-- INYECTADO: Nuevo medio de pago
}) {
  const key = todayKey();
  const settingsRef = doc(db, "settings_day", key);
  const aggRef = doc(db, "dayAgg", key);
  const indexRef = doc(db, "membersDayIndex", `${key}_${params.memberId}`);
  
  // ¡AQUÍ ESTÁ LA VARIABLE CLAVE PARA EL GABINETE!
  const subRef = doc(db, "subsidized_members", params.memberId);
  const memberRef = doc(db, "members", params.memberId); // <-- INYECTADO: Referencia a la BD del socio

  // Función auxiliar para leer documentos sin que explote estando offline
  async function getOfflineSafe(ref: any) {
    try {
      const snap = await getDoc(ref);
      return snap;
    } catch (e: any) {
      if (e.message?.toLowerCase().includes("offline") || e.code === "unavailable") {
        return { exists: () => false, data: () => ({}) }; // Finge que no existe
      }
      throw e;
    }
  }

  // 1) Obtenemos settings de manera segura
  const st = await getOfflineSafe(settingsRef);
  const settings = (st.exists() ? st.data() : {}) as any;

  // 3) Validaciones de mesa/tipo
  if (params.dest.mode === "COMEDOR") {
    if (!params.dest.table) throw new Error("Mesa obligatoria en COMEDOR");
    if (!mesaOk(params.itemType, params.dest.table)) {
      throw new Error("Mesa inválida. Usá mesas del 01 al 34.");
    }
  }

  // 4) Duplicado por socio (Seguro offline)
  const idx = await getOfflineSafe(indexRef);
  const prev = idx.exists() ? ((idx.data() as any)?.count as number) : 0;
  if (prev >= 1 && !params.allowDouble) {
    throw new Error("Socio ya tiene una compra hoy. Habilitar doble compra para continuar.");
  }

  // 5) Chequear subsidio y VENCIMIENTO (Seguro offline)
  const subSnap = await getOfflineSafe(subRef);
  const subData = subSnap.exists() ? (subSnap.data() as any) : null;
  
  const now = dayjs();
  const expiresAt = subData?.expiresAt ? dayjs(subData.expiresAt.toDate()) : null;
  
  // Es subvencionado si está activo y (no tiene fecha O la fecha es mayor a hoy)
  const isSubsidized = subData?.active === true && (!expiresAt || now.isBefore(expiresAt));

  // --- INYECTADO: LÓGICA DE LOTE PREPAGO ---
  const memberSnap = await getOfflineSafe(memberRef);
  const memberData = memberSnap.exists() ? (memberSnap.data() as any) : null;
  const bundle = memberData?.active_bundle;
  const bundleExpiresAt = bundle?.expiresAt ? dayjs(bundle.expiresAt.toDate()) : null;
  const hasActiveBundle = bundle && bundle.remaining > 0 && (!bundleExpiresAt || now.isBefore(bundleExpiresAt));

  // NUEVO: Sobreescribimos el método de pago (Prioridad: Subvencionado > Lote > Normal)
  let finalPaymentMethod = isSubsidized ? "SUBVENCIONADO" : params.paymentMethod;
  if (!isSubsidized && finalPaymentMethod !== "SUBVENCIONADO" && hasActiveBundle) {
    finalPaymentMethod = "LOTE_PREPAGO";
  }
  const pricingResidency = memberSnap.exists() ? normalizeResidencyStatus(memberData?.residencyStatus) : null;
  const differentialMealAmount = mealDifferentialAmount(key, params.dest.mode, finalPaymentMethod, pricingResidency);

  // 6) Validación de límites diarios (Seguro offline)
  const aggSnap = await getOfflineSafe(aggRef);
  const baseAgg = aggSnap.exists() ? (aggSnap.data() as any) : {
    comedor: { MENU: 0, VEGGIE: 0, CELIACO: 0 },
    vianda: { MENU: 0, VEGGIE: 0, CELIACO: 0 }
  };

  if (params.dest.mode === "COMEDOR") {
    const requestedTable = tableKey(params.dest.table)!;
    const currentOccupants = Number(baseAgg.comedor?.byTable?.[requestedTable] ?? 0);
    const maxCapacity = tableCapacityFromKey(requestedTable);
    if (currentOccupants >= maxCapacity) {
      throw new Error(
        `¡La ${tableLabelFromKey(requestedTable)} ya está llena (${currentOccupants}/${maxCapacity})! Operación rechazada.`
      );
    }
  }

  const limits = (settings.limits ?? {}) as {
    MENU?: number | null;
    VEGGIE?: number | null;
    CELIACO?: number | null;
  };

  const totalByType: Record<string, number> = {
    MENU: (baseAgg.comedor?.MENU ?? 0) + (baseAgg.vianda?.MENU ?? 0),
    VEGGIE: (baseAgg.comedor?.VEGGIE ?? 0) + (baseAgg.vianda?.VEGGIE ?? 0),
    CELIACO: (baseAgg.comedor?.CELIACO ?? 0) + (baseAgg.vianda?.CELIACO ?? 0),
  };

  const limit = limits[params.itemType];
  if (typeof limit === "number" && limit >= 0 && totalByType[params.itemType] >= limit) {
    throw new Error(`Límite diario alcanzado para ${params.itemType}.`);
  }

  // 7) Alta atómica: venta, índices y agregados se confirman juntos.
  const saleRef = doc(db, "sales", crypto.randomUUID());
  const batch = writeBatch(db);
  batch.set(saleRef, {
    dateKey: key,
    ts: serverTimestamp(),
    seller: params.seller,
    member: { id: params.memberId },
    itemType: params.itemType,
    destination: params.dest,
    allowDouble: !!params.allowDouble,
    isSubsidized, 
    paymentMethod: finalPaymentMethod, // <-- Guarda LOTE_PREPAGO, MP, o EFECTIVO
    pricingResidency,
    differentialMealAmount,
    outsideViandaAmount: params.dest.mode === "VIANDA" ? differentialMealAmount : null,
    voided: false,
    voidReason: null,
    voidedBy: null,
  });

  // 8) Sumar retiro si es subvencionado al contador de Gabinete
  if (isSubsidized) {
    batch.set(subRef, { totalWithdrawals: increment(1) }, { merge: true });
  }

  // --- INYECTADO: SI USA LOTE, LE RESTAMOS UNA VIANDA DE SU INVENTARIO ---
  if (finalPaymentMethod === "LOTE_PREPAGO") {
    batch.set(memberRef, { active_bundle: { remaining: increment(-1) } }, { merge: true });
  }

  // 9) Índice socio/día
  batch.set(indexRef, {
    count: increment(1), 
    lastTs: serverTimestamp() 
  }, { merge: true });

  // 10) Actualizar Agregados de Cocina y Finanzas
  const upd: any = { lastUpdated: serverTimestamp() };
  
  if (params.dest.mode === "COMEDOR") {
    const mesaK = tableKey(params.dest.table)!;
    upd.comedor = {
      [params.itemType]: increment(1),
      byTable: { [mesaK]: increment(1) }
    };
  } else {
    upd.vianda = { [params.itemType]: increment(1) };
  }

  // --- INYECTADO: Agregación Financiera Desglosada ---
  upd.financial = {
    paid: increment((isSubsidized || finalPaymentMethod === "LOTE_PREPAGO") ? 0 : 1),
    subsidized: increment(isSubsidized ? 1 : 0),
    efectivo: increment(finalPaymentMethod === "EFECTIVO" ? 1 : 0),
    mp: increment(finalPaymentMethod === "MP" ? 1 : 0),
    lotes_usados: increment(finalPaymentMethod === "LOTE_PREPAGO" ? 1 : 0) // Rastrea el uso de abonos
  };

  batch.set(aggRef, upd, { merge: true });
  await batch.commit();
}

// ---------- LISTADO EN VIVO ----------
export function listenTodaySales(setter: (rows: any[]) => void) {
  const q = query(
    collection(db, "sales"),
    where("dateKey", "==", todayKey()),
    orderBy("ts", "desc")
  );
  return onSnapshot(q, (snap) => {
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    setter(rows as any[]);
  });
}

// ---------- ANULAR VENTA (TRANSACCIÓN ATÓMICA Y FINANZAS) ----------
export async function voidSaleTx(id: string, voided: boolean, reason?: string) {
  const saleRef = doc(db, "sales", id);

  await runTransaction(db, async (tx) => {
    const saleSnap = await tx.get(saleRef);
    if (!saleSnap.exists()) throw new Error("Venta no encontrada.");

    const sale: any = saleSnap.data();
    if (!!sale.voided === voided) return;

    const key = sale.dateKey || todayKey();
    const aggRef = doc(db, "dayAgg", key);
    const sign = voided ? -1 : 1;
    const upd: any = { lastUpdated: serverTimestamp() };

    if (sale.destination.mode === "COMEDOR") {
      upd.comedor = { [sale.itemType]: increment(sign) };
      if (sale.destination.table) {
        const oldK = tableKey(sale.destination.table)!;
        upd.comedor.byTable = { [oldK]: increment(sign) };
      }
    } else {
      upd.vianda = { [sale.itemType]: increment(sign) };
    }

    upd.financial = {
      paid: increment((sale.isSubsidized || sale.paymentMethod === "LOTE_PREPAGO") ? 0 : sign),
      subsidized: increment(sale.isSubsidized ? sign : 0),
      efectivo: increment(sale.paymentMethod === "EFECTIVO" ? sign : 0),
      mp: increment(sale.paymentMethod === "MP" ? sign : 0),
      lotes_usados: increment(sale.paymentMethod === "LOTE_PREPAGO" ? sign : 0)
    };

    tx.set(aggRef, upd, { merge: true });
    tx.set(saleRef, { voided, voidReason: reason ?? null, updatedAt: serverTimestamp() }, { merge: true });

    if (sale.isSubsidized && sale.member?.id) {
      tx.set(
        doc(db, "subsidized_members", sale.member.id),
        { totalWithdrawals: increment(sign) },
        { merge: true }
      );
    }

    if (sale.paymentMethod === "LOTE_PREPAGO" && sale.member?.id) {
      tx.set(
        doc(db, "members", sale.member.id),
        { active_bundle: { remaining: increment(-sign) } },
        { merge: true }
      );
    }
  });
}

// ---------- EDITAR VENTA (VERSIÓN OFFLINE-READY + PATOVICA DE MESAS) ----------
export async function updateSaleTx(params: {
  saleId: string;
  newItemType: ItemType;
  newDest: Destination;
  newPaymentMethod: PaymentMethod;
}) {
  const saleRef = doc(db, "sales", params.saleId);

  if (params.newDest.mode === "COMEDOR") {
    if (!params.newDest.table) throw new Error("Mesa obligatoria en COMEDOR");
    if (!mesaOk(params.newItemType, params.newDest.table)) throw new Error("Mesa inválida.");
  }

  await runTransaction(db, async (tx) => {
    const saleSnap = await tx.get(saleRef);
    if (!saleSnap.exists()) throw new Error("Venta no encontrada");

    const sale: any = saleSnap.data();
    if (sale.voided) throw new Error("No se puede editar una venta anulada");

    const key = sale.dateKey || todayKey();
    const aggRef = doc(db, "dayAgg", key);
    const memberRef = doc(db, "members", sale.member?.id || "_");
    const subRef = doc(db, "subsidized_members", sale.member?.id || "_");
    const [aggSnap, memberSnap, subSnap] = await Promise.all([
      tx.get(aggRef),
      tx.get(memberRef),
      tx.get(subRef),
    ]);

    const oldPayment: PaymentMethod = sale.isSubsidized
      ? "SUBVENCIONADO"
      : (sale.paymentMethod || "EFECTIVO");
    const newPayment = params.newPaymentMethod;
    const pricingResidency = sale.pricingResidency === undefined && memberSnap.exists()
      ? normalizeResidencyStatus(memberSnap.data()?.residencyStatus)
      : sale.pricingResidency ?? null;
    let differentialMealAmount: number | null = null;
    if (isPaidMealMethod(newPayment)) {
      differentialMealAmount = isPaidMealMethod(oldPayment)
        ? recordedMealDifferentialAmount(sale)
        : mealDifferentialAmount(key, params.newDest.mode, newPayment, pricingResidency);
    }

    // Validar la capacidad cuando la edición mueve la venta a otra mesa.
    if (params.newDest.mode === "COMEDOR") {
      const oldTable = sale.destination?.mode === "COMEDOR" ? tableKey(sale.destination?.table) : null;
      const newTable = tableKey(params.newDest.table);
      if (oldTable !== newTable && aggSnap.exists() && newTable) {
        const currentOccupants = (aggSnap.data() as any).comedor?.byTable?.[newTable] || 0;
        const maxCapacity = tableCapacityFromKey(newTable);
        if (currentOccupants >= maxCapacity) {
          throw new Error(`¡La ${tableLabelFromKey(newTable)} ya está llena (${currentOccupants}/${maxCapacity})! Operación rechazada.`);
        }
      }
    }

    if (oldPayment !== newPayment && newPayment === "SUBVENCIONADO") {
      const subData = subSnap.exists() ? (subSnap.data() as any) : null;
      const expiresAt = subData?.expiresAt?.toDate ? dayjs(subData.expiresAt.toDate()) : null;
      if (subData?.active !== true || (expiresAt && !dayjs().isBefore(expiresAt))) {
        throw new Error("El socio no tiene un beneficio subvencionado activo.");
      }
    }

    if (oldPayment !== newPayment && newPayment === "LOTE_PREPAGO") {
      const bundle = memberSnap.exists() ? (memberSnap.data() as any)?.active_bundle : null;
      const expiresAt = bundle?.expiresAt?.toDate ? dayjs(bundle.expiresAt.toDate()) : null;
      if (!bundle || Number(bundle.remaining) <= 0 || (expiresAt && !dayjs().isBefore(expiresAt))) {
        throw new Error("El socio no tiene viandas disponibles en un lote activo.");
      }
    }

    const diffComedor: Record<string, number> = {};
    const diffVianda: Record<string, number> = {};
    const diffTables: Record<string, number> = {};

    if (sale.destination?.mode === "COMEDOR") {
      diffComedor[sale.itemType] = -1;
      const oldTable = tableKey(sale.destination?.table);
      if (oldTable) diffTables[oldTable] = -1;
    } else {
      diffVianda[sale.itemType] = -1;
    }

    if (params.newDest.mode === "COMEDOR") {
      diffComedor[params.newItemType] = (diffComedor[params.newItemType] || 0) + 1;
      const newTable = tableKey(params.newDest.table);
      if (newTable) diffTables[newTable] = (diffTables[newTable] || 0) + 1;
    } else {
      diffVianda[params.newItemType] = (diffVianda[params.newItemType] || 0) + 1;
    }

    const financialWeight = (method: PaymentMethod) => ({
      paid: method === "EFECTIVO" || method === "MP" ? 1 : 0,
      subsidized: method === "SUBVENCIONADO" ? 1 : 0,
      efectivo: method === "EFECTIVO" ? 1 : 0,
      mp: method === "MP" ? 1 : 0,
      lotes_usados: method === "LOTE_PREPAGO" ? 1 : 0,
    });
    const oldFinancial = financialWeight(oldPayment);
    const newFinancial = financialWeight(newPayment);

    const upd: any = { lastUpdated: serverTimestamp() };
    Object.entries(diffComedor).forEach(([type, value]) => {
      if (value !== 0) {
        if (!upd.comedor) upd.comedor = {};
        upd.comedor[type] = increment(value);
      }
    });
    Object.entries(diffVianda).forEach(([type, value]) => {
      if (value !== 0) {
        if (!upd.vianda) upd.vianda = {};
        upd.vianda[type] = increment(value);
      }
    });
    Object.entries(diffTables).forEach(([table, value]) => {
      if (value !== 0) {
        if (!upd.comedor) upd.comedor = {};
        if (!upd.comedor.byTable) upd.comedor.byTable = {};
        upd.comedor.byTable[table] = increment(value);
      }
    });

    if (oldPayment !== newPayment) {
      upd.financial = {
        paid: increment(newFinancial.paid - oldFinancial.paid),
        subsidized: increment(newFinancial.subsidized - oldFinancial.subsidized),
        efectivo: increment(newFinancial.efectivo - oldFinancial.efectivo),
        mp: increment(newFinancial.mp - oldFinancial.mp),
        lotes_usados: increment(newFinancial.lotes_usados - oldFinancial.lotes_usados),
      };

      const bundleDelta = (oldPayment === "LOTE_PREPAGO" ? 1 : 0) - (newPayment === "LOTE_PREPAGO" ? 1 : 0);
      if (bundleDelta !== 0) {
        tx.update(memberRef, { "active_bundle.remaining": increment(bundleDelta) });
      }

      const subsidizedDelta = (newPayment === "SUBVENCIONADO" ? 1 : 0) - (oldPayment === "SUBVENCIONADO" ? 1 : 0);
      if (subsidizedDelta > 0 || (subsidizedDelta < 0 && subSnap.exists())) {
        tx.set(subRef, { totalWithdrawals: increment(subsidizedDelta) }, { merge: true });
      }
    }

    tx.set(aggRef, upd, { merge: true });
    tx.set(saleRef, {
      itemType: params.newItemType,
      destination: params.newDest,
      paymentMethod: newPayment,
      isSubsidized: newPayment === "SUBVENCIONADO",
      pricingResidency,
      differentialMealAmount,
      outsideViandaAmount: params.newDest.mode === "VIANDA" ? differentialMealAmount : null,
      updatedAt: serverTimestamp(),
    }, { merge: true });
  });
}

// ---------- Reconstruir agregado del día desde sales (AUDITORÍA FINANCIERA) ----------
export async function rebuildTodayAggFromSales() {
  const key = todayKey();
  const q = query(collection(db, "sales"), where("dateKey", "==", key));
  const snap = await getDocs(q);

  const agg = {
    comedor: {
      MENU: 0,
      VEGGIE: 0,
      CELIACO: 0,
      byTable: {} as Record<string, number>,
    },
    vianda: {
      MENU: 0,
      VEGGIE: 0,
      CELIACO: 0,
    },
    // --- INYECTADO: Agregamos lotes_usados ---
    financial: { paid: 0, subsidized: 0, efectivo: 0, mp: 0, lotes_usados: 0 } 
  };

  snap.forEach((d) => {
    const r: any = d.data();
    if (r.voided) return;

    const type = r.itemType as ItemType; 
    const mode = r.destination?.mode as "COMEDOR" | "VIANDA" | undefined;

    if (!type || !mode) return;

    if (mode === "COMEDOR") {
      agg.comedor[type] = (agg.comedor[type] ?? 0) + 1;

      const key = tableKey(r.destination?.table);
      if (key) {
        agg.comedor.byTable[key] = (agg.comedor.byTable[key] ?? 0) + 1;
      }
    } else if (mode === "VIANDA") {
      agg.vianda[type] = (agg.vianda[type] ?? 0) + 1;
    }

    // --- INYECTADO: Reconstruir finanzas con lotes ---
    if (r.isSubsidized) {
      agg.financial.subsidized += 1;
    } else if (r.paymentMethod === "LOTE_PREPAGO") {
      agg.financial.lotes_usados += 1;
    } else {
      agg.financial.paid += 1;
      if (r.paymentMethod === "EFECTIVO") agg.financial.efectivo += 1;
      if (r.paymentMethod === "MP") agg.financial.mp += 1;
    }
  });

  // Reemplaza estos mapas completos para eliminar valores residuales o corruptos,
  // pero conserva campos ajenos (por ejemplo payments y extra).
  await setDoc(
    doc(db, "dayAgg", key),
    { ...agg, lastUpdated: serverTimestamp() },
    { mergeFields: ["comedor", "vianda", "financial", "lastUpdated"] }
  );
}

// ---------- Permite filtrar por fecha ----------
export function listenSalesByDate(dateKey: string, setter: (rows:any[])=>void) {
  const q = query(
    collection(db, "sales"),
    where("dateKey","==", dateKey),
    orderBy("ts","desc")
  );
  return onSnapshot(q, snap => {
    const rows = snap.docs.map(d => ({ id:d.id, ...d.data() }));
    setter(rows as any[]);
  });
}

// --- Carga manual de VIANDAS por Admin ---
export type ViandaConcept =
  | "PERSONAL"
  | "DESAYUNO"
  | "CENTRO_JUBILADOS"
  | "EVENTOS"
  | "VIANDA_CONGELADA";

type AddManualViandasParams = {
  qty: number;
  concept: ViandaConcept;
  itemType: ItemType;     
  note?: string;          
  seller: { uid: string; email?: string; name?: string };
};

export async function addManualViandas(params: AddManualViandasParams) {
  const { qty, concept, itemType, note, seller } = params;
  if (!Number.isFinite(qty) || qty <= 0) throw new Error("Cantidad inválida");

  const key = todayKey();
  const aggRef = doc(db, "dayAgg", key);
  const logRef = doc(collection(db, "adminAdds"));

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(aggRef);
    if (!snap.exists()) {
      tx.set(
        aggRef,
        {
          comedor: { MENU: 0, VEGGIE: 0, CELIACO: 0, byTable: {} },
          vianda: { MENU: 0, VEGGIE: 0, CELIACO: 0 },
          extra: { vianda: { total: 0, breakdown: {} } },
          lastUpdated: serverTimestamp(),
        },
        { merge: true }
      );
    }

    // actualizar totales
    tx.update(aggRef, {
      [`vianda.${itemType}`]: increment(qty),
      "extra.vianda.total": increment(qty),
      [`extra.vianda.breakdown.${concept}`]: increment(qty),
      lastUpdated: serverTimestamp(),
    });

    // log en adminAdds
    tx.set(logRef, {
      dateKey: key,
      qty,
      concept,
      itemType,
      note: note ?? "",
      type: "VIANDA_MANUAL",
      ts: serverTimestamp(),
      seller: {
        uid: seller.uid,
        email: seller.email ?? "",
        name: seller.name ?? "",
      },
    });

    // reflejo en sales (para Supervisor / export)
    for (let i = 0; i < qty; i++) {
      const saleRef = doc(collection(db, "sales"));
      tx.set(saleRef, {
        dateKey: key,
        ts: serverTimestamp(),
        seller: {
          uid: seller.uid,
          email: seller.email ?? "",
          name: seller.name ?? "",
        },
        member: { id: "" },
        itemType,
        destination: { mode: "VIANDA", table: null },
        allowDouble: true,
        voided: false,
        voidReason: null,
        voidedBy: null,
        manual: true,
        manualConcept: concept,
        manualNote: note ?? "",
        paymentMethod: "SUBVENCIONADO" // Por defecto, las manuales no suman al efectivo
      });
    }
  });
}
