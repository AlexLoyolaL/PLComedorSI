import type { ResidencyStatus } from "./members";
import type { Destination } from "./parsers";
import type { PaymentMethod } from "./sales";

const DIFFERENTIAL_RATE_FROM = "2026-12-01";
export const DIFFERENTIAL_VIANDA_PRICE = 8500;

export type DifferentialViandaSummary = {
  precioUnitario: number;
  cantidad: number;
  recaudacionPesos: number;
};

export function viandaDifferentialAmount(
  dateKey: string,
  mode: Destination["mode"],
  paymentMethod: PaymentMethod,
  residencyStatus?: ResidencyStatus | null,
) {
  if (dateKey < DIFFERENTIAL_RATE_FROM || mode !== "VIANDA") return null;
  if (residencyStatus !== "FUERA_SAN_ISIDRO" && residencyStatus !== "SIN_VERIFICAR") return null;
  return paymentMethod === "EFECTIVO" || paymentMethod === "MP" ? DIFFERENTIAL_VIANDA_PRICE : null;
}
