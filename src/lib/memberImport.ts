import * as XLSX from "xlsx";
import { memberProfileFromData, sameMemberAddress } from "./members";
import type { MemberProfile, ResidencyStatus } from "./members";
import { validGeoPoint } from "./memberGeoref";
import type { GeoPoint } from "./memberGeoref";
import { memberContactKeys, readMemberContacts } from "./memberContacts";
import type { MemberContacts } from "./memberContacts";

const DNI_RE = /^[1-9]\d{6,7}$/;
type Address = MemberProfile["address"];

export type ImportedMember = {
  sourceRow: number;
  dni: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  sex: string;
  address: Address;
  residencyStatus?: ResidencyStatus;
  georef?: { note: string; point?: GeoPoint };
};

export type ImportIssue = { row: number; dni: string; name: string; lastName: string; reason: string };
export type MemberImportPreview = {
  fileName: string;
  reviewFile?: string;
  valid: ImportedMember[];
  issues: ImportIssue[];
  invalidBirthDates: number;
};

export type ImportedMemberContacts = ImportedMember & {
  contacts: MemberContacts;
};

export type ContactImportPreview = {
  fileName: string;
  valid: ImportedMemberContacts[];
  issues: ImportIssue[];
  onlyInBbdd: number;
};

const clean = (value: unknown) => String(value ?? "").trim();
const normalized = (value: unknown) => clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleUpperCase("es-AR").replace(/\s+/g, " ");
const upper = (value: unknown) => clean(value).toLocaleUpperCase("es-AR");
const streetKey = (value: string) => normalized(value).replace(/[^A-Z0-9]+/g, " ").trim()
  .replace(/^(AVENIDA|AV|CALLE|PASAJE|PJE|BOULEVARD|BV) /, "");

function readDni(value: unknown) {
  const valueText = clean(value);
  return /^\d{1,2}(?:\.\d{3}){2}$/.test(valueText) ? valueText.replaceAll(".", "") : valueText;
}

function readResidency(value: unknown, inSanIsidro: unknown): ResidencyStatus | undefined {
  const label = normalized(value).replace(/[\s-]+/g, "_");
  if (["SAN_ISIDRO", "SANISIDRO", "DOMICILIO_EN_SAN_ISIDRO"].includes(label)) return "SAN_ISIDRO";
  if (["FUERA_SAN_ISIDRO", "FUERA_DE_SAN_ISIDRO", "DOMICILIO_FUERA_DE_SAN_ISIDRO"].includes(label)) return "FUERA_SAN_ISIDRO";
  if (["SIN_VERIFICAR", "DOMICILIO_SIN_VERIFICAR"].includes(label)) return "SIN_VERIFICAR";
  if (!label && normalized(inSanIsidro) === "SI") return "SAN_ISIDRO";
  if (!label && normalized(inSanIsidro) === "NO") return "FUERA_SAN_ISIDRO";
}

