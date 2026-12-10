import { formatMemberAddress } from "./members";
import type { MemberAddress, ResidencyStatus } from "./members";

const GEOREF_URL = "https://apis.datos.gob.ar/georef/api/v2.1/";
const SAN_ISIDRO_DEPARTMENT = "06756";
const BUENOS_AIRES_PROVINCE = "06";
// El Código de Ordenamiento Urbano de San Isidro identifica la calle que cruza Av. Sucre como 27 de Enero de 1856.
const SAN_ISIDRO_STREET = { id: "067560100000015", indexedName: "27 DE ENERO DE 1880", officialName: "27 de Enero de 1856" };
const provinceNames = /^(BUENOS AIRES|CABA|CIUDAD AUTONOMA DE BUENOS AIRES|CATAMARCA|CHACO|CHUBUT|CORDOBA|CORRIENTES|ENTRE RIOS|FORMOSA|JUJUY|LA PAMPA|LA RIOJA|MENDOZA|MISIONES|NEUQUEN|RIO NEGRO|SALTA|SAN JUAN|SAN LUIS|SANTA CRUZ|SANTA FE|SANTIAGO DEL ESTERO|TIERRA DEL FUEGO|TUCUMAN)$/;
const datedStreetName = /\b\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\s+de\s+\d{4}$/i;

export type GeoPoint = { lat: number; lon: number };
export type GeoRefAddress = { source: "GEOREF"; address: MemberAddress; point: GeoPoint };
export type MemberLocation = GeoRefAddress | { source: "MANUAL"; point: GeoPoint; address?: MemberAddress };
export type AddressDraft = { text: string; location: MemberLocation | null; resolving?: boolean };

export const PUERTO_LIBRE_POINT: GeoPoint = { lat: -34.48347, lon: -58.48090 };

