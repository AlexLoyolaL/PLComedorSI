export type ResidencyStatus = "SAN_ISIDRO" | "FUERA_SAN_ISIDRO" | "SIN_VERIFICAR";

export type MemberAddress = {
  street: string;
  number: string;
  locality: string;
  department?: string;
  province?: string;
};

export type MemberProfile = {
  dni: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  sex?: string;
  address: MemberAddress;
  residencyStatus: ResidencyStatus;
  profileStatus: "COMPLETO" | "INCOMPLETO";
};

export type MemberAlert = {
  dni: string;
  active: boolean;
  message: string;
  level: "INFO" | "IMPORTANTE";
  validUntil?: string | null;
  createdAt?: any;
  createdBy?: { uid?: string; email?: string; name?: string };
  updatedAt?: any;
  updatedBy?: { uid?: string; email?: string; name?: string };
  removedAt?: any;
  removedBy?: { uid?: string; email?: string; name?: string };
};

export function emptyMemberProfile(dni = ""): MemberProfile {
  return {
    dni,
    firstName: "",
    lastName: "",
    birthDate: "",
    sex: "",
    address: { street: "", number: "", locality: "" },
    residencyStatus: "SIN_VERIFICAR",
    profileStatus: "INCOMPLETO",
  };
}

export function normalizeResidencyStatus(value: unknown): ResidencyStatus {
  return value === "SAN_ISIDRO" || value === "FUERA_SAN_ISIDRO" ? value : "SIN_VERIFICAR";
}

export function memberProfileFromData(dni: string, data?: any): MemberProfile {
  const firstName = String(data?.firstName ?? data?.name ?? "");
  const lastName = String(data?.lastName ?? "");
  const birthDate = String(data?.birthDate ?? "");
  const sex = String(data?.sex ?? "");
  const address = {
    street: String(data?.address?.street ?? ""),
    number: String(data?.address?.number ?? ""),
    locality: String(data?.address?.locality ?? ""),
    department: String(data?.address?.department ?? ""),
    province: String(data?.address?.province ?? ""),
  };
  const residencyStatus = normalizeResidencyStatus(data?.residencyStatus);
  const complete = Boolean(
    firstName.trim()
    && lastName.trim()
    && birthDate
    && address.street.trim()
    && address.number.trim()
    && address.locality.trim()
    && residencyStatus !== "SIN_VERIFICAR"
  );

  return {
    dni,
    firstName,
    lastName,
    birthDate,
    sex,
    address,
    residencyStatus,
    profileStatus: complete ? "COMPLETO" : "INCOMPLETO",
  };
}

export function isMemberAlertActive(alert: MemberAlert | null, dateKey: string): boolean {
  return Boolean(alert?.active && (!alert.validUntil || alert.validUntil >= dateKey));
}

export function residencyLabel(status: ResidencyStatus) {
  if (status === "SAN_ISIDRO") return "Domicilio en San Isidro";
  if (status === "FUERA_SAN_ISIDRO") return "Domicilio fuera de San Isidro";
  return "Domicilio sin verificar";
}

export function formatMemberAddress(address: MemberAddress) {
  return [[address.street, address.number].filter(Boolean).join(" "), address.locality, address.department, address.province]
    .filter(Boolean).join(", ");
}

export function sameMemberAddress(a: MemberAddress, b: MemberAddress) {
  const key = (value?: string) => (value ?? "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleUpperCase("es-AR").replace(/\s+/g, " ");
  return key(a.street) === key(b.street) && key(a.number) === key(b.number) && key(a.locality) === key(b.locality)
    && key(a.department) === key(b.department) && key(a.province) === key(b.province);
}