function readBirthDate(value: unknown, date1904: boolean, today: string) {
  let parts: number[] = [];
  if (typeof value === "number") {
    const parsed = XLSX.SSF.parse_date_code(value, { date1904 });
    if (parsed) parts = [parsed.y, parsed.m, parsed.d];
  } else {
    const text = clean(value);
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    const local = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(text);
    if (iso) parts = iso.slice(1).map(Number);
    else if (local) parts = local.slice(1).map(Number).reverse();
  }
  const [year, month, day] = parts;
  if (!year || !month || !day || year < 1900 || year > Number(today.slice(0, 4))) return "";
  const date = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
  const expected = [year, String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");
  return date === expected && date <= today ? date : "";
}

function readPersonalFields(row: Record<string, unknown>, date1904: boolean, today: string) {
  return {
    firstName: upper(row.NOMBRE),
    lastName: upper(row.APELLIDO),
    birthDate: readBirthDate(row["FECHA DE NACIMIENTO"], date1904, today),
    sex: upper(row.SEXO),
    address: {
      street: upper(row.CALLE),
      number: clean(row["NUMERO DE CALLE"] ?? row["N° DE CALLE"] ?? row["Nº DE CALLE"] ?? row.NUMERO ?? row.ALTURA),
      locality: upper(row.LOCALIDAD),
    },
    residencyStatus: readResidency(row.RESIDENCIA, row["DOMICILIO EN SAN ISIDRO"] ?? row["DOMICILIO EN SAN ISIDRO?"]),
  };
}

export function issueFor(member: Pick<ImportedMember, "sourceRow" | "dni" | "firstName" | "lastName">, reason: string): ImportIssue {
  return { row: member.sourceRow, dni: member.dni, name: member.firstName, lastName: member.lastName, reason };
}

export function matchesContactIdentity(member: Pick<ImportedMemberContacts, "firstName" | "lastName">,
  profile: Pick<MemberProfile, "firstName" | "lastName">) {
  return Boolean(member.firstName && member.lastName && profile.firstName && profile.lastName)
    && normalized(member.firstName) === normalized(profile.firstName)
    && normalized(member.lastName) === normalized(profile.lastName);
}

export function parseContactWorkbook(workbook: XLSX.WorkBook, fileName: string, today: string): ContactImportPreview {
  const master = workbook.Sheets[workbook.SheetNames.find((name) => normalized(name) === "HOJA1") ?? ""];
  const source = workbook.Sheets[workbook.SheetNames.find((name) => normalized(name) === "BBDD") ?? ""];
  if (!master || !source) throw new Error("El Excel de contactos debe contener las hojas Hoja1 y BBDD.");
  const readRows = (sheet: XLSX.WorkSheet, columns: string[]) => {
    const range = XLSX.utils.decode_range(sheet["!ref"] ?? "A1");
    const headerRange = { s: range.s, e: { r: range.s.r, c: range.e.c } };
    const headers = (XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, range: headerRange, raw: true })[0] ?? []).map(normalized);
    if (!columns.every((column) => headers.includes(column))) {
      throw new Error(`Faltan columnas del padrón o de contactos. Revisá los encabezados de ${sheet === master ? "Hoja1" : "BBDD"}.`);
    }
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "", raw: true }).map((row, index) => ({
      row: Object.fromEntries(Object.entries(row).map(([key, value]) => [normalized(key), value])),
      sourceRow: typeof row.__rowNum__ === "number" ? row.__rowNum__ + 1 : index + 2,
    }));
  };
  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  const masterByDni = new Map<string, ReturnType<typeof readPersonalFields> | null>();
  for (const { row } of readRows(master, ["DNI", "NOMBRE", "APELLIDO"])) {
    const dni = readDni(row.DNI);
    if (!DNI_RE.test(dni)) continue;
    masterByDni.set(dni, masterByDni.has(dni) ? null : readPersonalFields(row, date1904, today));
  }
  const candidates: ImportedMemberContacts[] = readRows(source, [
    "NUMERO DE DOCUMENTO", "NOMBRE", "APELLIDO", "TELEFONO CELULAR", "APELLIDO Y NOMBRE DEL CONTACTO",
    "PARENTESCO DEL CONTACTO", "TELEFONO CELULAR DEL CONTACTO",
  ]).map(({ row, sourceRow }) => ({
    sourceRow,
    dni: readDni(row["NUMERO DE DOCUMENTO"]),
    ...readPersonalFields(row, date1904, today),
    contacts: readMemberContacts({
      mobile: row["TELEFONO CELULAR"],
      emergencyName: row["APELLIDO Y NOMBRE DEL CONTACTO"],
      emergencyRelationship: row["PARENTESCO DEL CONTACTO"],
      emergencyMobile: row["TELEFONO CELULAR DEL CONTACTO"],
    }),
  }));
  const counts = new Map<string, number>();
  for (const { dni } of candidates) counts.set(dni, (counts.get(dni) ?? 0) + 1);
  const issues: ImportIssue[] = [];
  const valid: ImportedMemberContacts[] = [];
  let onlyInBbdd = 0;
  for (const member of candidates) {
    const original = masterByDni.get(member.dni);
    let reason = "";
    if (!DNI_RE.test(member.dni)) reason = "El DNI debe tener 7 u 8 dígitos.";
    else if (original === null || (counts.get(member.dni) ?? 0) > 1) reason = "DNI repetido en Hoja1 o BBDD.";
    else if (!member.firstName || !member.lastName) reason = "Falta nombre o apellido en BBDD.";
    else if (original && !matchesContactIdentity(member, original)) reason = "El nombre o apellido difiere entre Hoja1 y BBDD.";
    else if (memberContactKeys.some((key) => member.contacts[key].length > 200)) reason = "Un dato de contacto supera los 200 caracteres.";
    if (reason) {
      issues.push(issueFor(member, reason));
      continue;
    }
    if (!original) {
      onlyInBbdd++;
      valid.push(member);
      continue;
    }
    const street = original.address.street;
    valid.push({
      ...member,
      birthDate: original.birthDate || member.birthDate,
      sex: original.sex || member.sex,
      residencyStatus: original.residencyStatus ?? member.residencyStatus,
      address: street ? {
        ...original.address,
        number: original.address.number || (streetKey(street) === streetKey(member.address.street) ? member.address.number : ""),
      } : member.address,
    });
  }
  return { fileName, valid, issues, onlyInBbdd };
}

