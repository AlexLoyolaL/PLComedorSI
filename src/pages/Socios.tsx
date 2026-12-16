import { useEffect, useMemo, useRef, useState } from "react";
import {
  collection,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
  writeBatch,
} from "firebase/firestore";
import type { DocumentData, QueryConstraint } from "firebase/firestore";
import * as XLSX from "xlsx";
import { db } from "../firebase";
import { emptyMemberProfile, formatMemberAddress, isMemberAlertActive, memberProfileFromData, residencyLabel, sameMemberAddress } from "../lib/members";
import type { MemberAlert, MemberProfile, ResidencyStatus } from "../lib/members";
import { useAuth } from "../state/AuthContext";
import { Card } from "../ui/Card";
import {
  administrativeItemPeriod,
  administrativePaymentConcepts,
} from "../lib/administrativePayments";
import type { AdministrativePayment } from "../lib/administrativePayments";
import { CENTER_LABELS } from "../lib/centers";
import { applyGeoRefReview, issueFor, matchesContactIdentity, mergeImportedContacts, mergeImportedProfile, parseContactWorkbook, parseMemberWorkbook } from "../lib/memberImport";
import type { ContactImportPreview, ImportIssue, MemberImportPreview } from "../lib/memberImport";
import { hasMemberContacts, readMemberContacts, sameMemberContacts } from "../lib/memberContacts";
import type { MemberContacts } from "../lib/memberContacts";
import { addressFromDraft } from "../lib/memberGeoref";
import type { AddressDraft, MemberLocation } from "../lib/memberGeoref";
import { MemberAddressField } from "../ui/MemberAddressField";
import { MemberContactFields, MemberContactsSection } from "../ui/MemberContacts";

const PAGE_SIZE = 20;
const FILTER_SCAN_SIZE = 30;
const FAST_FILTER_SCAN_SIZE = 200;
const SOURCE_PAGE_SIZE = { members: 7, subsidized: 7, sales: 6 } as const;
const PURE_DNI_RE = /^\d{7,8}$/;
function addressLocationFields(location: MemberLocation | null) {
  return {
    georefStatus: location ? "UBICADO" : "PENDIENTE",
    georefSource: location?.source ?? null,
    georefNote: location?.source === "MANUAL" ? "Ubicación marcada manualmente."
      : location ? "Ubicación seleccionada con GeoRef." : "Domicilio pendiente de ubicación.",
  };
}

type BenefitFilter = "TODOS" | "SUBVENCIONADO" | "LOTE" | "SIN_BENEFICIO";
type ProfileFilter = "TODAS" | MemberProfile["profileStatus"];
type OriginFilter = "TODOS" | MemberOrigin;
type ResidencyFilter = "TODAS" | ResidencyStatus;
type ListQueryFilters = {
  profile: ProfileFilter;
  residency: ResidencyFilter;
  benefit: BenefitFilter;
  search: string;
};

type PurchaseSummary = {
  total: number;
  firstDate: string;
  lastDate: string;
  efectivo: number;
  mercadoPago: number;
  lote: number;
  subsidized: number;
};

type AuditEntry = {
  id: string;
  action: "CREATE" | "UPDATE" | "DELETE" | "IMPORT";
  actor?: { uid?: string; email?: string; name?: string };
  createdAt?: any;
};

type MemberDocument = {
  id: string;
  data: () => DocumentData | undefined;
};

type MemberRow = {
  dni: string;
  profile: MemberProfile;
  memberData: any;
  subsidizedData: any | null;
  alert: MemberAlert | null;
  qrCodes: string[];
  existsInMembers: boolean;
  origins: MemberOrigin[];
};

type MemberOrigin = "MEMBERS" | "SUBSIDIZED" | "SALE_TODAY";

type SourceCursors = {
  members: string | null;
  subsidized: string | null;
  sales: string | null;
};

type SourceCounts = {
  members: number | null;
  subsidized: number | null;
  salesToday: number | null;
};

type RegistrationCandidate = {
  profile: MemberProfile;
  subsidizedData: any | null;
};

let cachedRows: MemberRow[] | null = null;
let cachedCursors: SourceCursors = { members: null, subsidized: null, sales: null };
let cachedHasMore = true;
let cachedCounts: SourceCounts = { members: null, subsidized: null, salesToday: null };
let cachedAt: Date | null = null;
let cachedOriginFilter: OriginFilter = "TODOS";
let cachedProfileFilter: ProfileFilter = "TODAS";
let cachedResidencyFilter: ResidencyFilter = "TODAS";
let cachedBenefitFilter: BenefitFilter = "TODOS";
let cachedSearch = "";

