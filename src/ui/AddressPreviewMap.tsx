import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import leafletStyles from "leaflet/dist/leaflet.css?raw";
import { PUERTO_LIBRE_POINT } from "../lib/memberGeoref";
import type { GeoPoint } from "../lib/memberGeoref";

export default function AddressPreviewMap({ point, anchor, onPick }: {
  point: GeoPoint | null;
  anchor: GeoPoint | null;
  onPick?: (point: GeoPoint) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const pin = useRef<L.Marker | null>(null);
  const [tileError, setTileError] = useState(false);
  const initialPoint = useRef(point ?? anchor ?? PUERTO_LIBRE_POINT);
  const initialZoom = useRef(point || anchor ? 17 : 14);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const instance = L.map(element, { scrollWheelZoom: false, maxZoom: 19 })
      .setView([initialPoint.current.lat, initialPoint.current.lon], initialZoom.current);
    map.current = instance;
    const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).on("tileerror", () => setTileError(true)).on("tileload", () => setTileError(false)).addTo(instance);
    const size = new ResizeObserver(() => instance.invalidateSize({ pan: false }));
    size.observe(element);
    return () => {
      size.disconnect();
      tiles.off();
      instance.remove();
      map.current = null;
      pin.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !onPick) return;
    const pick = (event: L.LeafletMouseEvent) => onPick({ lat: event.latlng.lat, lon: event.latlng.wrap().lng });
    instance.on("click", pick);
    return () => { instance.off("click", pick); };
  }, [onPick]);

  useEffect(() => {
    if (anchor && !point) map.current?.setView([anchor.lat, anchor.lon], 17);
  }, [anchor, point]);

  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    if (!point) {
      pin.current?.remove();
      pin.current = null;
      return;
    }
    const position: L.LatLngTuple = [point.lat, point.lon];
    if (pin.current) pin.current.setLatLng(position);
    else {
      pin.current = L.marker(position, {
        title: "Ubicación del domicilio",
        interactive: false,
        icon: L.divIcon({ className: "mapa-sede-pin", html: "●", iconSize: [28, 28] }),
      }).addTo(instance);
    }
  }, [point]);

  return (
    <>
      <style>{leafletStyles}</style>
      <div className={`socios-address-map${onPick ? " socios-address-map-editable" : ""}`} ref={container}
        aria-label={onPick ? "Mapa para marcar el domicilio" : "Ubicación del domicilio"} />
      {onPick && <div><button className="button outline" type="button" onClick={() => {
        const center = map.current?.getCenter().wrap();
        if (center) onPick({ lat: center.lat, lon: center.lng });
      }}>Marcar el centro del mapa</button></div>}
      {tileError && <p className="socios-import-copy" role="status">El mapa base no está disponible en este momento.</p>}
    </>
  );
}
