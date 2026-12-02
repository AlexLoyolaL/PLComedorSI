import { formatMemberAddress } from "./members";
import type { MemberAddress, ResidencyStatus } from "./members";

const GEOREF_URL = "https://apis.datos.gob.ar/georef/api/v2.0/direcciones";
const provinceNames = /^(BUENOS AIRES|CABA|CIUDAD AUTONOMA DE BUENOS AIRES|CATAMARCA|CHACO|CHUBUT|CORDOBA|CORRIENTES|ENTRE RIOS|FORMOSA|JUJUY|LA PAMPA|LA RIOJA|MENDOZA|MISIONES|NEUQUEN|RIO NEGRO|SALTA|SAN JUAN|SAN LUIS|SANTA CRUZ|SANTA FE|SANTIAGO DEL ESTERO|TIERRA DEL FUEGO|TUCUMAN)$/;

export type GeoPoint = { lat: number; lon: number };
export type GeoRefAddress = { source: "GEOREF"; address: MemberAddress; point: GeoPoint };
export type MemberLocation = GeoRefAddress | { source: "MANUAL"; point: GeoPoint };
export type AddressDraft = { text: string; location: MemberLocation | null };

export const PUERTO_LIBRE_POINT: GeoPoint = { lat: -34.48347, lon: -58.48090 };

type GeoRefResponseAddress = {
  altura?: { valor?: unknown };
  calle?: { nombre?: string };
  localidad?: { nombre?: string | null };
  localidad_censal?: { nombre?: string | null };
  departamento?: { nombre?: string | null };
  provincia?: { nombre?: string | null };
  ubicacion?: { lat?: unknown; lon?: unknown };
};

export function validGeoPoint(lat: unknown, lon: unknown) {
  return typeof lat === "number" && typeof lon === "number" && lat > -56 && lat < -21 && lon > -74 && lon < -53;
}

export function parseMemberAddress(text: string): MemberAddress {
  const [line = "", locality = "", third = "", ...rest] = text.split(",").map((part) => part.trim());
  const streetAndNumber = /^(.*?)\s+(?:(?:N[°º#]|NRO\.?)\s*)?([0-9]+|S\s*\/\s*N)$/i.exec(line);
  const thirdKey = third.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  const thirdIsProvince = !rest.length && provinceNames.test(thirdKey);
  return {
    street: streetAndNumber?.[1].trim() ?? line,
    number: streetAndNumber?.[2] ?? "",
    locality,
    department: thirdIsProvince ? "" : third,
    province: thirdIsProvince ? third : rest.join(", "),
  };
}

export function addressFromDraft(draft: AddressDraft, original: MemberAddress) {
  if (draft.location?.source === "GEOREF") return draft.location.address;
  if (draft.text.trim() === formatMemberAddress(original)) return original;
  return parseMemberAddress(draft.text);
}

export function parseGeoRefResults(results: GeoRefResponseAddress[], number: number) {
  const locations = new Map<string, GeoRefAddress>();
  let withoutPoint = 0;
  for (const result of results) {
    const street = result.calle?.nombre?.trim();
    if (!street || Number(result.altura?.valor) !== number) continue;
    const lat = result.ubicacion?.lat;
    const lon = result.ubicacion?.lon;
    if (!validGeoPoint(lat, lon)) {
      withoutPoint++;
      continue;
    }
    const address = {
      street,
      number: String(number),
      locality: result.localidad?.nombre || result.localidad_censal?.nombre || "",
      department: result.departamento?.nombre || "",
      province: result.provincia?.nombre || "",
    };
    const point = { lat: Number(lat), lon: Number(lon) };
    locations.set(`${formatMemberAddress(address)}|${point.lat}|${point.lon}`, { source: "GEOREF", address, point });
  }
  return { locations: [...locations.values()], withoutPoint };
}

export async function findMemberAddress(text: string, residency: ResidencyStatus, signal: AbortSignal) {
  const address = parseMemberAddress(text);
  const number = Number(address.number);
  if (!address.street || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("Para buscar en GeoRef, ingresá la calle y su altura.");
  }
  if (!address.locality && !address.department && residency !== "SAN_ISIDRO") {
    throw new Error("Agregá la localidad o el partido después de una coma para acotar la búsqueda.");
  }
  const defaultSanIsidro = residency === "SAN_ISIDRO" && !address.department && !address.province;
  const url = new URL(GEOREF_URL);
  url.searchParams.set("direccion", `${address.street} ${number}`);
  url.searchParams.set("max", "15");
  if (address.locality) url.searchParams.set("localidad", address.locality);
  if (address.department || defaultSanIsidro) url.searchParams.set("departamento", address.department || "06756");
  if (address.province || defaultSanIsidro) url.searchParams.set("provincia", address.province || "06");
  const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  if (response.status === 429) throw new Error("GeoRef está recibiendo muchas consultas. Probá de nuevo en un momento.");
  if (!response.ok) throw new Error("No se pudo consultar GeoRef. Probá de nuevo en un momento.");
  const data = await response.json() as { direcciones?: GeoRefResponseAddress[] };
  if (!Array.isArray(data.direcciones)) throw new Error("GeoRef devolvió una respuesta inesperada.");
  return parseGeoRefResults(data.direcciones, number);
}