export function mergeImportedContacts(current: MemberContacts, incoming: MemberContacts) {
  const conflictingEmergency = Boolean(current.emergencyName && incoming.emergencyName
    && normalized(current.emergencyName) !== normalized(incoming.emergencyName));
  return {
    contacts: {
      mobile: current.mobile || incoming.mobile,
      emergencyName: current.emergencyName || incoming.emergencyName,
      emergencyRelationship: current.emergencyRelationship || (conflictingEmergency ? "" : incoming.emergencyRelationship),
      emergencyMobile: current.emergencyMobile || (conflictingEmergency ? "" : incoming.emergencyMobile),
    },
    conflictingEmergency,
  };
}

export function parseMemberWorkbook(workbook: XLSX.WorkBook, fileName: string, today: string): MemberImportPreview {
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new Error("El archivo no contiene hojas.");
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "", raw: true });
  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  const candidates: ImportedMember[] = [];
  const issues: ImportIssue[] = [];
  const counts = new Map<string, number>();
  const identityDnis = new Map<string, Set<string>>();
  let invalidBirthDates = 0;
  rows.forEach((source, index) => {
    const row = Object.fromEntries(Object.entries(source).map(([key, value]) => [normalized(key), value]));
    const member: ImportedMember = {
      sourceRow: typeof source.__rowNum__ === "number" ? source.__rowNum__ + 1 : index + 2,
      dni: readDni(row.DNI),
      ...readPersonalFields(row, date1904, today),
    };
    if (clean(row["FECHA DE NACIMIENTO"]) && !member.birthDate) invalidBirthDates++;
    if (!DNI_RE.test(member.dni)) {
      issues.push(issueFor(member, "El DNI debe tener 7 u 8 dígitos."));
      return;
    }
    counts.set(member.dni, (counts.get(member.dni) ?? 0) + 1);
    if (!member.firstName || !member.lastName) {
      issues.push(issueFor(member, "Falta nombre o apellido."));
      return;
    }
    candidates.push(member);
    if (member.birthDate) {
      const identity = [normalized(member.firstName), normalized(member.lastName), member.birthDate].join("|");
      const dnis = identityDnis.get(identity) ?? new Set<string>();
      dnis.add(member.dni);
      identityDnis.set(identity, dnis);
    }
  });

  const valid = candidates.filter((member) => {
    const identity = [normalized(member.firstName), normalized(member.lastName), member.birthDate].join("|");
    const reason = (counts.get(member.dni) ?? 0) > 1 ? "DNI repetido en el archivo."
      : (identityDnis.get(identity)?.size ?? 0) > 1 ? "Mismo nombre y nacimiento, con DNI distintos." : "";
    if (reason) issues.push(issueFor(member, reason));
    return !reason;
  });
  return { fileName, valid, issues: issues.sort((a, b) => a.row - b.row), invalidBirthDates };
}

function reviewRows(sheet: XLSX.WorkSheet | undefined, columns: string[]) {
  if (!sheet) throw new Error("El informe debe contener las hojas Revisión y Coordenadas.");
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, blankrows: false });
  const headerIndex = matrix.findIndex((row) => columns.every((label) => row.some((value) => normalized(value) === label)));
  if (headerIndex < 0) throw new Error("Faltan columnas del informe de GeoRef.");
  const headers = matrix[headerIndex].map(normalized);
  const indexes = columns.map((column) => headers.indexOf(column));
  return matrix.slice(headerIndex + 1).map((row) => indexes.map((index) => row[index]));
}

function matchesReviewedAddress(address: Address, result: { address: string; locality: string }) {
  const match = /^(.*?)\s+(\d+)$/.exec(result.address.split(",")[0].trim());
  return Boolean(match && streetKey(match[1]) === streetKey(address.street)
    && match[2] === address.number
    && (!address.locality || normalized(address.locality) === normalized(result.locality)));
}

