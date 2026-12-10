import { useEffect, useMemo, useState } from "react";
import type { AdministrativePayment } from "../lib/administrativePayments";
import { administrativeTodayKey, listenAdministrativePayments } from "../lib/administrativePayments";
import {
  administrativeClosureId,
  createAdministrativeClosure,
  listenAdministrativeClosure,
} from "../lib/administrativeClosures";
import type { AdministrativeClosure, AdministrativeClosureDraft } from "../lib/administrativeClosures";
import { administrativeClosureConceptLabel, administrativeClosureMoney as money, buildAdministrativeClosurePdf } from "../lib/administrativeClosurePdf";
import { CENTER_LABELS } from "../lib/centers";
import type { CenterId } from "../lib/centers";
import { useAuth } from "../state/AuthContext";
import { Card } from "../ui/Card";

function dateTime(value: AdministrativeClosure["closedAt"]) {
  const date = value instanceof Date ? value : value?.toDate() ?? null;
  return date ? new Intl.DateTimeFormat("es-AR", {
    dateStyle: "short", timeStyle: "short", timeZone: "America/Argentina/Buenos_Aires",
  }).format(date) : "—";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export default function CobrosRendicion({ centerId, canClose, onChangeCenter }: {
  centerId: CenterId;
  canClose: boolean;
  onChangeCenter: (centerId: CenterId) => void;
}) {
  const { user, allowedCenters } = useAuth();
  const [dateKey, setDateKey] = useState(administrativeTodayKey());
  const [paymentsResult, setPaymentsResult] = useState<{ id: string; payments: AdministrativePayment[] }>();
  const [closureResult, setClosureResult] = useState<{ id: string; closure: AdministrativeClosure | null }>();
  const [loadError, setLoadError] = useState<{ id: string; text: string }>();
  const [countedCash, setCountedCash] = useState("");
  const [countedVirtual, setCountedVirtual] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  const closureId = administrativeClosureId(centerId, dateKey);
  const closure = closureResult?.id === closureId ? closureResult.closure : null;
  const loading = closureResult?.id !== closureId || paymentsResult?.id !== closureId;
  const loadErrorMessage = loadError?.id === closureId ? loadError.text : "";

  useEffect(() => {
    setPaymentsResult(undefined);
    setClosureResult(undefined);
    setLoadError(undefined);
    if (!dateKey) return;
    const stopPayments = listenAdministrativePayments({
      centerId,
      dateKey,
      setter: (payments) => setPaymentsResult({ id: closureId, payments }),
      onError: () => setLoadError({ id: closureId, text: "No se pudieron consultar los cobros de esta sede y fecha." }),
      requireConfirmed: true,
    });
    const stopClosure = listenAdministrativeClosure(centerId, dateKey,
      (closure) => setClosureResult({ id: closureId, closure }),
      () => setLoadError({ id: closureId, text: "No se pudo consultar la rendición de esta sede y fecha." }),
    );
    return () => { stopPayments(); stopClosure(); };
  }, [centerId, dateKey, closureId]);

  useEffect(() => {
    setCountedCash("");
    setCountedVirtual("");
    setNotes("");
    setMessage("");
  }, [centerId, dateKey]);

  const activePayments = useMemo(() => paymentsResult?.id === closureId
    ? paymentsResult.payments.filter((payment) => payment.status !== "VOID") : [], [paymentsResult, closureId]);
  const expected = useMemo(() => {
    const cash = activePayments.filter((payment) => payment.paymentMethod === "EFECTIVO")
      .reduce((sum, payment) => sum + Number(payment.totalAmount || 0), 0);
    const virtual = activePayments.filter((payment) => payment.paymentMethod === "MP")
      .reduce((sum, payment) => sum + Number(payment.totalAmount || 0), 0);
    return { cash, virtual, total: cash + virtual };
  }, [activePayments]);

  const byConcept = useMemo(() => {
    const result: Record<string, { count: number; amount: number; cash: number; virtual: number }> = {};
    activePayments.forEach((payment) => payment.items.forEach((item) => {
      const summaryKey = item.concept === "BONO_CONTRIBUCION" ? `${item.concept}:${item.detail}` : item.concept;
      const current = result[summaryKey] ?? { count: 0, amount: 0, cash: 0, virtual: 0 };
      current.count += 1;
      current.amount += item.amount;
      if (payment.paymentMethod === "EFECTIVO") current.cash += item.amount;
      else current.virtual += item.amount;
      result[summaryKey] = current;
    }));
    return result;
  }, [activePayments]);

  const counted = {
    cash: Number(countedCash || 0),
    virtual: Number(countedVirtual || 0),
    total: Number(countedCash || 0) + Number(countedVirtual || 0),
  };
  const difference = {
    cash: counted.cash - expected.cash,
    virtual: counted.virtual - expected.virtual,
    total: counted.total - expected.total,
  };

  async function closeCash() {
    if (!canClose || !user || !dateKey || closure || loading || loadErrorMessage || saving) return;
    if (!countedCash || !countedVirtual || !Number.isFinite(counted.cash) || !Number.isFinite(counted.virtual)
      || counted.cash < 0 || counted.virtual < 0) {
      setMessage("Ingresá los importes contabilizados en efectivo y pago virtual. Usá 0 cuando corresponda.");
      return;
    }
    setSaving(true);
    setMessage("");
    try {
      const draft: AdministrativeClosureDraft = {
        centerId,
        dateKey,
        paymentsCount: activePayments.length,
        expected,
        counted,
        difference,
        byConcept,
        notes: notes.trim(),
        closedBy: { uid: user.uid, email: user.email ?? "", name: user.displayName ?? "" },
      };
      const pdf = buildAdministrativeClosurePdf(draft);
      await createAdministrativeClosure(draft, pdf);
      setMessage("✅ Rendición cerrada y PDF guardado.");
    } catch (error: unknown) {
      setMessage(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  function downloadPdf(closure: AdministrativeClosure) {
    try {
      const pdf = closure.pdf
        ? Uint8Array.from(closure.pdf.toUint8Array()).buffer
        : buildAdministrativeClosurePdf(closure);
      const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `rendicion-cuotas-y-servicios-${closure.centerId.toLowerCase().replace(/_/g, "-")}-${closure.dateKey}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setMessage("No se pudo descargar el PDF. Volvé a intentar.");
    }
  }

  const reportedExpected = closure?.expected ?? expected;
  const reportedConcepts = closure?.byConcept ?? byConcept;

  return <div className="cobros-rendicion">
    <div className="cobros-rendicion-toolbar">
      <label><span>Fecha de rendición</span><input type="date" className="input" value={dateKey} disabled={saving} onChange={(event) => setDateKey(event.target.value)} /></label>
      {allowedCenters.length > 1 ? <label><span>Sede</span>
        <select value={centerId} className="input" disabled={saving} onChange={(event) => onChangeCenter(event.target.value as CenterId)}>
          {allowedCenters.map((item) => <option key={item} value={item}>{CENTER_LABELS[item]}</option>)}
        </select>
      </label> : <div className="badge">{CENTER_LABELS[centerId]}</div>}
    </div>

    {loadErrorMessage && <div className="socios-message error" role="alert">{loadErrorMessage}</div>}
    {!dateKey && <div className="socios-muted-box">Elegí la fecha de la rendición.</div>}
    {dateKey && !closure && loading && !loadErrorMessage && <div className="socios-muted-box" role="status">Consultando cobros y cierre…</div>}
    {(closure || (dateKey && !loading && !loadErrorMessage)) && <>
    <div className="cobros-summary">
      <div className="socios-stat"><span>Comprobantes vigentes</span><strong>{closure?.paymentsCount ?? activePayments.length}</strong></div>
      <div className="socios-stat ok"><span>Total esperado</span><strong>{money(reportedExpected.total)}</strong></div>
      <div className="socios-stat"><span>Efectivo esperado</span><strong>{money(reportedExpected.cash)}</strong></div>
      <div className="socios-stat info"><span>Pago virtual esperado</span><strong>{money(reportedExpected.virtual)}</strong></div>
    </div>

    <Card title="Detalle por concepto">
      {Object.keys(reportedConcepts).length === 0 ? <div className="socios-muted-box">No hay cuotas ni servicios vigentes para esta fecha y sede.</div> : <div className="cobros-table-wrap"><table className="table">
        <thead><tr><th>Concepto</th><th>Operaciones</th><th>Efectivo</th><th>Pago virtual</th><th>Total</th></tr></thead>
        <tbody>{Object.entries(reportedConcepts).map(([key, value]) => <tr key={key}>
          <td>{administrativeClosureConceptLabel(centerId, key)}</td><td>{value.count}</td>
          <td>{value.cash === undefined ? "—" : money(value.cash)}</td>
          <td>{value.virtual === undefined ? "—" : money(value.virtual)}</td>
          <td><strong>{money(value.amount)}</strong></td>
        </tr>)}</tbody>
      </table></div>}
    </Card>

    {closure ? <Card title="Rendición cerrada" right={
      <button type="button" className="button outline" disabled={saving} onClick={() => downloadPdf(closure)}>Descargar PDF</button>
    }>
      <div className="cobros-closure-banner"><strong>Cierre registrado el {dateTime(closure.closedAt)}</strong><span>{closure.closedBy.email || closure.closedBy.name}</span></div>
      <div className="socios-detail-grid">
        <div className="socios-detail-item"><span>Efectivo contado</span><strong>{money(closure.counted.cash)}</strong></div>
        <div className="socios-detail-item"><span>Diferencia efectivo</span><strong>{money(closure.difference.cash)}</strong></div>
        <div className="socios-detail-item"><span>Virtual contabilizado</span><strong>{money(closure.counted.virtual)}</strong></div>
        <div className="socios-detail-item"><span>Diferencia virtual</span><strong>{money(closure.difference.virtual)}</strong></div>
        <div className="socios-detail-item"><span>Total rendido</span><strong>{money(closure.counted.total)}</strong></div>
        <div className="socios-detail-item"><span>Diferencia total</span><strong>{money(closure.difference.total)}</strong></div>
      </div>
      {closure.notes && <div className="socios-muted-box">{closure.notes}</div>}
    </Card> : canClose && <Card title="Cerrar rendición">
      <div className="cobros-rendicion-form">
        <div className="cobros-two-cols">
          <label><span>Efectivo contado</span><input type="number" min="0" step="0.01" className="input" value={countedCash} placeholder={String(expected.cash)} onChange={(event) => setCountedCash(event.target.value)} /></label>
          <label><span>Pago virtual contabilizado</span><input type="number" min="0" step="0.01" className="input" value={countedVirtual} placeholder={String(expected.virtual)} onChange={(event) => setCountedVirtual(event.target.value)} /></label>
        </div>
        <div className="cobros-differences"><span>Diferencia efectivo: <strong>{money(difference.cash)}</strong></span><span>Diferencia virtual: <strong>{money(difference.virtual)}</strong></span><span>Diferencia total: <strong>{money(difference.total)}</strong></span></div>
        <label><span>Observaciones</span><textarea rows={3} maxLength={4000} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
        <button type="button" className="button" onClick={() => void closeCash()} disabled={saving}>{saving ? "Guardando..." : "Cerrar y guardar PDF"}</button>
      </div>
    </Card>}
    </>}
    {message && <div className={`socios-message ${message.startsWith("✅") ? "success" : "error"}`} role="status">{message}</div>}
  </div>;
}
