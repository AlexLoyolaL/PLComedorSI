import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { formatMemberAddress } from "../lib/members";
import type { MemberAddress, ResidencyStatus } from "../lib/members";
import { completeAddressFromPoint, findAddressAtPoint, findMemberAddress, parseMemberAddress, validGeoPoint } from "../lib/memberGeoref";
import type { AddressDraft, GeoPoint, GeoRefAddress } from "../lib/memberGeoref";
import { loadMemberLocation } from "../lib/memberMap";

const AddressPreviewMap = lazy(() => import("./AddressPreviewMap"));
const GEOREF_TIMEOUT_MS = 9000;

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
  const [suggestion, setSuggestion] = useState<MemberAddress | null>(null);
  const [manual, setManual] = useState(false);
  const [savedPoint, setSavedPoint] = useState<Awaited<ReturnType<typeof loadMemberLocation>>>(null);
  const [manualError, setManualError] = useState("");
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => () => {
    activeRequest.current?.abort();
    activeRequest.current = null;
  }, []);
  useEffect(() => {
    if (!manual || !savedDni) return;
    let active = true;
    void loadMemberLocation(savedDni).then((point) => {
      if (active) setSavedPoint(point);
    }).catch(() => { /* Se puede ubicar el domicilio igual desde el mapa. */ });
    return () => { active = false; };
  }, [manual, savedDni]);

  async function verify() {
    if (busy || disabled || draft.resolving || !draft.text.trim()) return;
    const request = new AbortController();
    activeRequest.current?.abort();
    activeRequest.current = request;
    setMatches([]);
    setSuggestion(null);
    setMessage("");
    setBusy(true);
    const timeout = window.setTimeout(() => {
      if (activeRequest.current !== request) return;
      activeRequest.current = null;
      request.abort();
      setBusy(false);
      setMessage("GeoRef no respondió a tiempo. Podés volver a intentar o ubicar el domicilio manualmente en el mapa.");
    }, GEOREF_TIMEOUT_MS);
    try {
      const { locations, withoutPoint } = await findMemberAddress(draft.text, residency, request.signal);
      if (activeRequest.current !== request) return;
      setMatches(locations);
      if (!locations.length) {
        setMessage(withoutPoint
          ? "GeoRef encontró la dirección, pero no devolvió coordenadas para esa altura."
          : "GeoRef no encontró esa dirección. Revisá la calle, la altura y la localidad.");
      }
    } catch (error) {
      if (activeRequest.current === request) setMessage(error instanceof Error ? error.message : "No se pudo consultar GeoRef.");
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  }

  const location = draft.location;
  const canPick = manual && !disabled;

  function applyPointAddress(address: MemberAddress, point: GeoPoint) {
    const text = address.locality ? formatMemberAddress(address) : [address.street, address.number].filter(Boolean).join(" ");
    onChange({ text, location: { source: "MANUAL", point, address } });
    setSuggestion(null);
    setMessage(address.locality && address.number
      ? "Revisá el domicilio sugerido por GeoRef antes de guardar."
      : "Revisá la calle y completá los datos que falten en el domicilio.");
  }

  async function pickPoint(point: GeoPoint) {
    if (!validGeoPoint(point.lat, point.lon)) {
      setManualError("Marcá un punto dentro de Argentina.");
      return;
    }
    const request = new AbortController();
    activeRequest.current?.abort();
    activeRequest.current = request;
    setBusy(false);
    setManualError("");
    setMatches([]);
    setMessage("");
    setSuggestion(null);
    const current = draft.location?.address ?? parseMemberAddress(draft.text);
    const nextDraft: AddressDraft = { text: draft.text, location: { source: "MANUAL", point, address: current } };
    onChange({ ...nextDraft, resolving: true });
    const timeout = window.setTimeout(() => request.abort(), GEOREF_TIMEOUT_MS);
    try {
      const address = await findAddressAtPoint(point, request.signal);
      if (activeRequest.current !== request) return;
      if (!address) {
        onChange(nextDraft);
        setMessage("GeoRef no encontró una dirección para este punto. Podés completar el domicilio a mano.");
        return;
      }
      const completed = completeAddressFromPoint(current, address);
      if (completed) {
        applyPointAddress(completed, point);
      } else {
        onChange(nextDraft);
        setSuggestion(address);
        setMessage("La dirección sugerida para el punto difiere de la que ingresaste. Revisá cuál corresponde antes de guardar.");
      }
    } catch {
      if (activeRequest.current !== request) return;
      onChange(nextDraft);
      setMessage("No se pudo completar el domicilio con GeoRef. Podés ingresar los datos a mano.");
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest.current === request) activeRequest.current = null;
    }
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
            setSuggestion(null);
            setMessage("");
            setManualError("");
            const point = manual && draft.location?.source === "MANUAL" ? draft.location.point : null;
            onChange({ text: event.target.value, location: point ? { source: "MANUAL", point } : null });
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
        <button type="button" className="button outline" disabled={busy || disabled || draft.resolving || !draft.text.trim()} onClick={verify}>
          {busy ? "Buscando en GeoRef…" : "Verificar con GeoRef"}
        </button>
        <button type="button" className="button outline" aria-expanded={manual}
          disabled={disabled} onClick={() => {
            if (busy) {
              activeRequest.current?.abort();
              activeRequest.current = null;
              setBusy(false);
            }
            setManualError("");
            setManual(!manual);
          }}>
          {manual ? "Terminar de marcar" : "Ubicar manualmente en el mapa"}
        </button>
      </div>
      {draft.resolving && <div className="socios-message info" role="status">Buscando el domicilio del punto en GeoRef…</div>}
      {message && <div className="socios-message info" role="status">{message}</div>}
      {suggestion && location?.source === "MANUAL" && (
        <div className="socios-address-matches">
          <strong>{formatMemberAddress(suggestion)}</strong>
          <button type="button" className="button outline" disabled={disabled}
            onClick={() => applyPointAddress(suggestion, location.point)}>Usar domicilio sugerido</button>
        </div>
      )}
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
          {manual && !location && savedPoint?.source === "MANUAL" && (
            <div><button type="button" className="button outline" disabled={disabled}
              onClick={() => void pickPoint(savedPoint)}>Completar desde el punto guardado</button></div>
          )}
          {location && !draft.resolving && <p className="socios-import-copy" role="status">{location.source === "MANUAL"
            ? "Ubicación manual marcada. Revisá que el punto coincida con el domicilio antes de guardar."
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
