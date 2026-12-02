import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { salvarPdf } from "@/lib/savePdf";
import { format, parseISO } from "date-fns";
import { ptBR } from "date-fns/locale";
import { fetchAll } from "@/lib/fetchAll";
import { todaySP, monthStartSP, toSaoPauloDate } from "@/lib/tz";

export type DashboardReportKey = "salesToday" | "salesMonth" | "receivedMonth" | "overdueMonth";

const brl = (n: number) =>
  Number(n || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const fmtDate = (iso: string) => {
  try {
    return format(parseISO(iso), "dd/MM/yyyy", { locale: ptBR });
  } catch {
    return iso ?? "—";
  }
};

function header(doc: jsPDF, title: string, subtitle: string) {
  doc.setFontSize(16);
  doc.setFont("helvetica", "bold");
  doc.text(title, 14, 16);
  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(110);
  doc.text(subtitle, 14, 22);
  doc.setTextColor(0);
}

export type Summary = { head: string[]; body: (string | number)[][]; title: string };

/**
 * Relatorio ja consultado e formatado, antes de virar arquivo.
 *
 * A consulta e a montagem das tabelas foram separadas da emissao do PDF para
 * que o painel possa mostrar o mesmo conteudo na tela — conferir um numero nao
 * deveria obrigar a baixar um arquivo e abri-lo fora do sistema.
 */
export interface DashboardReport {
  key: DashboardReportKey;
  title: string;
  subtitle: string;
  head: string[];
  body: (string | number)[][];
  total: number;
  filename: string;
  summary?: Summary;
}

function compose(
  key: DashboardReportKey,
  title: string,
  subtitle: string,
  head: string[],
  body: (string | number)[][],
  total: number,
  filename: string,
  summary?: Summary
): DashboardReport {
  return { key, title, subtitle, head, body, total, filename, summary };
}

/** Converte o relatorio ja montado no PDF que o navegador baixa. */
export function emitReportPdf({ title, subtitle, head, body, total, filename, summary }: DashboardReport) {
  const doc = new jsPDF();
  header(doc, title, subtitle);

  let startY = 28;

  if (summary && summary.body.length) {
    doc.setFontSize(10);
    doc.setFont("helvetica", "bold");
    doc.text(summary.title, 14, startY);
    autoTable(doc, {
      startY: startY + 3,
      head: [summary.head],
      body: summary.body,
      styles: { fontSize: 8, cellPadding: 2 },
      headStyles: { fillColor: [22, 101, 52], textColor: 255 },
      columnStyles: { [summary.head.length - 1]: { halign: "right" } },
    });
    startY = (doc as any).lastAutoTable.finalY + 10;
    doc.setFontSize(10);
    doc.setFont("helvetica", "bold");
    doc.text("Detalhamento", 14, startY);
    startY += 3;
  }

  autoTable(doc, {
    startY,
    head: [head],
    body: body.length ? body : [head.map((_, i) => (i === 0 ? "Nenhum registro encontrado" : ""))],
    styles: { fontSize: 8, cellPadding: 2 },
    headStyles: { fillColor: [37, 99, 235], textColor: 255 },
    columnStyles: { [head.length - 1]: { halign: "right" } },
    didDrawPage: () => {
      const pageNum = doc.getCurrentPageInfo().pageNumber;
      const pageCount = doc.getNumberOfPages();
      doc.setFontSize(8);
      doc.setTextColor(140);
      doc.text(
        `Página ${pageNum} / ${pageCount}`,
        doc.internal.pageSize.getWidth() - 14,
        doc.internal.pageSize.getHeight() - 8,
        { align: "right" }
      );
      doc.setTextColor(0);
    },
  });

  const finalY = (doc as any).lastAutoTable.finalY + 10;
  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  doc.text(`Total: ${brl(total)}  •  ${body.length} registro(s)`, 14, finalY);

  salvarPdf(doc, filename);
}

/** Agrupa registros por cliente somando os valores (ordem alfabética). */
function summarizeByCustomer(
  rows: { name: string; phone?: string | null; amount: number }[],
  valueLabel: string
): Summary {
  const map = new Map<string, { qty: number; total: number; phone: string }>();
  for (const r of rows) {
    const key = r.name || "—";
    const cur = map.get(key) ?? { qty: 0, total: 0, phone: "" };
    cur.qty += 1;
    cur.total += Number(r.amount || 0);
    if (!cur.phone && r.phone) cur.phone = r.phone;
    map.set(key, cur);
  }
  const body = [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], "pt-BR", { sensitivity: "base" }))
    .map(([name, v]) => [name, v.phone || "—", v.qty, brl(v.total)]);
  return {
    title: "Resumo por cliente (total)",
    head: ["Cliente", "Telefone", "Títulos", valueLabel],
    body,
  };
}

/** Baixa o PDF. Mantido para quem so quer o arquivo, como antes. */
export async function generateDashboardReport(key: DashboardReportKey) {
  emitReportPdf(await buildDashboardReport(key));
}