export function applyGeoRefReview(preview: MemberImportPreview, workbook: XLSX.WorkBook, fileName: string): MemberImportPreview {
  const reviewed = reviewRows(workbook.Sheets["Revisión"], ["FILA DEL EXCEL", "CONTROL DE DNI", "RESULTADO GEOREF", "LOCALIDAD CANDIDATA", "DIRECCION NORMALIZADA"]);
  const coordinates = reviewRows(workbook.Sheets.Coordenadas, ["FILA DEL EXCEL", "DNI", "LATITUD", "LONGITUD"]);
  const byRow = new Map(preview.valid.map((member) => [member.sourceRow, member]));
  const originalRows = new Map([...preview.issues.map((row) => [row.row, row.dni] as const), ...preview.valid.map((row) => [row.sourceRow, row.dni] as const)]);
  const results = new Map(reviewed.map(([row, identity, status, locality, address]) => [
    Number(row), { identity: normalized(identity), status: clean(status), locality: upper(locality), address: clean(address) },
  ]));
  const incompatible = () => new Error("El informe de GeoRef no coincide con las filas, DNI y domicilios del Excel seleccionado.");
  if (results.size !== reviewed.length || results.size !== originalRows.size || [...originalRows.keys()].some((row) => !results.has(row))) {
    throw incompatible();
  }

  const points = new Map<number, GeoPoint>();
  for (const [row, dni, lat, lon] of coordinates) {
    const rowNumber = Number(row);
    if (!DNI_RE.test(readDni(dni)) || originalRows.get(rowNumber) !== readDni(dni) || points.has(rowNumber)
      || !validGeoPoint(lat, lon) || results.get(rowNumber)?.status !== "Coincidencia con coordenadas") throw incompatible();
    const member = byRow.get(rowNumber);
    if (!member) continue;
    if (!matchesReviewedAddress(member.address, results.get(rowNumber)!)) throw incompatible();
    points.set(rowNumber, { lat: Number(lat), lon: Number(lon) });
  }
  const issues = [...preview.issues];
  const valid: ImportedMember[] = [];
  for (const member of preview.valid) {
    const result = results.get(member.sourceRow)!;
    if (["POSIBLE ERROR DE TIPEO", "MISMO NOMBRE Y NACIMIENTO, DNI DISTINTO", "DNI REPETIDO CON DATOS DISTINTOS"].includes(result.identity)) {
      issues.push(issueFor(member, "DNI observado en el informe. Cotejá el documento antes de importar."));
      continue;
    }
    const point = points.get(member.sourceRow);
    const hasUniqueAddress = /^(Coincidencia con coordenadas|Coincidencia sin coordenadas)$/.test(result.status)
      && matchesReviewedAddress(member.address, result);
    valid.push({
      ...member,
      address: { ...member.address, locality: member.address.locality || (hasUniqueAddress ? result.locality : "") },
      georef: { note: result.address && !hasUniqueAddress ? "Domicilio pendiente de nueva revisión." : result.status || "Revisión pendiente", point },
    });
  }
  return { ...preview, valid, issues: issues.sort((a, b) => a.row - b.row), reviewFile: fileName };
}

export function mergeImportedProfile(member: ImportedMember, current?: Record<string, unknown>) {
  const before = memberProfileFromData(member.dni, current);
  if ((before.firstName && normalized(before.firstName) !== normalized(member.firstName))
    || (before.lastName && normalized(before.lastName) !== normalized(member.lastName))) {
    return { issue: issueFor(member, "El nombre o apellido difieren de la ficha registrada para ese DNI.") } as const;
  }
  const street = member.address.street || before.address.street;
  const number = member.address.number || before.address.number;
  const locality = member.address.locality || before.address.locality;
  const profile = memberProfileFromData(member.dni, {
    firstName: member.firstName,
    lastName: member.lastName,
    birthDate: member.birthDate || before.birthDate,
    sex: member.sex || before.sex,
    address: {
      street, number, locality,
      department: member.address.department ?? before.address.department,
      province: member.address.province ?? before.address.province,
    },
    residencyStatus: member.residencyStatus ?? before.residencyStatus,
  });
  const addressChanged = !sameMemberAddress(profile.address, before.address);
  const keepLocation = !addressChanged && current?.georefStatus === "UBICADO";
  const keepReview = !addressChanged && !member.georef && current?.georefStatus === "PENDIENTE";
  const point = keepLocation && current?.georefSource === "MANUAL" ? null : member.georef?.point;
  const geoFields = point
    ? { georefStatus: "UBICADO", georefSource: "GEOREF", georefNote: member.georef?.note ?? "" }
    : keepLocation || keepReview ? {}
      : { georefStatus: "PENDIENTE", georefSource: null, georefNote: member.georef?.note ?? "Domicilio pendiente de ubicación." };
  return { before, profile, geoFields, addressChanged, point };
}
