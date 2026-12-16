import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { collection, doc, onSnapshot, runTransaction, serverTimestamp } from "firebase/firestore";
import { db } from "../firebase";
import { MEMBER_CONTACT_FIELDS, memberContactKeys, readMemberContacts, sameMemberContacts } from "../lib/memberContacts";
import type { MemberContacts } from "../lib/memberContacts";

export function MemberContactFields({ contacts, onChange, disabled }: {
  contacts: MemberContacts;
  onChange: (contacts: MemberContacts) => void;
  disabled: boolean;
}) {
  return <fieldset className="socios-contact-fields">
    <legend>Datos de contacto</legend>
    <div className="socios-edit-grid">
      {memberContactKeys.map((key) => (
        <label key={key}>
          <span>{MEMBER_CONTACT_FIELDS[key]}</span>
          <input className="input" type={key === "mobile" || key === "emergencyMobile" ? "tel" : "text"}
            maxLength={200} disabled={disabled} value={contacts[key]}
            onChange={(event) => onChange({ ...contacts, [key]: event.target.value })} />
        </label>
      ))}
    </div>
  </fieldset>;
}

export function MemberContactsSection({ dni, actor }: {
  dni: string;
  actor?: { uid: string; email: string; name: string };
}) {
  const [contacts, setContacts] = useState<MemberContacts>();
  const [editing, setEditing] = useState<{ before: MemberContacts; values: MemberContacts } | null>(null);
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => onSnapshot(doc(db, "member_contacts", dni), (snapshot) => {
    setContacts(readMemberContacts(snapshot.data()));
  }, () => {
    setStatus("No se pudieron consultar los datos de contacto.");
  }), [dni]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || !actor || saving) return;
    setSaving(true);
    setStatus("");
    const values = readMemberContacts(editing.values);
    try {
      await runTransaction(db, async (transaction) => {
        const contactRef = doc(db, "member_contacts", dni);
        const snapshot = await transaction.get(contactRef);
        const current = readMemberContacts(snapshot.data());
        if (!sameMemberContacts(editing.before, current)) {
          throw new Error("Los datos se actualizaron mientras editabas. Cancelá y volvé a abrir la edición.");
        }
        if (sameMemberContacts(values, current)) return;
        transaction.set(contactRef, { ...values, updatedAt: serverTimestamp() });
        transaction.set(doc(collection(db, "member_audit")), {
          dni, actor, action: "UPDATE", source: "CONTACTS", createdAt: serverTimestamp(),
        });
      });
      setContacts(values);
      setEditing(null);
      setStatus("Datos de contacto guardados.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "No se pudieron guardar los datos de contacto.");
    } finally {
      setSaving(false);
    }
  }

  return <section>
    {editing ? (
      <form className="socios-edit-form" onSubmit={save}>
        <MemberContactFields contacts={editing.values} disabled={saving}
          onChange={(values) => setEditing({ ...editing, values })} />
        <div className="socios-form-actions">
          <button className="button" disabled={saving}>{saving ? "Guardando…" : "Guardar contactos"}</button>
          <button type="button" className="button outline" disabled={saving} onClick={() => { setEditing(null); setStatus(""); }}>Cancelar</button>
        </div>
      </form>
    ) : (
      <>
        <div className="socios-section-heading"><h3>Datos de contacto</h3>
          {actor && contacts && <button type="button" className="button outline socios-small-button"
            onClick={() => { setStatus(""); setEditing({ before: contacts, values: contacts }); }}>Editar contactos</button>}
        </div>
        {contacts ? <div className="socios-detail-grid">
          {memberContactKeys.map((key) => (
            <div className="socios-detail-item" key={key}>
              <span>{MEMBER_CONTACT_FIELDS[key]}</span>
              <strong>{contacts[key] || "—"}</strong>
            </div>
          ))}
        </div> : !status && <p className="socios-muted-box">Cargando datos de contacto…</p>}
      </>
    )}
    {status && <p role="status" className="socios-muted-box">{status}</p>}
  </section>;
}
