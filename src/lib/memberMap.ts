import { collection, doc, getCountFromServer, getDoc, getDocs, query, where } from "firebase/firestore";
import { db } from "../firebase";
import { CENTER_IDS, isCenterId } from "./centers";
import type { CenterId } from "./centers";
import { validGeoPoint } from "./memberGeoref";
import type { GeoPoint } from "./memberGeoref";
import { memberProfileFromData } from "./members";
import type { MemberProfile } from "./members";

const DNI = /^\d{7,8}$/;

type StoredLocation = GeoPoint & { source: "GEOREF" | "MANUAL" };
export type MappedMember = StoredLocation & { dni: string };
export type CenterActivity = {
  daysByMember: Map<string, Set<string>>;
  diningOperations: number;
  servicePayments: number;
};

export async function loadMappedMembers() {
  const [locations, total] = await Promise.all([
    getDocs(collection(db, "member_geocodes")),
    getCountFromServer(collection(db, "members")),
  ]);
  const members: MappedMember[] = [];
  for (const snapshot of locations.docs) {
    const point = storedLocation(snapshot.data());
    if (DNI.test(snapshot.id) && point) members.push({ dni: snapshot.id, ...point });
  }
  return { members, total: total.data().count };
}

function storedLocation(data?: Record<string, unknown>): StoredLocation | null {
  if (!data || (data.source !== "GEOREF" && data.source !== "MANUAL") || !validGeoPoint(data.lat, data.lon)) return null;
  return { lat: Number(data.lat), lon: Number(data.lon), source: data.source };
}

export async function loadMemberLocation(dni: string) {
  return storedLocation((await getDoc(doc(db, "member_geocodes", dni))).data());
}

export async function loadMappedMemberProfile(dni: string): Promise<MemberProfile | null> {
  const snapshot = await getDoc(doc(db, "members", dni));
  return snapshot.exists() ? memberProfileFromData(dni, snapshot.data()) : null;
}

export async function loadCenterActivity(from: string, to: string) {
  const period = (name: string) => query(collection(db, name), where("dateKey", ">=", from), where("dateKey", "<=", to));
  const [sales, payments] = await Promise.all([getDocs(period("sales")), getDocs(period("administrative_payments"))]);
  const centers = new Map<CenterId, CenterActivity>();
  for (const id of CENTER_IDS) centers.set(id, { daysByMember: new Map(), diningOperations: 0, servicePayments: 0 });

  function register(centerId: CenterId, dni: string, date: string, kind: "diningOperations" | "servicePayments") {
    if (!DNI.test(dni)) return;
    const activity = centers.get(centerId);
    if (!activity) return;
    const days = activity.daysByMember.get(dni) ?? new Set<string>();
    days.add(date);
    activity.daysByMember.set(dni, days);
    activity[kind]++;
  }
  for (const snapshot of sales.docs) {
    const sale = snapshot.data();
    if (!sale.voided && !sale.manual) {
      register("PUERTO_LIBRE", String(sale.member?.id ?? ""), sale.dateKey, "diningOperations");
    }
  }
  for (const snapshot of payments.docs) {
    const payment = snapshot.data();
    if (payment.status === "ACTIVE" && isCenterId(payment.centerId)) {
      register(payment.centerId, String(payment.member?.dni ?? ""), payment.dateKey, "servicePayments");
    }
  }
  return centers;
}

export function groupMappedMembers(members: MappedMember[]) {
  const groups = new Map<string, GeoPoint & { members: MappedMember[] }>();
  for (const member of members) {
    const key = `${member.lat}|${member.lon}`;
    const group = groups.get(key) ?? { lat: member.lat, lon: member.lon, members: [] };
    group.members.push(member);
    groups.set(key, group);
  }
  return [...groups.values()];
}