type GeoRefStreet = { id?: string | null; nombre?: string | null };
type GeoRefResponseAddress = {
  altura?: { valor?: unknown };
  calle?: GeoRefStreet;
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
  const streetAndNumber = datedStreetName.test(line) ? null
    : /^(.*?)\s+(?:(?:N[°º#]|NRO\.?)\s*)?([0-9]+|S\s*\/\s*N)$/i.exec(line);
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
  if (draft.location?.address) return draft.location.address;
  if (draft.text.trim() === formatMemberAddress(original)) return original;
  return parseMemberAddress(draft.text);
}

function jurisdictionKey(value: string) {
  return value.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s+/g, " ");
}

function streetKey(value: string) {
  return jurisdictionKey(value).replace(/\./g, "").replace(/^(?:CALLE|AV|AVENIDA)\s+/, "");
}

function geoRefStreetName(street?: GeoRefStreet) {
  const name = street?.nombre?.trim() ?? "";
  return street?.id === SAN_ISIDRO_STREET.id && streetKey(name) === SAN_ISIDRO_STREET.indexedName
    ? SAN_ISIDRO_STREET.officialName
    : name;
}

export function completeAddressFromPoint(current: MemberAddress, suggested: MemberAddress): MemberAddress | null {
  if (current.street && suggested.street && streetKey(current.street) !== streetKey(suggested.street)) return null;
  const key = (value: string) => jurisdictionKey(value).replace(/^CABA$/, "CIUDAD AUTONOMA DE BUENOS AIRES");
  for (const field of ["locality", "department", "province"] as const) {
    const before = current[field], after = suggested[field];
    if (before && after && key(before) !== key(after)) return null;
  }
  return {
    street: current.street || suggested.street,
    number: current.number || suggested.number,
    locality: current.locality || suggested.locality,
    department: current.department || suggested.department,
    province: current.province || suggested.province,
  };
}

async function geoRefRequest<T>(url: URL, signal: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("No se pudo conectar con GeoRef. Podés volver a intentar o ubicar el domicilio manualmente en el mapa.");
  }
  if (response.status === 429) throw new Error("GeoRef está recibiendo muchas consultas. Probá de nuevo en un momento.");
  if (!response.ok) throw new Error("No se pudo consultar GeoRef. Probá de nuevo en un momento.");
  try {
    return await response.json() as T;
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("GeoRef devolvió una respuesta inesperada.");
  }
}

type ReverseLocation = {
  calle?: GeoRefStreet & { altura?: number | null };
  departamento?: { nombre?: string | null };
  provincia?: { nombre?: string | null };
};

export async function findAddressAtPoint(point: GeoPoint, signal: AbortSignal): Promise<MemberAddress | null> {
  const url = new URL("ubicacion", GEOREF_URL);
  url.search = new URLSearchParams({
    lat: String(point.lat),
    lon: String(point.lon),
    campos: "calle.id,calle.nombre,calle.altura,departamento.nombre,provincia.nombre",
  }).toString();
  const { ubicacion } = await geoRefRequest<{ ubicacion?: ReverseLocation }>(url, signal);
  const street = geoRefStreetName(ubicacion?.calle);
  if (!ubicacion || !street) return null;
  const height = ubicacion.calle?.altura;
  const streetId = ubicacion.calle?.id;
  const address: MemberAddress = {
    street,
    number: typeof height === "number" && Number.isSafeInteger(height) && height > 0 ? String(height) : "",
    locality: "",
    department: ubicacion.departamento?.nombre?.trim() ?? "",
    province: ubicacion.provincia?.nombre?.trim() ?? "",
  };
  if (!streetId) return address;

  const streetsUrl = new URL("calles", GEOREF_URL);
  streetsUrl.search = new URLSearchParams({ id: streetId, campos: "id,localidad.nombre" }).toString();
  try {
    const { calles } = await geoRefRequest<{ calles?: { id: string; localidad?: { nombre?: string | null } }[] }>(streetsUrl, signal);
    address.locality = calles?.find(({ id }) => id === streetId)?.localidad?.nombre?.trim() ?? "";
  } catch {
    // The reverse lookup can still provide the street when locality is unavailable.
  }
  return address;
}

export function parseGeoRefResults(results: GeoRefResponseAddress[], number: number) {
  const locations = new Map<string, GeoRefAddress>();
  let withoutPoint = 0;
  for (const result of results) {
    const street = geoRefStreetName(result.calle);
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
  const province = jurisdictionKey(address.province ?? "");
  const department = jurisdictionKey(address.department ?? "");
  const explicitSanIsidro = (!province || province === "BUENOS AIRES" || province === BUENOS_AIRES_PROVINCE)
    && (department === "SAN ISIDRO" || department === SAN_ISIDRO_DEPARTMENT
      || (!department && Boolean(province) && jurisdictionKey(address.locality) === "SAN ISIDRO"));
  const correctedStreet = (defaultSanIsidro || explicitSanIsidro)
    && streetKey(address.street) === streetKey(SAN_ISIDRO_STREET.officialName);
  const url = new URL("direcciones", GEOREF_URL);
  url.searchParams.set("direccion", `${address.street}${datedStreetName.test(address.street) ? " NRO " : " "}${number}`);
  url.searchParams.set("max", "15");
  if (address.locality) url.searchParams.set("localidad", address.locality);
  if (address.department || defaultSanIsidro) url.searchParams.set("departamento", address.department || SAN_ISIDRO_DEPARTMENT);
  if (address.province || defaultSanIsidro) url.searchParams.set("provincia", address.province || BUENOS_AIRES_PROVINCE);
  const data = await geoRefRequest<{ direcciones?: GeoRefResponseAddress[] }>(url, signal);
  if (!Array.isArray(data.direcciones)) throw new Error("GeoRef devolvió una respuesta inesperada.");
  if (!correctedStreet) return parseGeoRefResults(data.direcciones, number);

  const exact = data.direcciones.filter((result) => streetKey(geoRefStreetName(result.calle)) === streetKey(SAN_ISIDRO_STREET.officialName));
  const found = parseGeoRefResults(exact, number);
  if (found.locations.length || found.withoutPoint) return found;

  url.searchParams.set("direccion", `${SAN_ISIDRO_STREET.indexedName} NRO ${number}`);
  url.searchParams.set("provincia", BUENOS_AIRES_PROVINCE);
  url.searchParams.set("departamento", SAN_ISIDRO_DEPARTMENT);
  url.searchParams.delete("localidad");
  const alias = await geoRefRequest<{ direcciones?: GeoRefResponseAddress[] }>(url, signal);
  if (!Array.isArray(alias.direcciones)) throw new Error("GeoRef devolvió una respuesta inesperada.");
  return parseGeoRefResults(alias.direcciones.filter((result) => result.calle?.id === SAN_ISIDRO_STREET.id), number);
}
