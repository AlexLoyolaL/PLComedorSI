import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import L from "leaflet";
import { PUERTO_LIBRE_POINT } from "../lib/memberGeoref";
import { countNearbyMembers, MEMBER_DENSITY_RADIUS_METERS, memberDensityColors } from "../lib/memberHeatmap";
import { groupMappedMembers, loadMappedMemberProfile } from "../lib/memberMap";
import type { MappedMember } from "../lib/memberMap";
import { formatMemberAddress, residencyLabel } from "../lib/members";
import type { MemberProfile } from "../lib/members";

const puertoLibre = L.latLng(PUERTO_LIBRE_POINT.lat, PUERTO_LIBRE_POINT.lon);
const numberFormat = new Intl.NumberFormat("es-AR");
type LocationGroup = ReturnType<typeof groupMappedMembers>[number];
type SelectedLocation = { container: HTMLElement; popup: L.Popup; members: MappedMember[] };

function addHeatmap(map: L.Map, groups: LocationGroup[]) {
  const canvas = L.DomUtil.create("canvas", "leaflet-layer leaflet-zoom-hide mapa-heat-layer", map.getPanes().overlayPane);
  const context = canvas.getContext("2d");
  if (!context) {
    canvas.remove();
    return;
  }
  const ctx = context;

  function draw() {
    const size = map.getSize();
    if (!size.x || !size.y) return;
    const center = size.divideBy(2);
    const metersPerPixel = map.distance(map.containerPointToLatLng(center), map.containerPointToLatLng(center.add([1, 0])));
    const radiusPixels = MEMBER_DENSITY_RADIUS_METERS / metersPerPixel;
    const step = Math.max(1, Math.min(5, Math.floor(radiusPixels)));
    const radius = Math.max(0.75, radiusPixels / step);
    const width = Math.ceil(size.x / step);
    const height = Math.ceil(size.y / step);
    const offset = radius * step;
    const bounds = L.bounds([-offset, -offset], size.add([offset + step, offset + step]));
    const points = [];
    for (const { lat, lon, members } of groups) {
      const point = map.latLngToContainerPoint([lat, lon]);
      if (bounds.contains(point)) points.push({ x: point.x / step - 0.5, y: point.y / step - 0.5, count: members.length });
    }
    canvas.width = width;
    canvas.height = height;
    canvas.style.width = `${width * step}px`;
    canvas.style.height = `${height * step}px`;
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    const counts = countNearbyMembers(points, width, height, radius);
    const image = ctx.createImageData(width, height);
    image.data.set(memberDensityColors(counts));
    ctx.putImageData(image, 0, 0);
  }

  let frame = 0;
  function scheduleDraw() {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  }
  map.on("moveend resize", scheduleDraw);
  draw();
  return () => {
    map.off("moveend resize", scheduleDraw);
    window.cancelAnimationFrame(frame);
    canvas.remove();
  };
}

function MemberPopup({ members, onOpenProfile }: { members: MappedMember[]; onOpenProfile: (dni: string) => void }) {
  const [selectedDni, setSelectedDni] = useState(members[0].dni);
  return (
    <div className="mapa-member-popup">
      {members.length > 1 && (
        <label>
          <strong>{numberFormat.format(members.length)} socios en este punto</strong>
          <select value={selectedDni} onChange={(event) => setSelectedDni(event.target.value)}>
            {members.map(({ dni }) => <option key={dni} value={dni}>DNI {dni}</option>)}
          </select>
        </label>
      )}
      <PopupProfile key={selectedDni} member={members.find(({ dni }) => dni === selectedDni) ?? members[0]} onOpenProfile={onOpenProfile} />
    </div>
  );
}

