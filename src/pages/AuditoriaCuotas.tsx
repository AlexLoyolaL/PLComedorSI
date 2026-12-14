import { useEffect, useState } from "react";
import { collection, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { db } from "../firebase";
import { administrativeTodayKey } from "../lib/administrativePayments";
import type { AdministrativeClosure } from "../lib/administrativeClosures";
import { administrativeClosureMoney as money, downloadAdministrativeClosurePdf } from "../lib/administrativeClosurePdf";
import { CENTER_IDS, CENTER_LABELS } from "../lib/centers";
import { Card } from "../ui/Card";

export default function AuditoriaCuotas() {
  const [month, setMonth] = useState(() => administrativeTodayKey().slice(0, 7));
  const [center, setCenter] = useState("");
  const [history, setHistory] = useState<{ month: string; rows: AdministrativeClosure[] }>();
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");

  useEffect(() => {
    setError("");
    setDownloadError("");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return;
    const closures = query(collection(db, "administrative_closures"),
      where("dateKey", ">=", `${month}-01`), where("dateKey", "<=", `${month}-31`), orderBy("dateKey", "desc"));
    return onSnapshot(closures, (snapshot) => {
      setHistory({ month, rows: snapshot.docs.map((record) => ({ ...record.data(), id: record.id }) as AdministrativeClosure) });
    }, () => setError("No se pudieron consultar las rendiciones de Cuotas y Servicios."));
  }, [month]);

  const rows = history?.month === month ? history.rows.filter((row) => !center || row.centerId === center) : [];

  function download(closure: AdministrativeClosure) {
    setDownloadError("");
    try {
      downloadAdministrativeClosurePdf(closure);
    } catch {
      setDownloadError("No se pudo descargar el PDF. Volvé a intentar.");
    }
  }

  return <Card title="Rendiciones de Cuotas y Servicios">
    <div className="cobros-rendicion-toolbar">
      <label><span>Mes de rendición</span><input className="input" type="month" value={month} onChange={(event) => setMonth(event.target.value)} /></label>
      <label><span>Sede</span><select className="input" value={center} onChange={(event) => setCenter(event.target.value)}>
        <option value="">Todas las sedes</option>
        {CENTER_IDS.map((id) => <option key={id} value={id}>{CENTER_LABELS[id]}</option>)}
      </select></label>
    </div>
    {downloadError && <p className="socios-message error" role="alert">{downloadError}</p>}
    {error ? <p className="socios-message error" role="alert">{error}</p>
      : !month ? <p className="socios-muted-box">Elegí un mes para consultar sus cierres.</p>
        : history?.month !== month ? <p role="status">Consultando rendiciones…</p>
          : rows.length === 0 ? <p className="socios-muted-box">No hay rendiciones cerradas en ese mes y sede.</p>
            : <div className="cobros-table-wrap"><table className="table">
              <thead><tr><th>Fecha</th><th>Sede</th><th>Responsable</th><th>Comprobantes</th><th>Esperado</th><th>Rendido</th><th>Diferencia</th><th>Documento</th></tr></thead>
              <tbody>{rows.map((row) => <tr key={row.id}>
                <td>{row.dateKey.split("-").reverse().join("/")}</td><td>{CENTER_LABELS[row.centerId]}</td>
                <td>{row.closedBy?.name || row.closedBy?.email || "—"}</td><td>{row.paymentsCount}</td>
                <td>{money(row.expected.total)}</td><td>{money(row.counted.total)}</td><td>{money(row.difference.total)}</td>
                <td><button type="button" className="button outline" onClick={() => download(row)}>Descargar PDF</button></td>
              </tr>)}</tbody>
            </table></div>}
  </Card>;
}
