/**
 * SITUAÇÃO E VALORES DE UMA PARCELA A RECEBER.
 *
 * Mora fora da página porque é conta, não tela: o relatório, o extrato da
 * cliente e qualquer lugar que precise saber quanto falta devem responder a
 * mesma coisa. Quando cada tela fazia a própria conta, elas divergiam.
 */

export type ReceivableParaStatus = {
  amount: number;
  due_date: string;
  status: string;
};

export type Bucket = "pago" | "parcial" | "pendente" | "vencido" | "cancelado";

const hojeISO = () => new Date().toISOString().slice(0, 10);

/**
 * Em que situação a parcela está.
 *
 * Duas coisas aqui custaram dinheiro de verdade e por isso estão explicadas:
 *
 * 1. CANCELADO. Quando a cliente faz um acordo, as parcelas antigas são
 *    canceladas e viram uma dívida nova. Antes esta função não conhecia esse
 *    estado: a parcela cancelada não era "pago", não tinha pagamento, e o
 *    vencimento já havia passado — então caía em "vencido". O relatório
 *    cobrava o que a loja já tinha cancelado.
 *
 * 2. VENCIDO vem antes de PARCIAL. Antes, quem pagava um pedaço saía da
 *    classificação de vencido e virava "parcial", mesmo com a parcela em
 *    atraso. Quem filtrasse por "Vencido" não via essa dívida. Agora
 *    "parcial" quer dizer o que o nome sugere para quem olha a lista: pagou
 *    uma parte e AINDA NÃO venceu. O quanto já foi pago continua na coluna
 *    Pago, então nada se perde.
 */
export function bucketOf(r: ReceivableParaStatus, paid: number): Bucket {
  if (r.status === "cancelado") return "cancelado";
  if (r.status === "pago") return "pago";
  // Sem o status "pago" no banco, só considera quitada se o que entrou cobre
  // o que falta. Ver o comentário de valorOriginalDe sobre o que amount guarda.
  if (paid + 0.005 >= Number(r.amount)) return "pago";
  if (r.due_date < hojeISO()) return "vencido";
  if (paid > 0.005) return "parcial";
  return "pendente";
}

/**
 * QUANTO AINDA FALTA.
 *
 * accounts_receivable.amount NÃO é o valor original da parcela: é o saldo que
 * falta. Quando entra um pagamento parcial, o banco faz amount = amount - pago.
 * O relatório fazia "amount - pago" de novo e descontava duas vezes — uma
 * parcela de R$ 215 com R$ 85 pagos aparecia devendo R$ 45 em vez de R$ 130.
 */
export function saldoDe(r: ReceivableParaStatus, paid: number, bucket: Bucket): number {
  if (bucket === "pago" || bucket === "cancelado") return 0;
  return Math.max(0, Number(r.amount));
}

/**
 * QUANTO A PARCELA ERA NO COMEÇO.
 *
 * Como amount guarda o que falta, o valor original é o que falta mais o que já
 * entrou. O max() protege o caso da parcela quitada por baixa manual, sem
 * registro em receivable_payments: ali paid é zero e o amount é o que resta
 * como melhor estimativa.
 */
export function valorOriginalDe(r: ReceivableParaStatus, paid: number, bucket: Bucket): number {
  return Math.max(Number(r.amount), saldoDe(r, paid, bucket) + paid);
}
