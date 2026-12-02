import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import leafletStyles from "leaflet/dist/leaflet.css?raw";
import { CENTER_IDS, CENTER_LABELS } from "../lib/centers";
import type { CenterId } from "../lib/centers";
import { administrativeTodayKey } from "../lib/administrativePayments";
import { loadCenterActivity, loadMappedMembers } from "../lib/memberMap";
import { MEMBER_DENSITY_RADIUS_METERS } from "../lib/memberHeatmap";
import type { MappedMember } from "../lib/memberMap";
import { Card } from "../ui/Card";
import MemberLocationsMap from "../ui/MemberLocationsMap";

const formatNumber = new Intl.NumberFormat("es-AR");

export default function MapaSocios({ onOpenProfile }: { onOpenProfile: (dni: string) => void }) {
  const [members, setMembers] = useState<MappedMember[]>([]);
  const [view, setView] = useState<"points" | "heat">("points");
  const [totalMembers, setTotalMembers] = useState<number>();
  const [mapBusy, setMapBusy] = useState(true);
  const [mapError, setMapError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [from, setFrom] = useState(() => administrativeTodayKey(new Date(Date.now() - 29 * 86400000)));
  const [to, setTo] = useState(administrativeTodayKey);
  const [center, setCenter] = useState<CenterId | "TODAS">("TODAS");
  const [repeated, setRepeated] = useState(false);
  const [activity, setActivity] = useState<{ from: string; to: string; centers: Awaited<ReturnType<typeof loadCenterActivity>> }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void loadMappedMembers().then(({ members, total }) => {
      if (!active) return;
      setMembers(members);
      setTotalMembers(total);
    }).catch(() => {
      if (active) setMapError("No se pudieron consultar las ubicaciones guardadas en el padrón.");
    }).finally(() => {
      if (active) setMapBusy(false);
    });
    return () => { active = false; };
  }, [refresh]);

  async function queryActivity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
    if (!(days >= 1 && days <= 93)) {
      setError("Elegí un período de hasta 93 días con Desde anterior o igual a Hasta.");
      return;
    }
    setBusy(true);
    try {
      setActivity({ from, to, centers: await loadCenterActivity(from, to) });
    } catch {
      setError("No se pudo consultar la actividad. Verificá la conexión e intentá de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  const visible = useMemo(() => {
    if (!activity || center === "TODAS") return members;
    const daysByMember = activity.centers.get(center)?.daysByMember;
    return members.filter(({ dni }) => (daysByMember?.get(dni)?.size ?? 0) >= (repeated ? 2 : 1));
  }, [members, activity, center, repeated]);
  const mappedDnis = useMemo(() => new Set(members.map(({ dni }) => dni)), [members]);
  const pendingMembers = Math.max(0, (totalMembers ?? 0) - members.length);

  return (
    <div className="mapa-socios">
      <style>{leafletStyles}</style>
      <header className="socios-heading">
        <div>
          <h1>Mapa de socios</h1>
          <p>Domicilios de socios y actividad registrada por sede.</p>
        </div>
      </header>
      <div className="mapa-socios-layout">
        <Card title="Domicilios y sedes">
          <div className="mapa-view-options" role="group" aria-label="Vista del mapa">
            <button type="button" className={`button ${view === "points" ? "primary" : "outline"}`}
              aria-pressed={view === "points"} onClick={() => setView("points")}>Domicilios</button>
            <button type="button" className={`button ${view === "heat" ? "primary" : "outline"}`}
              aria-pressed={view === "heat"} onClick={() => setView("heat")}>Mapa de calor</button>
          </div>
          <div className="mapa-socios-legend">
            {view === "points" ? <span><i className="mapa-legend-socios" /> Hacé clic en un punto para ver la ficha</span> :
              <span>Menor concentración <i className="mapa-legend-heat" /> Mayor concentración</span>}
            <span><i className="mapa-legend-sede" /> Predio Puerto Libre</span>
            <strong>{formatNumber.format(visible.length)} socios en el mapa</strong>
          </div>
          <MemberLocationsMap members={visible} view={view} onOpenProfile={onOpenProfile} />
          {view === "heat" && (
            <p className="mapa-socios-help">
              Los colores comparan cuántos socios viven a unos {MEMBER_DENSITY_RADIUS_METERS} m de cada punto.
              La escala se ajusta al área visible cuando movés el mapa o hacés zoom.
            </p>
          )}
          <p className="mapa-socios-help">Anexo 19 y Centro 35 aparecen en el resumen de actividad. Sus ubicaciones están pendientes.</p>
        </Card>
        <aside className="mapa-socios-sidebar">
          <Card title="Domicilios del padrón">
            <div className="mapa-socios-controls">
              {mapBusy && <p className="mapa-socios-help">Consultando el padrón…</p>}
              {mapError && <div className="socios-message error" role="alert">{mapError}</div>}
              {totalMembers !== undefined && (
                <>
                  <strong>{formatNumber.format(members.length)} {members.length === 1 ? "socio ubicado" : "socios ubicados"}</strong>
                  <p className="mapa-socios-help">{formatNumber.format(pendingMembers)} {pendingMembers === 1 ? "ficha pendiente" : "fichas pendientes"} de ubicación</p>
                </>
              )}
              {!mapBusy && !mapError && !members.length && (
                <p className="mapa-socios-help">Para agregar domicilios al mapa, registrá la ubicación con GeoRef o marcala manualmente en la ficha del socio.</p>
              )}
              <button type="button" className="button outline" disabled={mapBusy} onClick={() => {
                setMapBusy(true);
                setMapError("");
                setRefresh((value) => value + 1);
              }}>Actualizar padrón</button>
            </div>
          </Card>
          <Card title="Actividad por sede">
            <form className="mapa-socios-controls" onSubmit={queryActivity}>
              <div className="cobros-two-cols">
                <label><span>Desde</span><input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} required /></label>
                <label><span>Hasta</span><input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} required /></label>
              </div>
              <button className="button" disabled={busy}>{busy ? "Consultando…" : "Consultar actividad"}</button>
              {error && <div className="socios-message error" role="alert">{error}</div>}
            </form>
            {activity && (
              <div className="mapa-socios-controls mapa-activity-result">
                <strong>Período consultado {activity.from} a {activity.to}</strong>
                <label>
                  <span>Filtrar el mapa por sede</span>
                  <select className="input" value={center} onChange={(e) => setCenter(e.target.value as typeof center)}>
                    <option value="TODAS">Todos los domicilios</option>
                    {CENTER_IDS.map((id) => <option key={id} value={id}>{CENTER_LABELS[id]}</option>)}
                  </select>
                </label>
                {center !== "TODAS" && <label className="mapa-socios-check"><input type="checkbox" checked={repeated} onChange={(e) => setRepeated(e.target.checked)} /> Solo socios con actividad en 2 o más días</label>}
                <dl className="mapa-center-summary">
                  {CENTER_IDS.map((id) => {
                    const item = activity.centers.get(id);
                    if (!item) return null;
                    const located = [...item.daysByMember.keys()].filter((dni) => mappedDnis.has(dni)).length;
                    return <div key={id}>
                      <dt>{CENTER_LABELS[id]}</dt>
                      <dd>{formatNumber.format(item.daysByMember.size)} socios con actividad ({formatNumber.format(located)} ubicados)</dd>
                      <dd>{id === "PUERTO_LIBRE" && `${formatNumber.format(item.diningOperations)} operaciones de comedor · `}{formatNumber.format(item.servicePayments)} pagos de cuotas y servicios</dd>
                    </div>;
                  })}
                </dl>
              </div>
            )}
            <p className="mapa-socios-help">El recuento usa operaciones de Caja y pagos vigentes. La asistencia requiere un registro propio.</p>
          </Card>
        </aside>
      </div>
    </div>
  );
}
