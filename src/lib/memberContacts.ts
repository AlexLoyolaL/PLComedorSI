export const MEMBER_CONTACT_FIELDS = {
  mobile: "Celular del socio",
  emergencyName: "Contacto de emergencia",
  emergencyRelationship: "Parentesco",
  emergencyMobile: "Celular del contacto de emergencia",
} as const;

export type MemberContacts = Record<keyof typeof MEMBER_CONTACT_FIELDS, string>;
export const memberContactKeys = Object.keys(MEMBER_CONTACT_FIELDS) as (keyof MemberContacts)[];

export function readMemberContacts(data?: Partial<Record<keyof MemberContacts, unknown>>): MemberContacts {
  return {
    mobile: String(data?.mobile ?? "").trim(),
    emergencyName: String(data?.emergencyName ?? "").trim(),
    emergencyRelationship: String(data?.emergencyRelationship ?? "").trim(),
    emergencyMobile: String(data?.emergencyMobile ?? "").trim(),
  };
}

export function hasMemberContacts(contacts: MemberContacts) {
  return memberContactKeys.some((key) => Boolean(contacts[key]));
}

export function sameMemberContacts(first: MemberContacts, second: MemberContacts) {
  return memberContactKeys.every((key) => first[key] === second[key]);
}
