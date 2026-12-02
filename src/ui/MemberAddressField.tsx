import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { formatMemberAddress } from "../lib/members";
import type { ResidencyStatus } from "../lib/members";
import { findMemberAddress, validGeoPoint } from "../lib/memberGeoref";
import type { AddressDraft, GeoPoint, GeoRefAddress } from "../lib/memberGeoref";
import { loadMemberLocation } from "../lib/memberMap";

const AddressPreviewMap = lazy(() => import("./AddressPreviewMap"));

export function MemberAddressField({ draft, onChange, residency, disabled, savedDni }: {
  draft: AddressDraft;
  onChange: (draft: AddressDraft) => void;
  residency: ResidencyStatus;
  disabled: boolean;
  savedDni?: string;
}) {
  const [matches, setMatches] = useState<GeoRefAddress[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [manual, setManual] = useState(false);
  const [savedPoint, setSavedPoint] = useState<GeoPoint | null>(null);
  const [manualError, setManualError] = useState("");
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => () => activeRequest.current?.abort(), []);
  useEffect(() => {
    if (!manual || !savedDni) return;
    let active = true;
    void loadMemberLocation(savedDni).then((point) => {
      if (active) setSavedPoint(point);
    }).catch(() => { /* Se puede ubicar el domicilio igual desde el mapa. */ });
    return () => { active = false; };
  }, [manual, savedDni]);

  async function verify() {
    if (busy || disabled || !draft.text.trim()) return;
    const request = new AbortController();
    activeRequest.current?.abort();
    activeRequest.current = request;
    setMatches([]);
    setMessage("");
    setBusy(true);
    try {
      const { locations, withoutPoint } = await findMemberAddress(draft.text, residency, request.signal);
      if (request.signal.aborted) return;
      setMatches(locations);
      if (!locations.length) {
        setMessage(withoutPoint
          ? "GeoRef encontró la dirección, pero no devolvió coordenadas para esa altura."
          : "GeoRef no encontró esa dirección. Revisá la calle, la altura y la localidad.");
      }
    } catch (error) {
      if (!request.signal.aborted) setMessage(error instanceof Error ? error.message : "No se pudo consultar GeoRef.");
    } finally {
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  }

  const location = draft.location;
  const canPick = manual && !disabled && Boolean(draft.text.trim());

  function pickPoint(point: GeoPoint) {
    if (!validGeoPoint(point.lat, point.lon)) {
      setManualError("Marcá un punto dentro de Argentina.");
      return;
    }
    setManualError("");
    setMatches([]);
    setMessage("");
    onChange({ ...draft, location: { source: "MANUAL", point } });
  }

  return (
    <div className="socios-address-field">
      <label>
        <span>Domicilio</span>
        <input className="input" value={draft.text} disabled={disabled}
          placeholder="Av. Santa Fe 2450, Martínez, San Isidro"
          onChange={(event) => {
            activeRequest.current?.abort();
            activeRequest.current = null;
            setBusy(false);
            setMatches([]);
            setMessage("");
            setManualError("");
            onChange({ text: event.target.value, location: null });
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void verify();
            }
          }} />
      </label>
      <p className="socios-import-copy">Ingresá calle y altura. Separá la localidad, el partido y la provincia con comas.</p>
      <div className="socios-address-actions">
        <button type="button" className="button outline" disabled={busy || disabled || !draft.text.trim()} onClick={verify}>
          {busy ? "Buscando en GeoRef…" : "Verificar con GeoRef"}
        </button>
        <button type="button" className="button outline" aria-expanded={manual}
          disabled={disabled || (!manual && !draft.text.trim())} onClick={() => {
            setManualError("");
            setManual(!manual);
          }}>
          {manual ? "Terminar de marcar" : "Ubicar manualmente en el mapa"}
        </button>
      </div>
      {message && <div className="socios-message info" role="status">{message}</div>}
      {matches.length > 0 && (
        <div className="socios-address-matches">
          <strong>Elegí la dirección que corresponde</strong>
          {matches.map((match) => (
            <button type="button" key={`${formatMemberAddress(match.address)}|${match.point.lat}|${match.point.lon}`}
              className={`button outline ${location === match ? "socios-address-match-selected" : ""}`}
              aria-pressed={location === match} disabled={disabled}
              onClick={() => {
                setManual(false);
                onChange({ text: formatMemberAddress(match.address), location: match });
              }}>
              {formatMemberAddress(match.address)}
            </button>
          ))}
        </div>
      )}
      {(manual || location) && (
        <div className="socios-address-preview">
          {manual && <p className="socios-import-copy">Mové el mapa y hacé clic en el domicilio. Podés marcar otro punto antes de guardar.</p>}
          {location && <p className="socios-import-copy" role="status">{location.source === "MANUAL"
            ? "Ubicación manual seleccionada. Guardá la ficha para incorporarla al visor."
            : "Ubicación estimada por GeoRef. Revisá el punto antes de guardar."}</p>}
          {manualError && <div className="socios-message error" role="alert">{manualError}</div>}
          <Suspense fallback={<p className="socios-import-copy">Cargando mapa…</p>}>
            <AddressPreviewMap key={manual ? "manual" : `${location?.point.lat}|${location?.point.lon}`}
              point={location?.point ?? null} anchor={manual ? savedPoint : null} onPick={canPick ? pickPoint : undefined} />
          </Suspense>
        </div>
      )}
    </div>
  );
}
