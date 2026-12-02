import type { ResidencyStatus } from "./members";
import type { Destination } from "./parsers";
import type { PaymentMethod } from "./sales";

const DIFFERENTIAL_RATE_FROM: Record<Destination["mode"], string> = {
  VIANDA: "2026-12-01",
  COMEDOR: "2026-12-02",
};
export const DIFFERENTIAL_MEAL_PRICE = 8500;

export type DifferentialMealSummary = {
  precioUnitario: number;
  cantidad: number;
  recaudacionPesos: number;
};

export function isPaidMealMethod(method: unknown): method is Extract<PaymentMethod, "EFECTIVO" | "MP"> {
  return method === "EFECTIVO" || method === "MP";
}

export function mealDifferentialAmount(
  dateKey: string,
  mode: Destination["mode"],
  paymentMethod: PaymentMethod,
  residencyStatus?: ResidencyStatus | null,
) {
  if (dateKey < DIFFERENTIAL_RATE_FROM[mode]) return null;
  if (residencyStatus !== "FUERA_SAN_ISIDRO" && residencyStatus !== "SIN_VERIFICAR") return null;
  return isPaidMealMethod(paymentMethod) ? DIFFERENTIAL_MEAL_PRICE : null;
}

export function recordedMealDifferentialAmount(sale: {
  differentialMealAmount?: unknown;
  outsideViandaAmount?: unknown;
  destination?: { mode?: unknown } | null;
}) {
  const amount = sale.differentialMealAmount !== undefined
    ? sale.differentialMealAmount
    : sale.destination?.mode === "VIANDA" ? sale.outsideViandaAmount : null;
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : null;
}
