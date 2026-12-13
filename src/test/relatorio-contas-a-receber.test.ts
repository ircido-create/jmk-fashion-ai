/**
 * Classificação e contas do relatório de Contas a Receber.
 *
 * Os três casos abaixo apareceram juntos num relatório de verdade, em que uma
 * cliente com acordo somava menos do que devia: o relatório cobrava uma parcela
 * cancelada, escondia a parcela vencida que tinha pagamento parcial, e mostrava
 * saldo menor do que o real. Os números aqui são fictícios; a aritmética é a
 * mesma.
 *
 * O que não pode ser esquecido: accounts_receivable.amount é o SALDO QUE FALTA,
 * não o valor original. Na baixa parcial o banco faz amount = amount - pago.
 */
import { describe, it, expect } from "vitest";
import { bucketOf, saldoDe, valorOriginalDe, type ReceivableParaStatus as Receivable } from "../lib/receivableStatus";

const HOJE = new Date().toISOString().slice(0, 10);
const ONTEM = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const AMANHA = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

function parcela(over: Partial<Receivable>): Receivable {
  return { amount: 100, due_date: AMANHA, status: "pendente", ...over };
}

describe("parcela cancelada", () => {
  it("não vira dívida vencida só porque a data passou", () => {
    // Era o defeito: cancelada não é "pago", não tem pagamento e o vencimento
    // passou — então caía em "vencido" e o relatório cobrava o que a loja já
    // tinha cancelado ao fechar o acordo.
    const r = parcela({ status: "cancelado", amount: 70, due_date: ONTEM });
    expect(bucketOf(r, 0)).toBe("cancelado");
  });

  it("não entra no saldo em aberto", () => {
    const r = parcela({ status: "cancelado", amount: 70, due_date: ONTEM });
    expect(saldoDe(r, 0, bucketOf(r, 0))).toBe(0);
  });
});

describe("parcela vencida com pagamento parcial", () => {
  // R$ 215 de valor original, R$ 85 já pagos: o banco deixou amount em 130.
  const r = parcela({ amount: 130, due_date: ONTEM, status: "vencido" });
  const PAGO = 85;

  it("continua contando como vencida", () => {
    // Antes virava "parcial" e sumia de quem filtrava por "Vencido" — dívida
    // em atraso que ninguém via.
    expect(bucketOf(r, PAGO)).toBe("vencido");
  });

  it("o saldo é o que falta, não o que falta menos o que já foi pago", () => {
    // O erro antigo era 130 - 85 = 45: descontava o mesmo dinheiro duas vezes.
    expect(saldoDe(r, PAGO, bucketOf(r, PAGO))).toBe(130);
  });

  it("o valor original é reconstruído somando o que já entrou", () => {
    expect(valorOriginalDe(r, PAGO, bucketOf(r, PAGO))).toBe(215);
  });
});

describe("parcela com pagamento parcial que ainda não venceu", () => {
  it("é parcial", () => {
    const r = parcela({ amount: 130, due_date: AMANHA });
    expect(bucketOf(r, 85)).toBe("parcial");
  });
});

describe("parcela quitada", () => {
  it("fica com saldo zero e sem dias de atraso a cobrar", () => {
    const r = parcela({ amount: 145, due_date: ONTEM, status: "pago" });
    expect(bucketOf(r, 145)).toBe("pago");
    expect(saldoDe(r, 145, "pago")).toBe(0);
  });

  it("quitada por baixa manual, sem pagamento registrado, não vira valor zero", () => {
    // Sem registro em receivable_payments o pago é zero. Reconstruir o valor
    // original por soma daria R$ 0,00 e sumiria do relatório; o amount que
    // sobrou é a melhor estimativa que existe.
    const r = parcela({ amount: 230, due_date: ONTEM, status: "pago" });
    expect(valorOriginalDe(r, 0, "pago")).toBe(230);
  });

  it("é dada por quitada quando o que entrou cobre o que faltava", () => {
    // Caso sem status "pago" no banco.
    const r = parcela({ amount: 50, due_date: ONTEM, status: "vencido" });
    expect(bucketOf(r, 50)).toBe("pago");
  });
});

describe("parcela comum", () => {
  it("a vencer é pendente, e o valor original é o próprio saldo", () => {
    const r = parcela({ amount: 185, due_date: AMANHA });
    expect(bucketOf(r, 0)).toBe("pendente");
    expect(saldoDe(r, 0, "pendente")).toBe(185);
    expect(valorOriginalDe(r, 0, "pendente")).toBe(185);
  });

  it("vencendo hoje ainda não está vencida", () => {
    const r = parcela({ amount: 100, due_date: HOJE });
    expect(bucketOf(r, 0)).toBe("pendente");
  });
});

describe("o total de um acordo fecha", () => {
  it("soma só o que está realmente em aberto", () => {
    // Acordo em 3 parcelas: a 1ª quitada, a 2ª com pagamento parcial e vencida,
    // a 3ª inteira e vencida. Mais uma parcela antiga, cancelada pelo acordo.
    const linhas: Array<[Receivable, number]> = [
      [parcela({ amount: 215, due_date: ONTEM, status: "pago" }), 215],
      [parcela({ amount: 130, due_date: ONTEM, status: "vencido" }), 85],
      [parcela({ amount: 185, due_date: ONTEM, status: "vencido" }), 0],
      [parcela({ amount: 70, due_date: ONTEM, status: "cancelado" }), 0],
    ];

    const emAberto = linhas.reduce(
      (soma, [r, pago]) => soma + saldoDe(r, pago, bucketOf(r, pago)), 0,
    );

    // 130 + 185. Nem os 70 cancelados, nem o desconto em dobro na segunda.
    expect(emAberto).toBe(315);

    const vencidas = linhas.filter(([r, pago]) => bucketOf(r, pago) === "vencido");
    expect(vencidas).toHaveLength(2);
  });
});