function PopupProfile({ member, onOpenProfile }: { member: MappedMember; onOpenProfile: (dni: string) => void }) {
  const [profile, setProfile] = useState<MemberProfile | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void loadMappedMemberProfile(member.dni).then((result) => {
      if (active) setProfile(result);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [member.dni]);

  if (failed) return <div role="alert">No se pudo cargar la ficha del socio.</div>;
  if (profile === undefined) return <div role="status">Cargando ficha…</div>;
  if (!profile) return <div>La ficha de este socio ya no está disponible.</div>;
  const name = [profile.lastName, profile.firstName].filter(Boolean).join(", ");
  return (
    <>
      <strong>{name || "Socio"}</strong>
      <dl>
        <div><dt>DNI</dt><dd>{profile.dni}</dd></div>
        <div><dt>Domicilio</dt><dd>{formatMemberAddress(profile.address) || "—"}</dd></div>
        <div><dt>Residencia</dt><dd>{residencyLabel(profile.residencyStatus)}</dd></div>
        <div><dt>Ubicación</dt><dd>{member.source === "MANUAL" ? "Marcada manualmente" : "Estimada por GeoRef"}</dd></div>
      </dl>
      <button type="button" className="button outline" onClick={() => onOpenProfile(member.dni)}>Ver ficha completa</button>
    </>
  );
}

export default function MemberLocationsMap({ members, view, onOpenProfile }: {
  members: MappedMember[];
  view: "points" | "heat";
  onOpenProfile: (dni: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const [selected, setSelected] = useState<SelectedLocation | null>(null);
  const [tileError, setTileError] = useState(false);
  const groups = useMemo(() => groupMappedMembers(members), [members]);

  useEffect(() => {
    if (!container.current) return;
    const instance = L.map(container.current, { scrollWheelZoom: true, maxZoom: 19 }).setView(puertoLibre, 13);
    map.current = instance;
    const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).on("tileerror", () => setTileError(true)).on("tileload", () => setTileError(false)).addTo(instance);
    L.control.scale({ imperial: false }).addTo(instance);
    L.marker(puertoLibre, {
      title: "Predio Puerto Libre",
      icon: L.divIcon({ className: "mapa-sede-pin", html: "●", iconSize: [28, 28] }),
    }).addTo(instance).bindPopup("Puerto Libre<br>Sebastián Elcano 2340, Martínez, San Isidro");

    instance.on("popupclose", ({ popup }: L.PopupEvent) => {
      setSelected((current) => current?.popup === popup ? null : current);
    });
    const size = new ResizeObserver(() => instance.invalidateSize({ pan: false }));
    size.observe(container.current);
    return () => {
      size.disconnect();
      tiles.off();
      instance.off("popupclose");
      instance.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    const bounds = L.latLngBounds([puertoLibre]);
    for (const { lat, lon } of groups) bounds.extend([lat, lon]);
    if (groups.length) instance.fitBounds(bounds, { padding: [28, 28], maxZoom: 16 });
    else instance.setView(puertoLibre, 13);
  }, [groups]);

  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    instance.closePopup();
    if (view === "heat") return addHeatmap(instance, groups);
    if (!groups.length) return;
    const renderer = L.canvas({ padding: 0.3 }).addTo(instance);
    const layer = L.layerGroup().addTo(instance);
    for (const { lat, lon, members } of groups) {
      const shared = members.length > 1;
      const marker = L.circleMarker([lat, lon], {
        renderer, radius: shared ? 8 : 5.5, weight: 1.5, color: "#ffffff",
        fillColor: shared ? "#17418e" : "#1d60c9", fillOpacity: 0.95, bubblingMouseEvents: false,
      }).addTo(layer);
      if (shared) marker.bindTooltip(`${numberFormat.format(members.length)} socios en esta ubicación`);
      marker.on("click", () => {
        const content = document.createElement("div");
        const popup = L.popup({ minWidth: 185, maxWidth: 285 })
          .setLatLng([lat, lon]).setContent(content).openOn(instance);
        const position = instance.latLngToLayerPoint([lat, lon]);
        const nearby = groups.filter((group) => group.members !== members
          && instance.latLngToLayerPoint([group.lat, group.lon]).distanceTo(position) <= 8);
        setSelected({ container: content, popup, members: [...members, ...nearby.flatMap((group) => group.members)] });
      });
    }
    return () => {
      layer.remove();
      renderer.remove();
    };
  }, [groups, view]);

  useEffect(() => {
    if (!selected) return;
    const size = new ResizeObserver(() => {
      if (selected.popup.isOpen()) selected.popup.update();
    });
    size.observe(selected.container);
    return () => size.disconnect();
  }, [selected]);

  return (
    <>
      <div className="mapa-socios-canvas" ref={container}
        aria-label={view === "points" ? "Mapa de domicilios de socios" : "Mapa de calor de domicilios de socios"} />
      {tileError && <p className="mapa-socios-help" role="status">El mapa base no está disponible en este momento.</p>}
      {selected && createPortal(<MemberPopup key={selected.members[0].dni} members={selected.members}
        onOpenProfile={onOpenProfile} />, selected.container)}
    </>
  );
}