/** Consulta e monta o relatorio, sem gerar arquivo nenhum. */
export async function buildDashboardReport(key: DashboardReportKey): Promise<DashboardReport> {
  const now = new Date();
  const today = todaySP();
  const monthStart = monthStartSP();
  const stamp = format(now, "yyyy-MM-dd", { locale: ptBR });
  const generated = `Gerado em ${format(now, "dd/MM/yyyy HH:mm", { locale: ptBR })}`;

  if (key === "salesToday" || key === "salesMonth") {
    const isDay = key === "salesToday";
    const rows = await fetchAll<any>((sb) =>
      sb
        .from("sales")
        .select("total, sale_date, payment_method, installments, notes, customers(name, nickname, phone)")
        .gte("sale_date", `${monthStart}T00:00:00-03:00`)
        .order("sale_date", { ascending: true })
    );
    const filtered = rows.filter((r) =>
      isDay ? toSaoPauloDate(r.sale_date) === today : toSaoPauloDate(r.sale_date) >= monthStart
    );
    const total = filtered.reduce((s, r) => s + Number(r.total || 0), 0);
    return compose(
      key,
      isDay ? "Relatório de Vendas do Dia" : "Relatório de Vendas do Mês",
      `${isDay ? fmtDate(today) : format(now, "MMMM 'de' yyyy", { locale: ptBR })} • ${generated}`,
      ["Data", "Cliente", "Telefone", "Pagamento", "Parcelas", "Valor"],
      filtered.map((r) => [
        fmtDate(toSaoPauloDate(r.sale_date)),
        r.customers?.name ?? r.customers?.nickname ?? "Consumidor",
        r.customers?.phone ?? "—",
        r.payment_method ?? "—",
        r.installments ?? 1,
        brl(Number(r.total)),
      ]),
      total,
      `Relatorio_${isDay ? "Vendas_Dia" : "Vendas_Mes"}_${stamp}.pdf`,
      summarizeByCustomer(
        filtered.map((r) => ({
          name: r.customers?.name ?? r.customers?.nickname ?? "Consumidor",
          phone: r.customers?.phone,
          amount: Number(r.total || 0),
        })),
        "Total"
      )
    );
  }

  if (key === "receivedMonth") {
    // Data de referência = data do pagamento (comprovante/baixa), não a do lançamento.
    // Busca com folga de 45 dias no created_at e filtra pela data do pagamento.
    const lookback = new Date(`${monthStart}T00:00:00-03:00`);
    lookback.setDate(lookback.getDate() - 45);
    const allRows = await fetchAll<any>((sb) =>
      sb
        .from("receivable_payments")
        .select("amount_paid, created_at, payment_proofs(payment_date), accounts_receivable(description, due_date, customers(name, phone))")
        .gte("created_at", lookback.toISOString())
        .order("created_at", { ascending: true })
    );
    const paidDate = (r: any): string => toSaoPauloDate(r.payment_proofs?.payment_date ?? r.created_at);
    const rows = allRows
      .filter((r) => paidDate(r) >= monthStart)
      .sort((a, b) => paidDate(a).localeCompare(paidDate(b)));
    const total = rows.reduce((s, r) => s + Number(r.amount_paid || 0), 0);
    return compose(
      key,
      "Relatório de Recebimentos do Mês",
      `${format(now, "MMMM 'de' yyyy", { locale: ptBR })} • ${generated}`,
      ["Data", "Cliente", "Telefone", "Descrição", "Vencimento", "Valor pago"],
      rows.map((r) => [
        fmtDate(paidDate(r)),
        r.accounts_receivable?.customers?.name ?? "—",
        r.accounts_receivable?.customers?.phone ?? "—",
        r.accounts_receivable?.description ?? "—",
        r.accounts_receivable?.due_date ? fmtDate(r.accounts_receivable.due_date) : "—",
        brl(Number(r.amount_paid)),
      ]),
      total,
      `Relatorio_Recebido_Mes_${stamp}.pdf`,
      summarizeByCustomer(
        rows.map((r) => ({
          name: r.accounts_receivable?.customers?.name ?? "—",
          phone: r.accounts_receivable?.customers?.phone,
          amount: Number(r.amount_paid || 0),
        })),
        "Total pago"
      )
    );
  }

  const rows = await fetchAll<any>((sb) =>
    sb
      .from("accounts_receivable")
      .select("amount, due_date, description, status, customers(name, phone)")
      .eq("status", "vencido")
      .gte("due_date", monthStart)
      .order("due_date", { ascending: true })
  );
  const total = rows.reduce((s, r) => s + Number(r.amount || 0), 0);
  return compose(
    key,
    "Relatório de Atrasados do Mês",
    `${format(now, "MMMM 'de' yyyy", { locale: ptBR })} • ${generated}`,
    ["Vencimento", "Cliente", "Telefone", "Descrição", "Valor"],
    rows.map((r) => [
      fmtDate(r.due_date),
      r.customers?.name ?? "—",
      r.customers?.phone ?? "—",
      r.description ?? "—",
      brl(Number(r.amount)),
    ]),
    total,
    `Relatorio_Atrasados_Mes_${stamp}.pdf`,
    summarizeByCustomer(
      rows.map((r) => ({ name: r.customers?.name ?? "—", phone: r.customers?.phone, amount: Number(r.amount || 0) })),
      "Total devido"
    )
  );
}
