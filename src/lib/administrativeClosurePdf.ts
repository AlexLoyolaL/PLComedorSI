import { jsPDF } from "jspdf";
import { administrativeContributionTypeLabel } from "./administrativePayments";
import type { AdministrativeClosure, AdministrativeClosureDraft } from "./administrativeClosures";
import { CENTER_CONCEPTS, CENTER_LABELS, centerConceptLabel } from "./centers";
import type { CenterId } from "./centers";

const currency = new Intl.NumberFormat("es-AR", {
  style: "currency", currency: "ARS", minimumFractionDigits: 2, maximumFractionDigits: 2,
});

export function administrativeClosureMoney(amount: number) {
  return currency.format(amount).replace(/\u00a0/g, " ");
}

export function administrativeClosureConceptLabel(centerId: CenterId, key: string) {
  const [name, detail] = key.split(":");
  const concept = CENTER_CONCEPTS[centerId].find((value) => value === name);
  if (!concept) return key;
  const label = centerConceptLabel(centerId, concept);
  return concept === "BONO_CONTRIBUCION" && detail ? `${label} - ${administrativeContributionTypeLabel(detail)}` : label;
}

export function downloadAdministrativeClosurePdf(closure: AdministrativeClosure) {
  const pdf = closure.pdf ? Uint8Array.from(closure.pdf.toUint8Array()).buffer : buildAdministrativeClosurePdf(closure);
  const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `rendicion-cuotas-y-servicios-${closure.centerId.toLowerCase().replace(/_/g, "-")}-${closure.dateKey}.pdf`;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function buildAdministrativeClosurePdf(closure: AdministrativeClosureDraft): ArrayBuffer {
  const pdf = new jsPDF({ format: "a4", unit: "mm", compress: true });
  pdf.setProperties({ title: "Rendición de Cuotas y Servicios", subject: `${CENTER_LABELS[closure.centerId]} - ${closure.dateKey}` });
  const margin = 16;
  const width = 178;
  const end = margin + width;
  const [year, month, day] = closure.dateKey.split("-");
  const date = `${day}/${month}/${year}`;
  const location = `${CENTER_LABELS[closure.centerId]} | ${date}`;
  let y = 0;

  function header() {
    pdf.setFillColor("#163455");
    pdf.rect(margin, 15, width, 26, "F");
    pdf.setTextColor("#ffffff");
    pdf.setFont("helvetica", "bold").setFontSize(18);
    pdf.text("Rendición de Cuotas y Servicios", margin + 5, 26);
    pdf.setFont("helvetica", "normal").setFontSize(10);
    pdf.text(location, margin + 5, 35);
    pdf.setTextColor("#172b42");
    y = 49;
  }

  function ensureSpace(height: number) {
    if (y + height <= 273) return;
    pdf.addPage();
    header();
  }

  function section(title: string) {
    pdf.setFont("helvetica", "bold").setFontSize(12);
    pdf.text(title, margin, y);
    y += 5;
  }

  function row(values: string[], stops: number[], shaded = false) {
    pdf.setFont("helvetica", shaded ? "bold" : "normal").setFontSize(9);
    const label: string[] = pdf.splitTextToSize(values[0], stops[0] - margin - 16);
    const height = Math.max(8, label.length * 4 + 4);
    ensureSpace(height);
    pdf.setFont("helvetica", shaded ? "bold" : "normal").setFontSize(9);
    if (shaded) {
      pdf.setFillColor("#e9f0f7");
      pdf.rect(margin, y, width, height, "F");
    }
    pdf.setDrawColor("#d9e2ec");
    pdf.line(margin, y + height, end, y + height);
    pdf.text(label, margin + 2, y + 5, { lineHeightFactor: 1.25 });
    values.slice(1).forEach((value, index) => pdf.text(value, stops[index] - 2, y + 5, { align: "right" }));
    y += height;
  }

  header();
  const signer = closure.closedBy.name || closure.closedBy.email || "Sin identificación";
  const operator: string[] = pdf.splitTextToSize(`Responsable del cierre: ${signer}`, width);
  pdf.text(operator, margin, y);
  y += operator.length * 5;
  pdf.text(`Comprobantes vigentes: ${closure.paymentsCount}`, margin, y);
  y += 10;

  section("Resumen del cierre");
  const balanceStops = [118, 155, end];
  row(["Medio de pago", "Esperado", "Contado", "Diferencia"], balanceStops, true);
  const balance = [["Efectivo", "cash"], ["Pago virtual", "virtual"], ["Total", "total"]] as const;
  for (const [label, key] of balance) {
    row([label, ...[closure.expected, closure.counted, closure.difference].map((totals) => administrativeClosureMoney(totals[key]))], balanceStops, key === "total");
  }
  y += 12;

  section("Detalle por concepto");
  const conceptStops = [118, 142, 168, end];
  row(["Concepto", "Operaciones", "Efectivo", "Pago virtual", "Total"], conceptStops, true);
  const concepts = Object.entries(closure.byConcept);
  for (const [key, value] of concepts) {
    row([
      administrativeClosureConceptLabel(closure.centerId, key),
      String(value.count),
      value.cash === undefined ? "-" : administrativeClosureMoney(value.cash),
      value.virtual === undefined ? "-" : administrativeClosureMoney(value.virtual),
      administrativeClosureMoney(value.amount),
    ], conceptStops);
  }
  if (!concepts.length) row(["Sin comprobantes vigentes", "", "", "", ""], conceptStops);

  y += 12;
  ensureSpace(16);
  section("Observaciones");
  pdf.setFont("helvetica", "normal").setFontSize(10);
  const notes: string[] = pdf.splitTextToSize(closure.notes || "Sin observaciones.", width);
  for (const line of notes) {
    ensureSpace(5);
    pdf.setFont("helvetica", "normal").setFontSize(10);
    pdf.text(line, margin, y);
    y += 5;
  }

  const pages = pdf.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    pdf.setPage(page);
    pdf.setDrawColor("#d9e2ec");
    pdf.line(margin, 280, end, 280);
    pdf.setFont("helvetica", "normal").setFontSize(8).setTextColor("#52677e");
    pdf.text(location, margin, 285);
    pdf.text(`Página ${page} de ${pages}`, end, 285, { align: "right" });
  }
  return pdf.output("arraybuffer");
}
