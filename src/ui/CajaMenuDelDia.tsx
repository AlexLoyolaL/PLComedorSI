import { useEffect, useState } from "react";
import { doc, onSnapshot, serverTimestamp, setDoc } from "firebase/firestore";
import { db } from "../firebase";
import { useAuth } from "../state/AuthContext";
import { Card } from "./Card";

export default function CajaMenuDelDia({ day }: { day: string }) {
  const { user, role } = useAuth();
  const canEdit = role === "root" || role === "administrador" || role === "administrativo";
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => onSnapshot(doc(db, "daily_meal_menu", day), (snapshot) => {
    const saved = snapshot.data()?.text;
    setText(typeof saved === "string" ? saved : "");
    setLoaded(true);
  }, () => setMessage("No se pudo consultar el menú del día.")), [day]);

  async function saveMenu(event: React.FormEvent) {
    event.preventDefault();
    if (!canEdit || !user || draft === null || saving) return;
    setSaving(true);
    setMessage("");
    try {
      const value = draft.trim();
      await setDoc(doc(db, "daily_meal_menu", day), { text: value, updatedAt: serverTimestamp(), updatedBy: user.uid });
      setText(value);
      setDraft(null);
      setMessage("Menú del día guardado.");
    } catch {
      setMessage("No se pudo guardar el menú. Volvé a intentar.");
    } finally {
      setSaving(false);
    }
  }

  return <Card title="Menú del día" right={canEdit && loaded && draft === null && (
    <button type="button" className="button outline" onClick={() => { setDraft(text); setMessage(""); }}>Editar menú</button>
  )}>
    {draft === null ? <p className="caja-menu-text">{text || (loaded ? "Todavía no se cargó el menú de hoy." : message ? "" : "Consultando menú…")}</p> : (
      <form className="cobros-form" onSubmit={saveMenu}>
        <label><span>Comida de hoy</span><textarea className="input" rows={3} maxLength={600} value={draft} disabled={saving}
          onChange={(event) => setDraft(event.target.value)} placeholder="Ej. Menú: pollo al horno. Veggie: tarta de verduras." /></label>
        <div className="caja-menu-actions">
          <button type="submit" className="button" disabled={saving}>{saving ? "Guardando…" : "Guardar menú"}</button>
          <button type="button" className="button outline" disabled={saving} onClick={() => setDraft(null)}>Cancelar</button>
        </div>
      </form>
    )}
    {message && <p className="caja-menu-text" role="status">{message}</p>}
  </Card>;
}