function todayKey() {
  const date = new Date();
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function asDate(value: any): Date | null {
  if (!value) return null;
  if (typeof value?.toDate === "function") return value.toDate();
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatDate(value: any, includeTime = false) {
  const date = asDate(value);
  if (!date) return "—";
  return new Intl.DateTimeFormat("es-AR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    ...(includeTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(date);
}

function formatDateKey(value: string) {
  if (!value) return "—";
  const parts = value.split("-");
  return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : value;
}

function formatMoney(value: number) {
  return new Intl.NumberFormat("es-AR", {
    style: "currency",
    currency: "ARS",
    maximumFractionDigits: 0,
  }).format(value);
}

function isFutureOrToday(value: any) {
  const date = asDate(value);
  if (!date) return true;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return date >= startOfToday;
}

function hasActiveSubsidy(row: MemberRow) {
  return Boolean(row.subsidizedData?.active && isFutureOrToday(row.subsidizedData?.expiresAt));
}

function hasActiveBundle(row: MemberRow) {
  const bundle = row.memberData?.active_bundle;
  return Boolean(Number(bundle?.remaining) > 0 && isFutureOrToday(bundle?.expiresAt));
}

function rowMatchesListQuery(row: MemberRow, filters: ListQueryFilters) {
  if (filters.profile !== "TODAS" && row.profile.profileStatus !== filters.profile) return false;
  if (filters.residency !== "TODAS" && row.profile.residencyStatus !== filters.residency) return false;
  if (filters.benefit === "SUBVENCIONADO" && !hasActiveSubsidy(row)) return false;
  if (filters.benefit === "LOTE" && !hasActiveBundle(row)) return false;
  if (filters.benefit === "SIN_BENEFICIO" && (hasActiveSubsidy(row) || hasActiveBundle(row))) return false;

  const normalizedTerm = normalizedNameSearch(filters.search).toLocaleLowerCase("es");
  const terms = normalizedTerm.split(" ").filter(Boolean);
  if (!terms.length) return true;
  const activeAlert = isMemberAlertActive(row.alert, todayKey());
  const searchable = [
    row.dni,
    row.profile.firstName,
    row.profile.lastName,
    row.profile.birthDate,
    row.profile.address.street,
    row.profile.address.number,
    row.profile.address.locality,
    row.qrCodes.join(" "),
    activeAlert ? row.alert?.message : "",
  ].join(" ").toLocaleLowerCase("es");
  return terms.every((term) => searchable.includes(term));
}

function memberDocumentMatchesBasic(snapshot: MemberDocument, filters: ListQueryFilters) {
  const data = snapshot.data() ?? {};
  const profile = memberProfileFromData(snapshot.id, data);
  if (filters.profile !== "TODAS" && profile.profileStatus !== filters.profile) return false;
  if (filters.residency !== "TODAS" && profile.residencyStatus !== filters.residency) return false;
  if (filters.benefit === "LOTE") {
    const bundle = data.active_bundle;
    if (!(Number(bundle?.remaining) > 0 && isFutureOrToday(bundle?.expiresAt))) return false;
  }
  const terms = normalizedNameSearch(filters.search).toLocaleLowerCase("es").split(" ").filter(Boolean);
  if (!terms.length) return true;
  const searchable = [
    snapshot.id,
    profile.firstName,
    profile.lastName,
    profile.birthDate,
    profile.address.street,
    profile.address.number,
    profile.address.locality,
  ].join(" ").toLocaleLowerCase("es");
  return terms.every((term) => searchable.includes(term));
}

function displayName(row: MemberRow) {
  return [row.profile.lastName, row.profile.firstName].filter(Boolean).join(", ") || "Sin nombre cargado";
}

function addressLabel(profile: MemberProfile) {
  return formatMemberAddress(profile.address) || "—";
}

function statusPill(label: string, tone: "ok" | "warn" | "danger" | "info" | "muted") {
  return <span className={`socios-pill ${tone}`}>{label}</span>;
}

function originLabel(origin: MemberOrigin) {
  if (origin === "MEMBERS") return "Ficha maestra";
  if (origin === "SUBSIDIZED") return "Subvencionado";
  return "Venta de hoy";
}

function normalizedSearchDni(value: string) {
  const compact = value.trim().replace(/[.\s-]/g, "");
  return /^\d+$/.test(compact) ? compact : "";
}

function normalizedNameSearch(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleUpperCase("es-AR");
}

function emptyPurchaseSummary(): PurchaseSummary {
  return { total: 0, firstDate: "", lastDate: "", efectivo: 0, mercadoPago: 0, lote: 0, subsidized: 0 };
}

async function hydrateSources(
  memberDocs: MemberDocument[],
  subsidizedDocs: MemberDocument[] = [],
  saleDocs: MemberDocument[] = [],
): Promise<MemberRow[]> {
  const memberDataByDni = new Map<string, any>();
  const subsidizedDataByDni = new Map<string, any>();
  const originsByDni = new Map<string, Set<MemberOrigin>>();
  const addOrigin = (dni: string, origin: MemberOrigin) => {
    if (!PURE_DNI_RE.test(dni)) return;
    const origins = originsByDni.get(dni) ?? new Set<MemberOrigin>();
    origins.add(origin);
    originsByDni.set(dni, origins);
  };

  memberDocs.forEach((snapshot) => {
    memberDataByDni.set(snapshot.id, snapshot.data() ?? {});
    addOrigin(snapshot.id, "MEMBERS");
  });
  subsidizedDocs.forEach((snapshot) => {
    subsidizedDataByDni.set(snapshot.id, snapshot.data() ?? {});
    addOrigin(snapshot.id, "SUBSIDIZED");
  });
  saleDocs.forEach((snapshot) => {
    const sale = snapshot.data() ?? {};
    const dni = String(sale?.member?.id ?? "").trim();
    if (!sale?.voided) addOrigin(dni, "SALE_TODAY");
  });

  const dnis = Array.from(originsByDni.keys());
  if (!dnis.length) return [];
  const missingMemberDnis = dnis.filter((dni) => !memberDataByDni.has(dni));
  const missingSubsidizedDnis = dnis.filter((dni) => !subsidizedDataByDni.has(dni));
  const [missingMembersSnap, missingSubsidizedSnap, alertsSnap, qrSnap] = await Promise.all([
    missingMemberDnis.length
      ? getDocs(query(collection(db, "members"), where(documentId(), "in", missingMemberDnis)))
      : Promise.resolve(null),
    missingSubsidizedDnis.length
      ? getDocs(query(collection(db, "subsidized_members"), where(documentId(), "in", missingSubsidizedDnis)))
      : Promise.resolve(null),
    getDocs(query(collection(db, "member_alerts"), where(documentId(), "in", dnis))),
    getDocs(query(collection(db, "qr_mappings"), where("dni", "in", dnis))),
  ]);

  missingMembersSnap?.forEach((snapshot) => {
    memberDataByDni.set(snapshot.id, snapshot.data());
    addOrigin(snapshot.id, "MEMBERS");
  });
  missingSubsidizedSnap?.forEach((snapshot) => {
    subsidizedDataByDni.set(snapshot.id, snapshot.data());
    addOrigin(snapshot.id, "SUBSIDIZED");
  });
  const alerts = new Map<string, MemberAlert>();
  const qrCodes = new Map<string, string[]>();
  alertsSnap.forEach((snapshot) => alerts.set(snapshot.id, { dni: snapshot.id, ...snapshot.data() } as MemberAlert));
  qrSnap.forEach((snapshot) => {
    const dni = String(snapshot.data()?.dni ?? "");
    const current = qrCodes.get(dni) ?? [];
    current.push(snapshot.id);
    qrCodes.set(dni, current);
  });

  return dnis.map((dni) => {
    const memberData = memberDataByDni.get(dni) ?? {};
    const subsidizedData = subsidizedDataByDni.get(dni) ?? null;
    const profile = memberProfileFromData(dni, {
      ...memberData,
      firstName: memberData?.firstName || memberData?.name || subsidizedData?.name || "",
      lastName: memberData?.lastName || subsidizedData?.lastName || "",
    });
    return {
      dni,
      profile,
      memberData,
      subsidizedData,
      alert: alerts.get(dni) ?? null,
      qrCodes: (qrCodes.get(dni) ?? []).sort(),
      existsInMembers: memberDataByDni.has(dni),
      origins: Array.from(originsByDni.get(dni) ?? []),
    };
  });
}

function mergeRows(existing: MemberRow[], incoming: MemberRow[]) {
  const merged = new Map(existing.map((row) => [row.dni, row]));
  incoming.forEach((row) => {
    const current = merged.get(row.dni);
    if (!current) {
      merged.set(row.dni, row);
      return;
    }
    const origins = Array.from(new Set([...current.origins, ...row.origins]));
    merged.set(row.dni, {
      ...current,
      ...row,
      memberData: row.existsInMembers ? row.memberData : current.memberData,
      subsidizedData: row.subsidizedData ?? current.subsidizedData,
      existsInMembers: current.existsInMembers || row.existsInMembers,
      origins,
    });
  });
  return Array.from(merged.values());
}

export default function Socios({ initialDni, canReadLocation }: { initialDni?: string; canReadLocation: boolean }) {
  const { user, role } = useAuth();
  const canImportExcel = role === "root";
  const canManageMembers = role === "root" || role === "administrador" || role === "administrativo";
  const canReadContacts = canManageMembers || role === "gabinete" || role === "visor" || role === "directores";
  const canDeleteMembers = role === "root";
  const canReadAdministrativePayments = role === "root" || role === "administrador" || role === "administrativo" || role === "visor";
  const [rows, setRows] = useState<MemberRow[]>(() => cachedRows ?? []);
  const [cursors, setCursors] = useState<SourceCursors>(cachedCursors);
  const [hasMore, setHasMore] = useState(cachedHasMore);
  const [counts, setCounts] = useState<SourceCounts>(cachedCounts);
  const [selectedDni, setSelectedDni] = useState<string | null>(null);
  const [search, setSearch] = useState(cachedSearch);
  const [globalSearchTerm, setGlobalSearchTerm] = useState(cachedSearch);
  const [profileFilter, setProfileFilter] = useState<ProfileFilter>(cachedProfileFilter);
  const [residencyFilter, setResidencyFilter] = useState<ResidencyFilter>(cachedResidencyFilter);
  const [benefitFilter, setBenefitFilter] = useState<BenefitFilter>(cachedBenefitFilter);
  const [originFilter, setOriginFilter] = useState<OriginFilter>(cachedOriginFilter);
  const [loading, setLoading] = useState(cachedRows === null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [registration, setRegistration] = useState<RegistrationCandidate | null>(null);
  const [importPreview, setImportPreview] = useState<MemberImportPreview | null>(null);
  const [contactImportPreview, setContactImportPreview] = useState<ContactImportPreview | null>(null);
  const baseImport = useRef<MemberImportPreview | null>(null);
  const [readingImport, setReadingImport] = useState(false);
  const [importResultIssues, setImportResultIssues] = useState<ImportIssue[]>([]);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState(0);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(cachedAt);
  const initialLoadStarted = useRef(false);
  const loadRequestRef = useRef(0);
  const dniSearchTimerRef = useRef<number | null>(null);

  function commitCache(
    nextRows: MemberRow[],
    nextCursors: SourceCursors,
    nextHasMore: boolean,
    nextCounts: SourceCounts,
    mode: OriginFilter = originFilter,
    listFilters: ListQueryFilters = { profile: profileFilter, residency: residencyFilter, benefit: benefitFilter, search: globalSearchTerm },
  ) {
    cachedRows = nextRows;
    cachedCursors = nextCursors;
    cachedHasMore = nextHasMore;
    cachedCounts = nextCounts;
    cachedOriginFilter = mode;
    cachedProfileFilter = listFilters.profile;
    cachedResidencyFilter = listFilters.residency;
    cachedBenefitFilter = listFilters.benefit;
    cachedSearch = listFilters.search;
    cachedAt = new Date();
    setRows(nextRows);
    setCursors(nextCursors);
    setHasMore(nextHasMore);
    setCounts(nextCounts);
    setLastUpdated(cachedAt);
  }

  async function backfillSubsidizedMembers(pageRows: MemberRow[]) {
    if (!user || !canManageMembers) return { rows: pageRows, created: 0 };
    const missing = pageRows.filter((row) => row.subsidizedData && !row.existsInMembers);
    if (!missing.length) return { rows: pageRows, created: 0 };

    const actor = { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" };
    const batch = writeBatch(db);
    missing.forEach((row) => {
      const firstName = String(row.subsidizedData?.name ?? row.profile.firstName).trim().toUpperCase();
      const lastName = String(row.subsidizedData?.lastName ?? row.profile.lastName).trim().toUpperCase();
      const payload = {
        id: row.dni,
        dni: row.dni,
        firstName,
        name: firstName,
        lastName,
        residencyStatus: "SIN_VERIFICAR" as const,
        profileStatus: "INCOMPLETO" as const,
        createdAt: serverTimestamp(),
        createdBy: actor,
        updatedAt: serverTimestamp(),
        updatedBy: actor,
      };
      batch.set(doc(db, "members", row.dni), payload, { merge: true });
      batch.set(doc(collection(db, "member_audit")), {
        dni: row.dni,
        action: "CREATE",
        before: null,
        after: { dni: row.dni, firstName, lastName, profileStatus: "INCOMPLETO" },
        source: "SUBSIDIZED_MEMBERS_AUTO",
        actor,
        createdAt: serverTimestamp(),
      });
    });
    await batch.commit();

    const migrated = new Set(missing.map((row) => row.dni));
    return {
      created: missing.length,
      rows: pageRows.map((row) => {
        if (!migrated.has(row.dni)) return row;
        const firstName = String(row.subsidizedData?.name ?? row.profile.firstName).trim().toUpperCase();
        const lastName = String(row.subsidizedData?.lastName ?? row.profile.lastName).trim().toUpperCase();
        const memberData = {
          id: row.dni,
          dni: row.dni,
          firstName,
          name: firstName,
          lastName,
          createdAt: new Date(),
          createdBy: actor,
          updatedAt: new Date(),
          updatedBy: actor,
        };
        return {
          ...row,
          memberData,
          profile: memberProfileFromData(row.dni, memberData),
          existsInMembers: true,
          origins: Array.from(new Set<MemberOrigin>([...row.origins, "MEMBERS"])),
        };
      }),
    };
  }

  async function loadMembers(
    reset = false,
    mode: OriginFilter = originFilter,
    refreshCounts = false,
    listFilters: ListQueryFilters = { profile: profileFilter, residency: residencyFilter, benefit: benefitFilter, search: globalSearchTerm },
  ) {
    if (loading && !reset) return;
    const requestId = ++loadRequestRef.current;
    setLoading(true);
    if (reset) setRows([]);
    setError("");
    try {
      const current = reset ? { members: null, subsidized: null, sales: null } : cursors;
      const pageQuery = (collectionName: string, after: string | null, size: number, constraints: QueryConstraint[] = []) => query(
        collection(db, collectionName),
        ...constraints,
        orderBy(documentId()),
        ...(after ? [startAfter(after)] : []),
        limit(size),
      );
      const memberPageSize = mode === "TODOS" ? SOURCE_PAGE_SIZE.members : mode === "MEMBERS" ? PAGE_SIZE : 0;
      const subsidizedPageSize = mode === "TODOS" ? SOURCE_PAGE_SIZE.subsidized : mode === "SUBSIDIZED" ? PAGE_SIZE : 0;
      const salesPageSize = mode === "TODOS" ? SOURCE_PAGE_SIZE.sales : mode === "SALE_TODAY" ? PAGE_SIZE : 0;
      const memberConstraints: QueryConstraint[] = [];
      // Los documentos antiguos pueden no tener estos campos. Solo se empujan al servidor
      // los filtros que no excluirían fichas antiguas válidas; el resto se valida al hidratar.
      if (listFilters.profile === "COMPLETO") {
        memberConstraints.push(where("profileStatus", "==", "COMPLETO"));
      } else if (listFilters.residency === "SAN_ISIDRO" || listFilters.residency === "FUERA_SAN_ISIDRO") {
        memberConstraints.push(where("residencyStatus", "==", listFilters.residency));
      }
      const shouldCount = refreshCounts || counts.members === null || counts.subsidized === null || counts.salesToday === null;
      const countsPromise = Promise.all([
        shouldCount ? getCountFromServer(collection(db, "members")) : Promise.resolve(null),
        shouldCount ? getCountFromServer(collection(db, "subsidized_members")) : Promise.resolve(null),
        shouldCount ? getCountFromServer(query(collection(db, "sales"), where("dateKey", "==", todayKey()))) : Promise.resolve(null),
      ]);

      async function scanSource(source: keyof SourceCursors, targetSize: number) {
        let sourceCursor = current[source];
        let sourceHasMore = targetSize > 0;
        let matchingRows: MemberRow[] = [];
        let created = 0;
        while (matchingRows.length < targetSize && sourceHasMore) {
          const remaining = targetSize - matchingRows.length;
          const profileHandledByServer = listFilters.profile === "COMPLETO";
          const residencyHandledByServer = listFilters.profile !== "COMPLETO"
            && (listFilters.residency === "SAN_ISIDRO" || listFilters.residency === "FUERA_SAN_ISIDRO");
          const needsBasicMemberScan = Boolean(
            listFilters.search.trim()
            || listFilters.benefit === "LOTE"
            || (listFilters.profile !== "TODAS" && !profileHandledByServer)
            || (listFilters.residency !== "TODAS" && !residencyHandledByServer)
          );
          const canPrefilterMembers = source === "members"
            && needsBasicMemberScan
            && (listFilters.benefit === "TODOS" || listFilters.benefit === "LOTE");
          const needsHydratedScan = source !== "members"
            ? listFilters.profile !== "TODAS" || listFilters.residency !== "TODAS" || listFilters.benefit !== "TODOS" || Boolean(listFilters.search.trim())
            : listFilters.benefit === "SUBVENCIONADO" || listFilters.benefit === "SIN_BENEFICIO";
          const batchSize = source === "sales"
            ? Math.max(1, remaining)
            : canPrefilterMembers
              ? Math.max(remaining, FAST_FILTER_SCAN_SIZE)
              : needsHydratedScan
                ? Math.max(remaining, FILTER_SCAN_SIZE)
                : Math.max(1, remaining);
          const snapshot = source === "sales"
            ? await getDocs(query(
              collection(db, "sales"),
              where("dateKey", "==", todayKey()),
              orderBy(documentId()),
              ...(sourceCursor ? [startAfter(sourceCursor)] : []),
              limit(batchSize),
            ))
            : await getDocs(pageQuery(
              source === "members" ? "members" : "subsidized_members",
              sourceCursor,
              batchSize,
              source === "members" ? memberConstraints : [],
            ));
          if (snapshot.empty) {
            sourceHasMore = false;
            break;
          }
          const snapshotEndCursor = snapshot.docs.at(-1)?.id ?? sourceCursor;
          sourceCursor = snapshotEndCursor;
          sourceHasMore = snapshot.size === batchSize;
          const memberCandidates = canPrefilterMembers
            ? snapshot.docs.filter((item) => memberDocumentMatchesBasic(item, listFilters))
            : snapshot.docs;
          const candidateOverflow = canPrefilterMembers && memberCandidates.length > remaining;
          const documentsToHydrate = candidateOverflow ? memberCandidates.slice(0, remaining) : memberCandidates;
          const hydrated = source === "members"
            ? await hydrateSources(documentsToHydrate)
            : source === "subsidized"
              ? await hydrateSources([], snapshot.docs)
              : await hydrateSources([], [], snapshot.docs);
          const backfilled = await backfillSubsidizedMembers(hydrated);
          created += backfilled.created;
          const matchingBatch = backfilled.rows.filter((row) => rowMatchesListQuery(row, listFilters));
          const accepted = matchingBatch.slice(0, remaining);
          matchingRows = mergeRows(matchingRows, accepted);
          if (source !== "sales" && (matchingBatch.length > accepted.length || candidateOverflow) && accepted.length) {
            sourceCursor = accepted.at(-1)?.dni ?? snapshotEndCursor;
            sourceHasMore = true;
          }
        }
        return { rows: matchingRows.slice(0, targetSize), cursor: sourceCursor, hasMore: sourceHasMore, created };
      }

      const memberResult = await scanSource("members", memberPageSize);
      const subsidizedResult = await scanSource("subsidized", subsidizedPageSize);
      const salesResult = await scanSource("sales", salesPageSize);
      const [membersCountSnap, subsidizedCountSnap, salesCountSnap] = await countsPromise;
      const pageRows = mergeRows(mergeRows(memberResult.rows, subsidizedResult.rows), salesResult.rows);
      const created = memberResult.created + subsidizedResult.created + salesResult.created;
      const merged = reset ? pageRows : mergeRows(rows, pageRows);
      const nextCursors = {
        members: memberResult.cursor,
        subsidized: subsidizedResult.cursor,
        sales: salesResult.cursor,
      };
      const nextCounts = shouldCount ? {
        members: (membersCountSnap?.data().count ?? counts.members) === null
          ? null
          : Number(membersCountSnap?.data().count ?? counts.members) + created,
        subsidized: subsidizedCountSnap?.data().count ?? counts.subsidized,
        salesToday: salesCountSnap?.data().count ?? counts.salesToday,
      } : {
        ...counts,
        members: counts.members === null ? null : counts.members + created,
      };
      const nextHasMore = memberResult.hasMore || subsidizedResult.hasMore || salesResult.hasMore;
      if (requestId !== loadRequestRef.current) return;
      commitCache(merged, nextCursors, nextHasMore, nextCounts, mode, listFilters);
    } catch (loadError: any) {
      if (requestId === loadRequestRef.current) {
        setError(`No se pudo cargar el padrón: ${loadError?.message || String(loadError)}`);
      }
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (initialLoadStarted.current) return;
    initialLoadStarted.current = true;
    if (initialDni) void searchExactDni(initialDni, true);
    else if (!cachedRows) void loadMembers(true, originFilter, true);
  }, []);

  useEffect(() => () => {
    if (dniSearchTimerRef.current !== null) window.clearTimeout(dniSearchTimerRef.current);
  }, []);

  function selectOriginFilter(next: OriginFilter, preserveBenefitFilter = false) {
    const target = next === originFilter && next !== "TODOS" ? "TODOS" : next;
    const nextBenefit = preserveBenefitFilter ? benefitFilter : "TODOS";
    setOriginFilter(target);
    if (!preserveBenefitFilter) setBenefitFilter(nextBenefit);
    setSelectedDni(null);
    setRegistration(null);
    setNotice("");
    void loadMembers(true, target, false, {
      profile: profileFilter,
      residency: residencyFilter,
      benefit: nextBenefit,
      search: globalSearchTerm,
    });
  }

  function openRow(row: MemberRow) {
    setError("");
    if (row.existsInMembers || !canManageMembers) {
      setRegistration(null);
      setNotice("");
      setSelectedDni(row.dni);
      return;
    }
    setSelectedDni(null);
    setRegistration({ profile: row.profile, subsidizedData: row.subsidizedData });
    const source = row.origins.includes("SUBSIDIZED") ? "subvencionados" : "las ventas de hoy";
    setNotice(`El DNI ${row.dni} aparece en ${source}, pero todavía no tiene ficha maestra. Completá los datos para registrarlo en Socios.`);
  }

  async function searchExactDni(requestedDni?: string, forceRefresh = false) {
    const dni = requestedDni ?? normalizedSearchDni(search);
    if (!PURE_DNI_RE.test(dni)) {
      setError("Para buscar fuera de los socios cargados, ingresá un DNI exacto de 7 u 8 números.");
      return;
    }
    if (search !== dni) setSearch(dni);
    setGlobalSearchTerm("");
    const existing = rows.find((row) => row.dni === dni);
    if (existing && !forceRefresh) {
      openRow(existing);
      return;
    }
    const requestId = ++loadRequestRef.current;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const [snapshot, subsidizedSnapshot, salesSnapshot] = await Promise.all([
        getDoc(doc(db, "members", dni)),
        getDoc(doc(db, "subsidized_members", dni)),
        getDocs(query(
          collection(db, "sales"),
          where("dateKey", "==", todayKey()),
          where("member.id", "==", dni),
          limit(1),
        )),
      ]);
      if (requestId !== loadRequestRef.current) return;
      if (!snapshot.exists()) {
        const subsidizedData = subsidizedSnapshot.exists() ? subsidizedSnapshot.data() : null;
        if (subsidizedSnapshot.exists()) {
          const hydrated = await hydrateSources([], [subsidizedSnapshot]);
          const backfilled = await backfillSubsidizedMembers(hydrated);
          if (requestId !== loadRequestRef.current) return;
          const row = backfilled.rows[0];
          if (!row) throw new Error("No se pudo incorporar automáticamente el socio subvencionado.");
          const nextRows = mergeRows([row], rows);
          const nextCounts = {
            ...counts,
            members: counts.members === null ? null : counts.members + backfilled.created,
          };
          commitCache(nextRows, cursors, hasMore, nextCounts);
          setRegistration(null);
          setSelectedDni(dni);
          setNotice(backfilled.created > 0
            ? `✅ El DNI ${dni} fue incorporado automáticamente desde Gabinete Social.`
            : `El DNI ${dni} figura en Gabinete Social y todavía no tiene ficha maestra.`);
          return;
        }
        if (!salesSnapshot.empty) {
          const hydrated = await hydrateSources([], [], salesSnapshot.docs);
          if (requestId !== loadRequestRef.current) return;
          const row = hydrated[0];
          if (!row) throw new Error("No se pudo cargar el socio encontrado en las ventas de hoy.");
          const nextRows = mergeRows([row], rows);
          commitCache(nextRows, cursors, hasMore, counts);
          openRow(row);
          return;
        }
        if (!canManageMembers) {
          setError(`El DNI ${dni} no existe en el padrón de socios.`);
          return;
        }
        const profile = memberProfileFromData(dni, {
          firstName: subsidizedData?.name ?? "",
          lastName: subsidizedData?.lastName ?? "",
        });
        setSelectedDni(null);
        setRegistration({ profile, subsidizedData });
        setNotice(`El DNI ${dni} todavía no existe en Socios. Podés registrarlo como un socio nuevo.`);
        return;
      }
      const [row] = await hydrateSources(
        [snapshot],
        subsidizedSnapshot.exists() ? [subsidizedSnapshot] : [],
        salesSnapshot.docs,
      );
      if (requestId !== loadRequestRef.current) return;
      if (!row) return;
      const nextRows = mergeRows([row], rows);
      commitCache(nextRows, cursors, hasMore, counts);
      setRegistration(null);
      setSelectedDni(dni);
    } catch (searchError: any) {
      if (requestId === loadRequestRef.current) {
        setError(`No se pudo buscar el socio: ${searchError?.message || String(searchError)}`);
      }
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false);
    }
  }

  async function searchByName(requestedTerm?: string) {
    const term = normalizedNameSearch(requestedTerm ?? search);
    if (term.length < 2 || /^\d+$/.test(term)) {
      setError("Ingresá al menos 2 caracteres para buscar en toda la base.");
      return;
    }
    if (search !== term) setSearch(term);
    setGlobalSearchTerm(term);
    setSelectedDni(null);
    setRegistration(null);
    setNotice("Buscando coincidencias en toda la fuente seleccionada...");
    await loadMembers(true, originFilter, false, {
      profile: profileFilter,
      residency: residencyFilter,
      benefit: benefitFilter,
      search: term,
    });
    setNotice("");
  }

  function runGlobalSearch() {
    const dni = normalizedSearchDni(search);
    if (PURE_DNI_RE.test(dni)) {
      void searchExactDni(dni);
      return;
    }
    void searchByName();
  }

  function handleSearchChange(value: string) {
    setSearch(value);
    if (dniSearchTimerRef.current !== null) window.clearTimeout(dniSearchTimerRef.current);
    if (!value.trim()) {
      setGlobalSearchTerm("");
      void loadMembers(true, originFilter, false, {
        profile: profileFilter,
        residency: residencyFilter,
        benefit: benefitFilter,
        search: "",
      });
      return;
    }
    const dni = normalizedSearchDni(value);
    if (PURE_DNI_RE.test(dni)) {
      dniSearchTimerRef.current = window.setTimeout(() => {
        void searchExactDni(dni);
      }, 600);
      return;
    }
  }

  function handleBenefitFilterChange(next: BenefitFilter) {
    setBenefitFilter(next);
    setSelectedDni(null);
    void loadMembers(true, originFilter, false, {
      profile: profileFilter,
      residency: residencyFilter,
      benefit: next,
      search: globalSearchTerm,
    });
  }

  function handleProfileFilterChange(next: ProfileFilter) {
    setProfileFilter(next);
    setSelectedDni(null);
    void loadMembers(true, originFilter, false, {
      profile: next,
      residency: residencyFilter,
      benefit: benefitFilter,
      search: globalSearchTerm,
    });
  }

  function handleResidencyFilterChange(next: ResidencyFilter) {
    setResidencyFilter(next);
    setSelectedDni(null);
    void loadMembers(true, originFilter, false, {
      profile: profileFilter,
      residency: next,
      benefit: benefitFilter,
      search: globalSearchTerm,
    });
  }

  function startRegistration() {
    if (!canManageMembers) return;
    const dni = PURE_DNI_RE.test(search.trim()) ? search.trim() : "";
    setSelectedDni(null);
    setError("");
    setNotice(dni ? `Completá los datos para registrar el DNI ${dni} en Socios.` : "Completá los datos para registrar un nuevo socio.");
    setRegistration({ profile: emptyMemberProfile(dni), subsidizedData: null });
  }

  async function registerMember(candidate: RegistrationCandidate, draft: MemberProfile, location: MemberLocation | null, contacts: MemberContacts) {
    if (!user) throw new Error("No hay una sesión activa.");
    const dni = draft.dni.trim();
    if (!PURE_DNI_RE.test(dni)) throw new Error("Ingresá un DNI válido de 7 u 8 números, sin puntos.");
    const normalized = memberProfileFromData(dni, draft);
    if (!normalized.firstName.trim() || !normalized.lastName.trim()) throw new Error("Nombre y apellido son obligatorios.");
    const memberRef = doc(db, "members", dni);

    const actor = { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" };
    const geoFields = addressLocationFields(location);
    const payload = {
      id: dni,
      dni,
      firstName: normalized.firstName.trim().toUpperCase(),
      name: normalized.firstName.trim().toUpperCase(),
      lastName: normalized.lastName.trim().toUpperCase(),
      birthDate: normalized.birthDate,
      sex: normalized.sex ?? "",
      address: normalized.address,
      residencyStatus: normalized.residencyStatus,
      profileStatus: normalized.profileStatus,
      ...geoFields,
      active: true,
      createdAt: serverTimestamp(),
      createdBy: actor,
      updatedAt: serverTimestamp(),
      updatedBy: actor,
    };
    await runTransaction(db, async (transaction) => {
      const current = await transaction.get(memberRef);
      if (current.exists()) throw new Error(`El DNI ${dni} ya está registrado en Socios.`);
      transaction.set(memberRef, payload);
      if (location) {
        transaction.set(doc(db, "member_geocodes", dni), { ...location.point, source: location.source, updatedAt: serverTimestamp() });
      }
      if (hasMemberContacts(contacts)) {
        transaction.set(doc(db, "member_contacts", dni), { ...contacts, updatedAt: serverTimestamp() });
      }
      if (candidate.subsidizedData) {
        transaction.set(doc(db, "subsidized_members", dni), { name: payload.firstName, lastName: payload.lastName }, { merge: true });
      }
      transaction.set(doc(collection(db, "member_audit")), {
        dni,
        action: "CREATE",
        before: null,
        after: { ...normalized, firstName: payload.firstName, lastName: payload.lastName, ...geoFields },
        source: candidate.subsidizedData ? "SUBSIDIZED_MEMBERS" : "MANUAL",
        actor,
        createdAt: serverTimestamp(),
      });
    });

    const createdSnapshot = await getDoc(memberRef);
    const subsidizedSnapshot = await getDoc(doc(db, "subsidized_members", dni));
    const [createdRow] = await hydrateSources([createdSnapshot], subsidizedSnapshot.exists() ? [subsidizedSnapshot] : []);
    if (!createdRow) throw new Error("El socio se guardó, pero no se pudo cargar su ficha.");
    const previous = rows.find((row) => row.dni === dni);
    const nextRows = [
      { ...createdRow, origins: Array.from(new Set([...(previous?.origins ?? []), ...createdRow.origins])) },
      ...rows.filter((row) => row.dni !== dni),
    ];
    const nextCounts = { ...counts, members: counts.members === null ? null : counts.members + 1 };
    commitCache(nextRows, cursors, hasMore, nextCounts);
    setRegistration(null);
    setSelectedDni(dni);
    setSearch(dni);
    setNotice(`✅ El DNI ${dni} quedó registrado en Socios.`);
  }

  async function saveMember(row: MemberRow, draft: MemberProfile, location: MemberLocation | null) {
    if (!user) throw new Error("No hay una sesión activa.");
    const normalized = memberProfileFromData(row.dni, draft);
    if (!normalized.firstName.trim() || !normalized.lastName.trim()) throw new Error("Nombre y apellido son obligatorios.");
    const actor = { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" };
    const addressChanged = !sameMemberAddress(normalized.address, row.profile.address);
    const geoFields = location || addressChanged ? addressLocationFields(location) : {};
    const payload = {
      id: row.dni,
      dni: row.dni,
      firstName: normalized.firstName.trim().toUpperCase(),
      name: normalized.firstName.trim().toUpperCase(),
      lastName: normalized.lastName.trim().toUpperCase(),
      birthDate: normalized.birthDate,
      sex: normalized.sex ?? "",
      address: normalized.address,
      residencyStatus: normalized.residencyStatus,
      profileStatus: normalized.profileStatus,
      ...geoFields,
      updatedAt: serverTimestamp(),
      updatedBy: actor,
    };
    const memberRef = doc(db, "members", row.dni);
    const previousMemberData = await runTransaction(db, async (transaction) => {
      const current = await transaction.get(memberRef);
      if (!current.exists()) throw new Error("Esta ficha ya no está disponible. Actualizá el listado.");
      const before = memberProfileFromData(row.dni, current.data());
      if (!sameMemberAddress(before.address, row.profile.address)) {
        throw new Error("El domicilio cambió mientras editabas. Actualizá el listado antes de volver a editar.");
      }
      transaction.set(memberRef, payload, { merge: true });
      const locationRef = doc(db, "member_geocodes", row.dni);
      if (location) {
        transaction.set(locationRef, { ...location.point, source: location.source, updatedAt: serverTimestamp() });
      } else if (addressChanged) {
        transaction.delete(locationRef);
      }
      if (row.subsidizedData) {
        transaction.set(doc(db, "subsidized_members", row.dni), { name: payload.firstName, lastName: payload.lastName }, { merge: true });
      }
      transaction.set(doc(collection(db, "member_audit")), {
        dni: row.dni,
        action: "UPDATE",
        before,
        after: { ...normalized, firstName: payload.firstName, lastName: payload.lastName, ...geoFields },
        actor,
        createdAt: serverTimestamp(),
      });
      return current.data();
    });

    const updatedMemberData = { ...previousMemberData, ...payload, updatedAt: new Date(), updatedBy: actor };
    const updatedRow: MemberRow = {
      ...row,
      profile: memberProfileFromData(row.dni, updatedMemberData),
      memberData: updatedMemberData,
      subsidizedData: row.subsidizedData ? { ...row.subsidizedData, name: payload.firstName, lastName: payload.lastName } : null,
    };
    const nextRows = rows.map((candidate) => candidate.dni === row.dni ? updatedRow : candidate);
    commitCache(nextRows, cursors, hasMore, counts);
  }

  async function deleteMember(row: MemberRow) {
    if (!user) throw new Error("No hay una sesión activa.");
    const confirmation = window.prompt(
      `Esta acción eliminará la ficha, los contactos, el beneficio, la alerta y los QR vinculados. Las ventas históricas se conservarán.\n\nEscribí el DNI ${row.dni} para confirmar:`
    );
    if (confirmation?.trim() !== row.dni) throw new Error("Eliminación cancelada: el DNI ingresado no coincide.");

    const actor = { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" };
    const qrSnap = await getDocs(query(collection(db, "qr_mappings"), where("dni", "==", row.dni)));
    const batch = writeBatch(db);
    batch.set(doc(collection(db, "member_audit")), {
      dni: row.dni,
      action: "DELETE",
      snapshot: { member: row.memberData, subsidized: row.subsidizedData, alert: row.alert, qrCodes: qrSnap.docs.map((snapshot) => snapshot.id) },
      actor,
      createdAt: serverTimestamp(),
    });
    batch.delete(doc(db, "members", row.dni));
    batch.delete(doc(db, "member_contacts", row.dni));
    batch.delete(doc(db, "member_geocodes", row.dni));
    batch.delete(doc(db, "subsidized_members", row.dni));
    batch.delete(doc(db, "member_alerts", row.dni));
    qrSnap.forEach((snapshot) => batch.delete(snapshot.ref));
    await batch.commit();

    const nextRows = rows.filter((candidate) => candidate.dni !== row.dni);
    const nextCounts = {
      ...counts,
      members: counts.members === null ? null : Math.max(0, counts.members - 1),
      subsidized: row.subsidizedData && counts.subsidized !== null ? Math.max(0, counts.subsidized - 1) : counts.subsidized,
    };
    commitCache(nextRows, cursors, hasMore, nextCounts);
    setSelectedDni(null);
  }

  const filteredRows = useMemo(() => {
    const normalizedTerm = normalizedNameSearch(globalSearchTerm);
    const terms = normalizedTerm.toLocaleLowerCase("es").split(" ").filter(Boolean);
    const exactDni = normalizedSearchDni(search);
    return rows.filter((row) => {
      const activeAlert = isMemberAlertActive(row.alert, todayKey());
      const searchable = [row.dni, row.profile.firstName, row.profile.lastName, row.profile.birthDate, row.profile.address.street, row.profile.address.number, row.profile.address.locality, row.qrCodes.join(" "), activeAlert ? row.alert?.message : ""].join(" ").toLocaleLowerCase("es");
      if (PURE_DNI_RE.test(exactDni) && row.dni === exactDni) return true;
      if (terms.length && !terms.every((term) => searchable.includes(term))) return false;
      if (originFilter !== "TODOS" && !row.origins.includes(originFilter)) return false;
      if (profileFilter !== "TODAS" && row.profile.profileStatus !== profileFilter) return false;
      if (residencyFilter !== "TODAS" && row.profile.residencyStatus !== residencyFilter) return false;
      if (benefitFilter === "SUBVENCIONADO" && !hasActiveSubsidy(row)) return false;
      if (benefitFilter === "LOTE" && !hasActiveBundle(row)) return false;
      if (benefitFilter === "SIN_BENEFICIO" && (hasActiveSubsidy(row) || hasActiveBundle(row))) return false;
      return true;
    });
  }, [rows, search, globalSearchTerm, originFilter, profileFilter, residencyFilter, benefitFilter]);

  const selected = selectedDni ? rows.find((row) => row.dni === selectedDni) ?? null : null;

  async function prepareExcelImport(file: File, kind: "members" | "contacts" = "members") {
    setError("");
    setNotice("");
    setImportResultIssues([]);
    setReadingImport(true);
    baseImport.current = null;
    setImportPreview(null);
    setContactImportPreview(null);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      if (kind === "contacts") {
        setContactImportPreview(parseContactWorkbook(workbook, file.name, todayKey()));
        return;
      }
      const preview = parseMemberWorkbook(workbook, file.name, todayKey());
      baseImport.current = preview;
      setImportPreview(preview);
    } catch (importError: unknown) {
      setError(`No se pudo leer el Excel: ${importError instanceof Error ? importError.message : String(importError)}`);
    } finally {
      setReadingImport(false);
    }
  }

  async function importExcelContacts() {
    if (!canImportExcel || !user || !contactImportPreview?.valid.length || readingImport || importing) return;
    const { valid, issues, fileName } = contactImportPreview;
    if (!window.confirm(`Se revisarán ${valid.length} DNI. Las fichas existentes recibirán datos de contacto y se darán de alta los socios que falten. ¿Continuar?`)) return;

    setImporting(true);
    setImportProgress(0);
    setImportResultIssues([]);
    setError("");
    setNotice("");
    const rejected = [...issues];
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    try {
      const actor = { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" };
      const chunkSize = 80;
      for (let offset = 0; offset < valid.length; offset += chunkSize) {
        const chunk = valid.slice(offset, offset + chunkSize);
        const result = await runTransaction(db, async (transaction) => {
          const snapshots = await Promise.all(chunk.map(async (row) => {
            const memberRef = doc(db, "members", row.dni);
            const contactRef = doc(db, "member_contacts", row.dni);
            const [member, contact] = await Promise.all([
              transaction.get(memberRef),
              transaction.get(contactRef),
            ]);
            return { row, member, memberRef, contact, contactRef };
          }));
          const conflicts: ImportIssue[] = [];
          let registered = 0;
          let saved = 0;
          let skipped = 0;
          for (const { row, member, memberRef, contact, contactRef } of snapshots) {
            const exists = member.exists();
            if (exists && !matchesContactIdentity(row, memberProfileFromData(row.dni, member.data()))) {
              conflicts.push(issueFor(row, "El nombre o apellido difiere de la ficha del aplicativo."));
              continue;
            }
            const current = readMemberContacts(contact.data());
            const { contacts, conflictingEmergency } = mergeImportedContacts(current, row.contacts);
            if (conflictingEmergency) conflicts.push(issueFor(row, "El contacto de emergencia difiere del que figura en la ficha."));
            const contactChanged = !sameMemberContacts(current, contacts);
            if (exists && !contactChanged) {
              if (!conflictingEmergency) skipped++;
              continue;
            }
            if (!exists) {
              const profile = memberProfileFromData(row.dni, row);
              transaction.set(memberRef, {
                ...profile,
                id: row.dni,
                name: profile.firstName,
                ...addressLocationFields(null),
                active: true,
                createdAt: serverTimestamp(),
                createdBy: actor,
                updatedAt: serverTimestamp(),
                updatedBy: actor,
                importedAt: serverTimestamp(),
                importSource: fileName,
              });
              registered++;
            } else {
              saved++;
            }
            if (contactChanged) {
              transaction.set(contactRef, { ...contacts, updatedAt: serverTimestamp() });
            }
            transaction.set(doc(collection(db, "member_audit")), {
              dni: row.dni, actor, action: exists ? "IMPORT" : "CREATE", source: "EXCEL_CONTACTS", sourceFile: fileName,
              sourceRow: row.sourceRow, createdAt: serverTimestamp(),
            });
          }
          return { registered, saved, skipped, conflicts };
        });
        created += result.registered;
        updated += result.saved;
        unchanged += result.skipped;
        rejected.push(...result.conflicts);
        setImportProgress(offset + chunk.length);
      }
      setContactImportPreview(null);
      setImportResultIssues(rejected);
      setNotice(`Altas: ${created}. Fichas con contactos agregados: ${updated}. Ya completas en contactos disponibles: ${unchanged}. Filas para revisar: ${rejected.length}.`);
      if (created) await loadMembers(true, originFilter, true);
    } catch (error) {
      setImportResultIssues(rejected);
      setError(`La importación se detuvo luego de registrar ${created} fichas y agregar contactos a ${updated}. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setImporting(false);
    }
  }

  async function attachGeoRefReport(file: File) {
    if (!baseImport.current) return;
    setError("");
    setReadingImport(true);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      setImportPreview(applyGeoRefReview(baseImport.current, workbook, file.name));
    } catch (readError: unknown) {
      setError(readError instanceof Error ? readError.message : "No se pudo leer el informe de GeoRef.");
    } finally {
      setReadingImport(false);
    }
  }

  async function importExcelMembers() {
    if (!canImportExcel || !user || !importPreview?.valid.length || readingImport || importing) return;
    const accepted = window.confirm(
      `Se guardarán hasta ${importPreview.valid.length} fichas por DNI y ${importPreview.valid.filter((member) => member.georef?.point).length} domicilios ubicados. Las filas observadas se excluirán. ¿Continuar?`
    );
    if (!accepted) return;

    setImporting(true);
    setImportProgress(0);
    setError("");
    setNotice("");
    const rejected = [...importPreview.issues];
    let importedCount = 0;
    let locatedCount = 0;
    try {
      const actor = { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" };
      const chunkSize = 80;
      for (let offset = 0; offset < importPreview.valid.length; offset += chunkSize) {
        const chunk = importPreview.valid.slice(offset, offset + chunkSize);
        const result = await runTransaction(db, async (transaction) => {
          const refs = chunk.map((member) => doc(db, "members", member.dni));
          const snapshots = await Promise.all(refs.map((ref) => transaction.get(ref)));
          const conflicts: ImportIssue[] = [];
          let saved = 0;
          let located = 0;
          chunk.forEach((member, index) => {
            const snapshot = snapshots[index];
            const merged = mergeImportedProfile(member, snapshot.data());
            if (merged.issue) {
              conflicts.push(merged.issue);
              return;
            }
            const { before, profile, geoFields, addressChanged, point } = merged;
            const locationRef = doc(db, "member_geocodes", member.dni);
            const payload = {
              ...profile,
              ...geoFields,
              id: member.dni,
              name: profile.firstName,
              updatedAt: serverTimestamp(),
              updatedBy: actor,
              importedAt: serverTimestamp(),
              importSource: importPreview.fileName,
              ...(snapshot.exists() ? {} : { active: true, createdAt: serverTimestamp(), createdBy: actor }),
            };
            transaction.set(refs[index], payload, { merge: true });
            if (point) {
              transaction.set(locationRef, { ...point, source: "GEOREF", updatedAt: serverTimestamp() });
              located++;
            } else if (addressChanged && snapshot.exists()) {
              transaction.delete(locationRef);
            }
            transaction.set(doc(collection(db, "member_audit")), {
              dni: member.dni,
              action: "IMPORT",
              before: snapshot.exists() ? before : null,
              after: { ...profile, ...geoFields, sourceRow: member.sourceRow },
              source: "EXCEL_IMPORT",
              sourceFile: importPreview.fileName,
              actor,
              createdAt: serverTimestamp(),
            });
            saved++;
          });
          return { saved, located, conflicts };
        });
        importedCount += result.saved;
        locatedCount += result.located;
        rejected.push(...result.conflicts);
        setImportProgress(offset + chunk.length);
      }
      baseImport.current = null;
      setImportPreview(null);
      setImportResultIssues(rejected);
      setSelectedDni(null);
      setNotice(`✅ Se guardaron ${importedCount} fichas y ${locatedCount} ubicaciones de GeoRef. ${rejected.length} filas quedaron para revisar.`);
      await loadMembers(true, originFilter, true);
    } catch (importError: unknown) {
      setImportResultIssues(rejected);
      setError(`La importación se detuvo después de guardar ${importedCount} fichas: ${importError instanceof Error ? importError.message : String(importError)}`);
    } finally {
      setImporting(false);
    }
  }

  function exportImportIssues(issues: ImportIssue[]) {
    const worksheet = XLSX.utils.json_to_sheet(issues.map((issue) => ({
      Fila: issue.row,
      DNI: issue.dni,
      Nombre: issue.name,
      Apellido: issue.lastName,
      Motivo: issue.reason,
    })));
    worksheet["!cols"] = [{ wch: 10 }, { wch: 16 }, { wch: 28 }, { wch: 28 }, { wch: 72 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Filas para revisar");
    XLSX.writeFile(workbook, `socios_para_revisar_${todayKey()}.xlsx`);
  }

  function exportExcel() {
    const exportRows = filteredRows.map((row) => ({
      DNI: row.dni,
      Origen: row.origins.map(originLabel).join(" | "),
      Apellido: row.profile.lastName,
      Nombre: row.profile.firstName,
      "Fecha de nacimiento": row.profile.birthDate,
      Sexo: row.profile.sex ?? "",
      Calle: row.profile.address.street,
      Número: row.profile.address.number,
      Localidad: row.profile.address.locality,
      Residencia: residencyLabel(row.profile.residencyStatus),
      "Estado de ficha": row.profile.profileStatus,
      "Subvencionado activo": hasActiveSubsidy(row) ? "Sí" : "No",
      "Vencimiento subvención": formatDate(row.subsidizedData?.expiresAt),
      "Retiros subvencionados": Number(row.subsidizedData?.totalWithdrawals ?? 0),
      "Viandas de lote disponibles": Number(row.memberData?.active_bundle?.remaining ?? 0),
      "Vencimiento del lote": formatDate(row.memberData?.active_bundle?.expiresAt),
      "Alerta activa": isMemberAlertActive(row.alert, todayKey()) ? "Sí" : "No",
      "Detalle de alerta": isMemberAlertActive(row.alert, todayKey()) ? row.alert?.message ?? "" : "",
      "Códigos QR vinculados": row.qrCodes.join(" | "),
      "Última actualización": formatDate(row.memberData?.updatedAt, true),
      "Actualizado por": row.memberData?.updatedBy?.email || row.memberData?.updatedBy?.name || "",
    }));
    const worksheet = XLSX.utils.json_to_sheet(exportRows);
    worksheet["!cols"] = Array.from({ length: 20 }, () => ({ wch: 22 }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Socios cargados");
    XLSX.writeFile(workbook, `padron_socios_cargados_${todayKey()}.xlsx`);
  }

  return (
    <div className="socios-page">
      <div className="socios-heading">
        <div><h1>Socios</h1><p>Vista unificada de fichas maestras, subvencionados y ventas de hoy. Se muestran páginas de hasta {PAGE_SIZE} coincidencias sobre toda la fuente seleccionada.</p></div>
        <div className="socios-actions">
          {canManageMembers && <button className="button outline" onClick={startRegistration} disabled={loading}>+ Registrar socio</button>}
          {canImportExcel && (
            <label className={`button outline socios-file-button ${loading || importing || readingImport ? "disabled" : ""}`}>
              Importar Excel
              <input
                type="file"
                accept=".xlsx,.xls"
                disabled={loading || importing || readingImport}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void prepareExcelImport(file);
                  event.target.value = "";
                }}
              />
            </label>
          )}
          {canImportExcel && (
            <label className={`button outline socios-file-button ${loading || importing || readingImport ? "disabled" : ""}`}>
              Importar contactos
              <input type="file" accept=".xlsx,.xls" disabled={loading || importing || readingImport}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void prepareExcelImport(file, "contacts");
                }} />
            </label>
          )}
          <button className="button outline" onClick={() => void loadMembers(true, originFilter, true)} disabled={loading}>{loading ? "Actualizando..." : "Actualizar"}</button>
          <button className="button" onClick={exportExcel} disabled={loading || filteredRows.length === 0}>Exportar cargados</button>
        </div>
      </div>

      <div className="socios-summary socios-summary-four">
        <SummaryCard label="Fichas maestras" value={counts.members ?? "—"} active={originFilter === "MEMBERS"} onClick={() => selectOriginFilter("MEMBERS")} />
        <SummaryCard label="Subvencionados" value={counts.subsidized ?? "—"} tone="info" active={originFilter === "SUBSIDIZED"} onClick={() => selectOriginFilter("SUBSIDIZED")} />
        <SummaryCard label="Ventas registradas hoy" value={counts.salesToday ?? "—"} tone="ok" active={originFilter === "SALE_TODAY"} onClick={() => selectOriginFilter("SALE_TODAY")} />
        <SummaryCard label="Todos los cargados" value={rows.length} tone="info" active={originFilter === "TODOS"} onClick={() => selectOriginFilter("TODOS")} />
      </div>

      <Card title="Buscar y filtrar los socios cargados">
        <div className="socios-filters">
          <label><span>Buscar</span><div className="socios-search-row">
            <input className="input" value={search} onChange={(event) => handleSearchChange(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); runGlobalSearch(); } }} placeholder="Nombre, apellido, domicilio o DNI" />
            <button className="button outline" onClick={runGlobalSearch} disabled={loading || (!PURE_DNI_RE.test(normalizedSearchDni(search)) && normalizedNameSearch(search).length < 2)}>Buscar en toda la base</button>
          </div></label>
          <label><span>Ficha</span><select className="input" value={profileFilter} onChange={(event) => handleProfileFilterChange(event.target.value as ProfileFilter)}><option value="TODAS">Todas</option><option value="COMPLETO">Completa</option><option value="INCOMPLETO">Incompleta</option></select></label>
          <label><span>Residencia</span><select className="input" value={residencyFilter} onChange={(event) => handleResidencyFilterChange(event.target.value as ResidencyFilter)}><option value="TODAS">Todas</option><option value="SAN_ISIDRO">San Isidro</option><option value="FUERA_SAN_ISIDRO">Fuera de San Isidro</option><option value="SIN_VERIFICAR">Sin verificar</option></select></label>
          <label><span>Beneficio</span><select className="input" value={benefitFilter} onChange={(event) => handleBenefitFilterChange(event.target.value as BenefitFilter)}><option value="TODOS">Todos</option><option value="SUBVENCIONADO">Subvencionado activo</option><option value="LOTE">Lote activo</option><option value="SIN_BENEFICIO">Sin beneficio activo</option></select></label>
        </div>
        <div className="socios-filter-help">Ficha, residencia, beneficio y búsqueda se aplican sobre toda la fuente seleccionada. Cada página reúne hasta {PAGE_SIZE} coincidencias reales; “Cargar {PAGE_SIZE} más” continúa desde la última coincidencia revisada.</div>
      </Card>

      {error && <div className="socios-message error">{error}</div>}
      {notice && <div className={`socios-message ${notice.startsWith("✅") ? "success" : "info"}`}>{notice}</div>}
      {importResultIssues.length > 0 && (
        <div><button className="button outline" onClick={() => exportImportIssues(importResultIssues)}>Descargar filas para revisar</button></div>
      )}
      {contactImportPreview && (
        <Card title={`Importar contactos de ${contactImportPreview.fileName}`}>
          <div className="socios-import-review">
            <div>{statusPill(`${contactImportPreview.valid.length} filas aptas`, "ok")}</div>
            <div>{statusPill(`${contactImportPreview.onlyInBbdd} DNI de BBDD ausentes en Hoja1`, "info")}</div>
            <div>{statusPill(`${contactImportPreview.issues.length} filas para revisar`, contactImportPreview.issues.length ? "warn" : "muted")}</div>
            <div className="socios-import-copy">
              El aplicativo verifica cada DNI al guardar. Si la ficha existe, completa sus campos de contacto vacíos. Si falta, registra al socio con los datos disponibles.
            </div>
            <div className="socios-form-actions">
              <button className="button" onClick={() => void importExcelContacts()}
                disabled={importing || readingImport || contactImportPreview.valid.length === 0}>
                {importing ? `Revisando ${importProgress} de ${contactImportPreview.valid.length}…` : "Importar contactos y altas"}
              </button>
              {contactImportPreview.issues.length > 0 && <button className="button outline" disabled={importing}
                onClick={() => exportImportIssues(contactImportPreview.issues)}>Descargar filas para revisar</button>}
              <button className="button ghost" onClick={() => setContactImportPreview(null)} disabled={importing}>Cancelar</button>
            </div>
          </div>
        </Card>
      )}

      {importPreview && (
        <Card title={`Importar ${importPreview.fileName}`}>
          <div className="socios-import-review">
            <div>{statusPill(`${importPreview.valid.length} válidos`, "ok")}</div>
            <div>{statusPill(`${importPreview.issues.length} rechazados`, importPreview.issues.length ? "danger" : "muted")}</div>
            <div className="socios-import-copy">Se actualiza la ficha por DNI con los datos del Excel. Las celdas vacías conservan los datos de la ficha.</div>
            {importPreview.invalidBirthDates > 0 && <div className="socios-import-copy">{importPreview.invalidBirthDates} fechas de nacimiento inválidas se omitirán.</div>}
            <div>{statusPill(`${importPreview.valid.filter((member) => member.georef?.point).length} ubicaciones para guardar`, "info")}</div>
            <div className="socios-import-copy">{importPreview.reviewFile
              ? `Informe de GeoRef adjunto: ${importPreview.reviewFile}`
              : "Adjuntá el informe de GeoRef para guardar las coordenadas revisadas en el mapa."}</div>
            <div className="socios-form-actions">
              <label className={`button outline socios-file-button ${importing || readingImport ? "disabled" : ""}`}>
                {readingImport ? "Leyendo informe…" : "Adjuntar informe GeoRef"}
                <input type="file" accept=".xlsx" disabled={importing || readingImport} onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void attachGeoRefReport(file);
                }} />
              </label>
              <button className="button" onClick={() => void importExcelMembers()} disabled={importing || readingImport || importPreview.valid.length === 0}>
                {importing ? `Importando ${importProgress} de ${importPreview.valid.length}...` : `Importar ${importPreview.valid.length} socios`}
              </button>
              {importPreview.issues.length > 0 && <button className="button outline" onClick={() => exportImportIssues(importPreview.issues)} disabled={importing}>Descargar rechazados</button>}
              <button className="button ghost" onClick={() => { baseImport.current = null; setImportPreview(null); }} disabled={importing || readingImport}>Cancelar</button>
            </div>
            {importPreview.issues.length > 0 && (
              <div className="socios-import-issues">
                {importPreview.issues.slice(0, 8).map((issue) => (
                  <div key={`${issue.row}-${issue.dni}`}><strong>Fila {issue.row}</strong> · DNI {issue.dni || "vacío"} · {issue.reason}</div>
                ))}
                {importPreview.issues.length > 8 && <div>Y {importPreview.issues.length - 8} filas rechazadas más.</div>}
              </div>
            )}
          </div>
        </Card>
      )}

      <div className="socios-layout">
        <Card title={`Listado (${filteredRows.length} visibles · ${rows.length} cargados)`} right={lastUpdated ? <span className="socios-updated">Actualizado {formatDate(lastUpdated, true)}</span> : undefined}>
          {loading && rows.length === 0 ? <div className="socios-empty">Buscando hasta {PAGE_SIZE} coincidencias en toda la fuente...</div> : filteredRows.length === 0 ? <div className="socios-empty">No hay socios en la fuente seleccionada que coincidan con los filtros.</div> : (
            <div className="socios-table-wrap"><table className="table socios-table">
              <thead><tr><th>Socio</th><th>DNI</th><th>Origen</th><th>Residencia</th><th>Beneficios</th><th>Ficha</th><th></th></tr></thead>
              <tbody>{filteredRows.map((row) => {
                const activeAlert = isMemberAlertActive(row.alert, todayKey());
                return <tr key={row.dni} className={selectedDni === row.dni ? "selected" : ""}>
                  <td><strong>{displayName(row)}</strong>{activeAlert && <div className="socios-row-note">⚠ {row.alert?.message}</div>}</td>
                  <td className="socios-nowrap">{row.dni}</td>
                  <td><div className="socios-pills">{row.origins.map((origin) => <span key={origin}>{statusPill(originLabel(origin), origin === "MEMBERS" ? "ok" : "info")}</span>)}</div></td>
                  <td>{residencyLabel(row.profile.residencyStatus)}</td>
                  <td><div className="socios-pills">{hasActiveSubsidy(row) && statusPill("Subvencionado", "info")}{hasActiveBundle(row) && statusPill(`${row.memberData.active_bundle.remaining} viandas`, "ok")}{!hasActiveSubsidy(row) && !hasActiveBundle(row) && statusPill("Sin beneficio", "muted")}</div></td>
                  <td>{row.profile.profileStatus === "COMPLETO" ? statusPill("Completa", "ok") : statusPill("Incompleta", "warn")}</td>
                  <td><button className="button ghost socios-detail-button" onClick={() => openRow(row)}>{canManageMembers ? (row.existsInMembers ? "Ver / editar" : "Registrar ficha") : "Ver"}</button></td>
                </tr>;
              })}</tbody>
            </table></div>
          )}
          <div className="socios-pager"><span>Cada página contiene hasta {PAGE_SIZE} socios que ya cumplen todos los filtros y elimina DNIs duplicados.</span>{hasMore ? <button className="button outline" onClick={() => void loadMembers(false, originFilter)} disabled={loading}>{loading ? "Buscando coincidencias..." : `Cargar ${PAGE_SIZE} más`}</button> : <span className="socios-end">Fin de las coincidencias</span>}</div>
        </Card>
        {registration && canManageMembers ? (
          <RegisterMemberForm
            key={`${registration.profile.dni}-${registration.subsidizedData ? "subsidized" : "manual"}`}
            candidate={registration}
            onCancel={() => { setRegistration(null); setNotice(""); }}
            onRegister={registerMember}
          />
        ) : (
          <MemberDetail row={selected} onClose={() => setSelectedDni(null)} onSave={saveMember} onDelete={deleteMember} canEdit={canManageMembers} canDelete={canDeleteMembers} canReadAdministrativePayments={canReadAdministrativePayments} canReadLocation={canReadLocation}
            canReadContacts={canReadContacts} contactActor={canManageMembers && user ? { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" } : undefined} />
        )}
      </div>
    </div>
  );
}

function RegisterMemberForm({ candidate, onCancel, onRegister }: {
  candidate: RegistrationCandidate;
  onCancel: () => void;
  onRegister: (candidate: RegistrationCandidate, draft: MemberProfile, location: MemberLocation | null, contacts: MemberContacts) => Promise<void>;
}) {
  const [draft, setDraft] = useState<MemberProfile>(candidate.profile);
  const [contacts, setContacts] = useState(() => readMemberContacts());
  const [addressDraft, setAddressDraft] = useState<AddressDraft>(() => ({ text: formatMemberAddress(candidate.profile.address), location: null }));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving || addressDraft.resolving) return;
    setSaving(true);
    setMessage("");
    try {
      const address = addressFromDraft(addressDraft, candidate.profile.address);
      await onRegister(candidate, { ...draft, address }, addressDraft.location, readMemberContacts(contacts));
    } catch (registerError: any) {
      setMessage(registerError?.message || String(registerError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside className="panel socios-detail socios-register-panel">
      <div className="socios-detail-header">
        <div>
          <span>Alta en el padrón maestro</span>
          <h2>Registrar socio</h2>
          {candidate.subsidizedData && statusPill("Detectado en Gabinete Social", "info")}
        </div>
        <button className="button ghost socios-close" onClick={onCancel} aria-label="Cancelar registro">×</button>
      </div>
      {candidate.subsidizedData && (
        <div className="socios-source-notice">
          Encontramos este DNI en subvencionados y precargamos su nombre. Al guardar, quedará incorporado a Socios sin perder el beneficio ni sus retiros.
        </div>
      )}
      {message && <div className="socios-message error">{message}</div>}
      <form className="socios-edit-form" onSubmit={submit}>
        <label>
          <span>DNI *</span>
          <input
            className="input"
            inputMode="numeric"
            value={draft.dni}
            disabled={Boolean(candidate.subsidizedData)}
            onChange={(event) => setDraft({ ...draft, dni: event.target.value.replace(/\D/g, "").slice(0, 8) })}
            placeholder="Solo números, sin puntos"
          />
        </label>
        <div className="socios-edit-grid">
          <label><span>Nombre *</span><input className="input" value={draft.firstName} onChange={(event) => setDraft({ ...draft, firstName: event.target.value })} /></label>
          <label><span>Apellido *</span><input className="input" value={draft.lastName} onChange={(event) => setDraft({ ...draft, lastName: event.target.value })} /></label>
          <label><span>Fecha de nacimiento</span><input type="date" className="input" value={draft.birthDate} onChange={(event) => setDraft({ ...draft, birthDate: event.target.value })} /></label>
          <label><span>Sexo</span><input className="input" value={draft.sex ?? ""} onChange={(event) => setDraft({ ...draft, sex: event.target.value })} /></label>
        </div>
        <MemberAddressField draft={addressDraft} onChange={setAddressDraft} residency={draft.residencyStatus} disabled={saving} />
        <label>
          <span>Residencia</span>
          <select className="input" value={draft.residencyStatus} onChange={(event) => setDraft({ ...draft, residencyStatus: event.target.value as ResidencyStatus })}>
            <option value="SIN_VERIFICAR">Sin verificar</option>
            <option value="SAN_ISIDRO">San Isidro</option>
            <option value="FUERA_SAN_ISIDRO">Fuera de San Isidro</option>
          </select>
        </label>
        <MemberContactFields contacts={contacts} onChange={setContacts} disabled={saving} />
        <div className="socios-form-actions">
          <button className="button" disabled={saving || addressDraft.resolving}>{saving ? "Registrando..." : "Registrar en Socios"}</button>
          <button type="button" className="button outline" onClick={onCancel} disabled={saving}>Cancelar</button>
        </div>
      </form>
    </aside>
  );
}

function SummaryCard({ label, value, tone = "muted", active = false, onClick }: {
  label: string;
  value: string | number;
  tone?: "ok" | "warn" | "info" | "muted";
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      className={`socios-stat ${tone} ${onClick ? "filterable" : ""} ${active ? "active" : ""}`}
      onClick={onClick}
      aria-pressed={onClick ? active : undefined}
    >
      <span>{label}</span><strong>{value}</strong>
      {onClick && <small>{active ? "Filtro activo" : "Filtrar listado"}</small>}
    </button>
  );
}

function DetailItem({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="socios-detail-item"><span>{label}</span><strong>{value || "—"}</strong></div>;
}

function summarizeSales(sales: DocumentData[]): PurchaseSummary {
  const summary = emptyPurchaseSummary();
  sales.forEach((sale) => {
    if (sale?.voided) return;
    const dateKey = String(sale?.dateKey ?? "");
    summary.total += 1;
    if (dateKey && (!summary.firstDate || dateKey < summary.firstDate)) summary.firstDate = dateKey;
    if (dateKey && (!summary.lastDate || dateKey > summary.lastDate)) summary.lastDate = dateKey;
    if (sale?.paymentMethod === "EFECTIVO") summary.efectivo += 1;
    if (sale?.paymentMethod === "MP") summary.mercadoPago += 1;
    if (sale?.paymentMethod === "LOTE_PREPAGO") summary.lote += 1;
    if (sale?.paymentMethod === "SUBVENCIONADO") summary.subsidized += 1;
  });
  return summary;
}

function MemberDetail({ row, onClose, onSave, onDelete, canEdit, canDelete, canReadAdministrativePayments, canReadLocation, canReadContacts, contactActor }: {
  row: MemberRow | null;
  onClose: () => void;
  onSave: (row: MemberRow, draft: MemberProfile, location: MemberLocation | null) => Promise<void>;
  onDelete: (row: MemberRow) => Promise<void>;
  canEdit: boolean;
  canDelete: boolean;
  canReadAdministrativePayments: boolean;
  canReadLocation: boolean;
  canReadContacts: boolean;
  contactActor?: { uid: string; email: string; name: string };
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<MemberProfile | null>(null);
  const [addressDraft, setAddressDraft] = useState<AddressDraft>({ text: "", location: null });
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [message, setMessage] = useState("");
  const [activity, setActivity] = useState<PurchaseSummary | null>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [administrativePayments, setAdministrativePayments] = useState<AdministrativePayment[]>([]);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    setEditing(false);
    setDraft(row?.profile ?? null);
    setMessage("");
    if (!row) { setActivity(null); setAudit([]); setAdministrativePayments([]); return; }
    let active = true;
    setDetailsLoading(true);
    Promise.all([
      getDocs(query(collection(db, "sales"), where("member.id", "==", row.dni))),
      getDocs(query(collection(db, "member_audit"), where("dni", "==", row.dni))),
      canReadAdministrativePayments
        ? getDocs(query(collection(db, "administrative_payments"), where("member.dni", "==", row.dni)))
        : Promise.resolve(null),
    ]).then(([salesSnap, auditSnap, administrativePaymentsSnap]) => {
      if (!active) return;
      setActivity(summarizeSales(salesSnap.docs.map((snapshot) => snapshot.data())));
      setAudit(auditSnap.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() } as AuditEntry)).sort((a, b) => (asDate(b.createdAt)?.getTime() ?? 0) - (asDate(a.createdAt)?.getTime() ?? 0)));
      setAdministrativePayments(administrativePaymentsSnap ? administrativePaymentsSnap.docs
        .map((snapshot) => ({ id: snapshot.id, ...snapshot.data() } as AdministrativePayment))
        .sort((a, b) => (asDate(b.createdAt)?.getTime() ?? 0) - (asDate(a.createdAt)?.getTime() ?? 0)) : []);
    }).catch((detailError: any) => {
      if (active) setMessage(`No se pudo cargar la actividad: ${detailError?.message || String(detailError)}`);
    }).finally(() => { if (active) setDetailsLoading(false); });
    return () => { active = false; };
  }, [row?.dni, reloadToken, canReadAdministrativePayments]);

  if (!row) return <div className="panel socios-detail socios-detail-placeholder"><div className="socios-detail-icon">👤</div><strong>Seleccioná un socio</strong><span>Usá “Ver / editar” para consultar y administrar la ficha.</span></div>;

  const bundle = row.memberData?.active_bundle;
  const activeAlert = isMemberAlertActive(row.alert, todayKey());

  async function submitEdit(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || saving || addressDraft.resolving) return;
    setSaving(true); setMessage("");
    try {
      const address = addressFromDraft(addressDraft, draft.address);
      await onSave(row!, { ...draft, address }, addressDraft.location);
      setEditing(false);
      setMessage("✅ Cambios guardados y auditoría registrada.");
      setReloadToken((value) => value + 1);
    } catch (saveError: any) { setMessage(saveError?.message || String(saveError)); }
    finally { setSaving(false); }
  }

  async function remove() {
    setDeleting(true); setMessage("");
    try { await onDelete(row!); }
    catch (deleteError: any) { setMessage(deleteError?.message || String(deleteError)); }
    finally { setDeleting(false); }
  }

  return <aside className="panel socios-detail">
    <div className="socios-detail-header"><div><span>Ficha del socio</span><h2>{displayName(row)}</h2><div className="socios-pills">{row.profile.profileStatus === "COMPLETO" ? statusPill("Ficha completa", "ok") : statusPill("Ficha incompleta", "warn")}{activeAlert && statusPill("Alerta activa", "danger")}</div></div><button className="button ghost socios-close" onClick={onClose} aria-label="Cerrar ficha">×</button></div>
    {message && <div className={`socios-message ${message.startsWith("✅") ? "success" : "error"}`}>{message}</div>}

    {canEdit && editing && draft ? <form className="socios-edit-form" onSubmit={submitEdit}>
      <h3>Editar datos personales</h3><label><span>DNI (no editable)</span><input className="input" value={row.dni} disabled /></label>
      <div className="socios-edit-grid">
        <label><span>Nombre *</span><input className="input" value={draft.firstName} onChange={(event) => setDraft({ ...draft, firstName: event.target.value })} /></label>
        <label><span>Apellido *</span><input className="input" value={draft.lastName} onChange={(event) => setDraft({ ...draft, lastName: event.target.value })} /></label>
        <label><span>Fecha de nacimiento</span><input type="date" className="input" value={draft.birthDate} onChange={(event) => setDraft({ ...draft, birthDate: event.target.value })} /></label>
        <label><span>Sexo</span><input className="input" value={draft.sex ?? ""} onChange={(event) => setDraft({ ...draft, sex: event.target.value })} /></label>
      </div>
      <MemberAddressField draft={addressDraft} onChange={setAddressDraft} residency={draft.residencyStatus} disabled={saving}
        savedDni={canReadLocation && row.memberData?.georefStatus === "UBICADO" ? row.dni : undefined} />
      <label><span>Residencia</span><select className="input" value={draft.residencyStatus} onChange={(event) => setDraft({ ...draft, residencyStatus: event.target.value as ResidencyStatus })}><option value="SIN_VERIFICAR">Sin verificar</option><option value="SAN_ISIDRO">San Isidro</option><option value="FUERA_SAN_ISIDRO">Fuera de San Isidro</option></select></label>
      <div className="socios-form-actions"><button className="button" disabled={saving || addressDraft.resolving}>{saving ? "Guardando..." : "Guardar cambios"}</button><button type="button" className="button outline" onClick={() => { setEditing(false); setDraft(row.profile); }} disabled={saving}>Cancelar</button></div>
    </form> : <section>
      <div className="socios-section-heading"><h3>Datos personales</h3>{canEdit && row.existsInMembers && (
        <button className="button outline socios-small-button" onClick={() => {
          setDraft(row.profile);
          setAddressDraft({ text: formatMemberAddress(row.profile.address), location: null });
          setEditing(true);
        }}>Editar</button>
      )}</div>
      <div className="socios-detail-grid">
        <DetailItem label="DNI" value={row.dni} />
        <DetailItem label="Nacimiento" value={formatDateKey(row.profile.birthDate)} />
        <DetailItem label="Sexo" value={row.profile.sex || "—"} />
        <DetailItem label="Domicilio" value={addressLabel(row.profile)} />
        <DetailItem label="Residencia" value={residencyLabel(row.profile.residencyStatus)} />
        {row.existsInMembers && <DetailItem label="Ubicación" value={row.memberData?.georefStatus === "UBICADO"
          ? row.memberData.georefSource === "MANUAL" ? "Ubicado manualmente" : "Ubicado con GeoRef"
          : row.memberData?.georefNote || "Pendiente de ubicación"} />}
      </div>
    </section>}

    {canReadContacts && row.existsInMembers && <MemberContactsSection key={row.dni} dni={row.dni} actor={contactActor} />}
    <section><h3>Beneficios</h3><div className="socios-detail-grid"><DetailItem label="Subvención" value={hasActiveSubsidy(row) ? "Activa" : row.subsidizedData ? "Inactiva o vencida" : "No registrada"} /><DetailItem label="Vencimiento subvención" value={formatDate(row.subsidizedData?.expiresAt)} /><DetailItem label="Retiros subvencionados" value={Number(row.subsidizedData?.totalWithdrawals ?? 0)} /><DetailItem label="Lote" value={hasActiveBundle(row) ? "Activo" : bundle ? "Agotado o vencido" : "No registrado"} /><DetailItem label="Viandas disponibles" value={Number(bundle?.remaining ?? 0)} /><DetailItem label="Vencimiento lote" value={formatDate(bundle?.expiresAt)} /></div></section>
    <section><h3>Alerta</h3>{activeAlert ? <div className={`socios-alert ${row.alert?.level === "IMPORTANTE" ? "important" : ""}`}><strong>{row.alert?.level === "IMPORTANTE" ? "Importante" : "Información"}</strong><p>{row.alert?.message}</p><span>Vigencia: {row.alert?.validUntil ? formatDateKey(row.alert.validUntil) : "sin vencimiento"}</span></div> : <div className="socios-muted-box">No tiene alertas activas.</div>}</section>
    <section><h3>Actividad registrada</h3>{detailsLoading ? <div className="socios-muted-box">Cargando actividad de este socio...</div> : activity ? <div className="socios-detail-grid"><DetailItem label="Compras totales" value={activity.total} /><DetailItem label="Primera compra" value={formatDateKey(activity.firstDate)} /><DetailItem label="Última compra" value={formatDateKey(activity.lastDate)} /><DetailItem label="Efectivo" value={activity.efectivo} /><DetailItem label="Mercado Pago" value={activity.mercadoPago} /><DetailItem label="Usos de lote" value={activity.lote} /><DetailItem label="Retiros subvencionados" value={activity.subsidized} /></div> : null}</section>
    {canReadAdministrativePayments && <section><h3>Cuotas y Servicios</h3>{detailsLoading ? <div className="socios-muted-box">Cargando cuotas y servicios...</div> : administrativePayments.length ? <div className="socios-payment-list">{administrativePayments.slice(0, 20).map((payment) => <div key={payment.id} className={payment.status === "VOID" ? "void" : ""}><div><strong>{administrativePaymentConcepts(payment)}</strong><span>{CENTER_LABELS[payment.centerId]} · Recibo {payment.receiptNumber}{payment.pricingResidency ? ` · ${residencyLabel(payment.pricingResidency)}` : ""}</span>{payment.items.map((item, index) => <span key={`${item.concept}-${item.detail}-${index}`}>{administrativeItemPeriod(item)} · {formatMoney(item.amount)}</span>)}</div><div><strong>{formatMoney(Number(payment.totalAmount || 0))}</strong><span>{payment.paymentMethod === "MP" ? "Pago virtual" : "Efectivo"} · {formatDate(payment.createdAt, true)}</span>{payment.status === "VOID" && <small>Anulado: {payment.voidReason || "sin motivo informado"}</small>}</div></div>)}</div> : <div className="socios-muted-box">No tiene cuotas ni servicios registrados.</div>}</section>}
    <section><h3>Carnets vinculados</h3>{row.qrCodes.length ? <div className="socios-code-list">{row.qrCodes.map((code) => <code key={code}>{code}</code>)}</div> : <div className="socios-muted-box">No tiene códigos QR antiguos vinculados.</div>}</section>
    <section><h3>Trazabilidad</h3><div className="socios-detail-grid"><DetailItem label="Alta" value={formatDate(row.memberData?.createdAt || row.subsidizedData?.createdAt, true)} /><DetailItem label="Creada por" value={row.memberData?.createdBy?.email || row.memberData?.createdBy?.name || "—"} /><DetailItem label="Última actualización" value={formatDate(row.memberData?.updatedAt, true)} /><DetailItem label="Actualizada por" value={row.memberData?.updatedBy?.email || row.memberData?.updatedBy?.name || "—"} /></div>{audit.length > 0 && <div className="socios-audit-list">{audit.slice(0, 8).map((entry) => <div key={entry.id}><strong>{entry.action === "CREATE" ? "Alta" : entry.action === "UPDATE" ? "Edición" : entry.action === "IMPORT" ? "Importación Excel" : "Eliminación"}</strong><span>{entry.actor?.email || entry.actor?.name || "Usuario sin identificar"} · {formatDate(entry.createdAt, true)}</span></div>)}</div>}</section>
    {canDelete && row.existsInMembers && <section className="socios-danger-zone"><h3>Eliminar del padrón</h3><p>Se conservarán las ventas históricas. La eliminación quedará registrada con tu usuario.</p><button className="button danger" onClick={() => void remove()} disabled={deleting}>{deleting ? "Eliminando..." : `Eliminar socio ${row.dni}`}</button></section>}
  </aside>;
}
