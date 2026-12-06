import { describe, it, expect } from "vitest";
import { lerExtrato, extrairNome, extrairDoc, clienteCombina } from "@/lib/bankStatement";

// O extrato é a fonte que vai dar baixa sozinha nas parcelas. Um erro de
// leitura aqui vira dinheiro lançado na cliente errada, então cada formato que
// o banco entrega tem caso de teste.

describe("extrairNome", () => {
  it("tira o 'PIX TRANSF' da frente e devolve o nome", () => {
    expect(extrairNome("PIX TRANSF AMANDA DA SILVA BOENO")).toBe("AMANDA DA SILVA BOENO");
  });

  it("tira a data colada no fim da descrição", () => {
    expect(extrairNome("PIX RECEBIDO MARIA APARECIDA SILVA 24/11")).toBe("MARIA APARECIDA SILVA");
  });

  it("mantém as preposições do meio do nome", () => {
    // Quem compara é a jmk_nome_chave no banco, que já ignora DA/DE/DOS.
    expect(extrairNome("PIX MARIA DOS ANJOS ALVES OLIVEIRA")).toBe("MARIA DOS ANJOS ALVES OLIVEIRA");
  });

  it("descarta iniciais soltas, que não identificam ninguém", () => {
    expect(extrairNome("PIX TRANSF AMANDA S")).toBe("AMANDA");
  });

  it("não inventa nome quando a descrição é só código", () => {
    expect(extrairNome("PIX 00123456789 AG 1234 CC 567890")).toBeNull();
    expect(extrairNome("")).toBeNull();
  });

  it("não confunde CPF mascarado com nome", () => {
    expect(extrairNome("PIX ***.456.789-** ANA DUARTE")).toBe("ANA DUARTE");
  });
});

describe("extrairDoc", () => {
  it("lê o CPF quando vem pontuado", () => {
    expect(extrairDoc("PIX AMANDA 123.456.789-09")).toBe("12345678909");
  });

  it("lê o CNPJ quando vem pontuado", () => {
    expect(extrairDoc("TED LOJA 12.345.678/0001-95")).toBe("12345678000195");
  });

  it("ignora número solto, que pode ser agência ou conta", () => {
    // Pegar 11 dígitos quaisquer como CPF daria baixa na cliente errada.
    expect(extrairDoc("PIX AMANDA 12345678909")).toBeNull();
  });
});

describe("lerExtrato — OFX", () => {
  const ofx = `OFXHEADER:100
<OFX>
<BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20261124120000[-3:BRT]
<TRNAMT>240.00
<FITID>2026112400001
<MEMO>PIX TRANSF AMANDA DA SILVA BOENO
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261124120000[-3:BRT]
<TRNAMT>-89.90
<FITID>2026112400002
<MEMO>PAGAMENTO FORNECEDOR
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20261125120000[-3:BRT]
<TRNAMT>1.234,56
<FITID>2026112500001
<MEMO>PIX RECEBIDO MARIA APARECIDA SILVA DE MOURA
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1>
</OFX>`;

  it("reconhece o formato pelo conteúdo, não pela extensão", () => {
    expect(lerExtrato(ofx).formato).toBe("ofx");
  });

  it("lê os três lançamentos com data, valor e identificador", () => {
    const { entries } = lerExtrato(ofx);
    expect(entries).toHaveLength(3);

    expect(entries[0]).toMatchObject({
      fit_id: "2026112400001",
      posted_at: "2026-11-24",
      amount: 240,
      payer_name: "AMANDA DA SILVA BOENO",
      kind: "pix",
    });
  });

  it("guarda a saída de dinheiro, mas sem procurar pagador nela", () => {
    const saida = lerExtrato(ofx).entries[1];
    expect(saida.amount).toBe(-89.9);
    expect(saida.payer_name).toBeNull();
  });

  it("entende valor com vírgula e ponto de milhar", () => {
    expect(lerExtrato(ofx).entries[2].amount).toBe(1234.56);
  });
});

describe("lerExtrato — CSV", () => {
  it("acha a data, o valor e a descrição em qualquer ordem de colunas", () => {
    const csv = [
      "data;lancamento;valor;saldo",
      "24/11/2026;PIX TRANSF AMANDA DA SILVA BOENO;240,00;1.500,00",
      "24/11/2026;PAGAMENTO FORNECEDOR;-89,90;1.410,10",
    ].join("\n");

    const { entries, formato } = lerExtrato(csv);
    expect(formato).toBe("csv");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      posted_at: "2026-11-24",
      amount: 240,
      payer_name: "AMANDA DA SILVA BOENO",
      kind: "pix",
      fit_id: null,
    });
    expect(entries[1].amount).toBe(-89.9);
  });

  it("pula o cabeçalho e as linhas sem data", () => {
    const csv = [
      "Extrato da conta",
      "data;lancamento;valor",
      "SALDO ANTERIOR;;1.000,00",
      "25/11/2026;PIX RECEBIDO ANA DUARTE;266,50",
    ].join("\n");

    const { entries, ignoradas } = lerExtrato(csv);
    expect(entries).toHaveLength(1);
    expect(entries[0].amount).toBe(266.5);
    expect(entries[0].payer_name).toBe("ANA DUARTE");
    expect(ignoradas).toBe(3);
  });

  it("aceita vírgula como separador de coluna", () => {
    const csv = "01/12/2026,PIX RECEBIDO EDILAINE CORREA DA SILVA,349.63";
    const { entries } = lerExtrato(csv);
    expect(entries).toHaveLength(1);
    expect(entries[0].amount).toBe(349.63);
    expect(entries[0].posted_at).toBe("2026-12-01");
  });
});

// O extrato do Itaú escreve o nome do pagador duas vezes: abreviado num campo
// de 7 caracteres grudado na data, e depois por extenso. Antes da correção o
// nome saía repetido ("FULANA FULANA DE TAL") e não casava com cadastro nenhum.
// Os casos abaixo são inventados, no formato exato do banco.
describe("extrairNome — nome repetido antes da data (extrato do Itaú)", () => {
  const casos: Array<[string, string]> = [
    ["PIX RECEBIDO MARIANA01/12 MARIANA FERREIRA LIMA", "MARIANA FERREIRA LIMA"],
    // abreviação com a inicial do sobrenome colada ("TIAGO W")
    ["PIX RECEBIDO TIAGO W01/12 TIAGO WILSON DA COSTA", "TIAGO WILSON DA COSTA"],
    // abreviação com espaço antes da data
    ["PIX RECEBIDO ROSANA 04/12 ROSANA GOMES", "ROSANA GOMES"],
    // nome composto dentro do campo abreviado ("JOAO PE")
    ["PIX RECEBIDO JOAO PE01/12 JOAO PEDRO DOS SANTOS", "JOAO PEDRO DOS SANTOS"],
    ["PIX RECEBIDO LUCIA I02/12 LUCIA INES DE SOUZA BARROS", "LUCIA INES DE SOUZA BARROS"],
  ];

  it.each(casos)("lê %s", (memo, esperado) => {
    expect(extrairNome(memo)).toBe(esperado);
  });

  it("não quebra o extrato que põe a data no fim", () => {
    // Aqui não sobra nome depois da data, então a descrição inteira continua
    // valendo — era o comportamento de antes.
    expect(extrairNome("PIX TRANSF AMANDA DA SILVA BOENO 24/11")).toBe("AMANDA DA SILVA BOENO");
  });

  it("não confunde o traço do documento com uma data", () => {
    expect(extrairNome("PIX RECEBIDO ANA DUARTE 000.000.000-00")).toBe("ANA DUARTE");
  });
});

// Os quatro casos que apareceram na fila do extrato em 04/12/2026, com nomes e
// CPFs trocados por fictícios (o repositório é público), mas no mesmo formato e
// com o mesmo tamanho de corte do campo abreviado. A tela mostrava, por
// exemplo, "MARIA MARIA INEIDE …" e "IGOR NA IGOR NATHAN …".
describe("extrairNome — casos da fila de 04/12/2026 (nome + CPF depois da data)", () => {
  const casos: Array<[string, string, string]> = [
    // inicial do sobrenome colada no campo abreviado ("MARIA I")
    ["PIX RECEBIDO MARTA I02/12 MARTA IOLANDA DE SOUZA BRITO 111.222.333-44",
      "MARTA IOLANDA DE SOUZA BRITO", "11122233344"],
    // preposição cortada no campo abreviado ("LUCAS D")
    ["PIX RECEBIDO LUCIO D02/12 LUCIO DOS SANTOS BORBA 222.333.444-55",
      "LUCIO DOS SANTOS BORBA", "22233344455"],
    // o corte cai no MEIO do primeiro nome ("FRANCIS" de FRANCISCA): o pedaço
    // não é uma palavra inteira do nome, e mesmo assim tem de sumir
    ["PIX RECEBIDO FABRICI02/12 FABRICIANA ROSA DA SILVA 333.444.555-66",
      "FABRICIANA ROSA DA SILVA", "33344455566"],
    // duas letras do segundo nome coladas na data ("IGOR NA")
    ["PIX RECEBIDO IVAN NA01/12 IVAN NATANAEL DA SILVA ALVES 444.555.666-77",
      "IVAN NATANAEL DA SILVA ALVES", "44455566677"],
  ];

  it.each(casos)("lê %s", (memo, nome, doc) => {
    expect(extrairNome(memo)).toBe(nome);
    expect(extrairDoc(memo)).toBe(doc);
  });

  it("vale também quando o campo abreviado não começa igual ao nome", () => {
    // O que está antes da data é descartado inteiro, sem comparar com o resto.
    expect(extrairNome("PIX RECEBIDO JO SANT02/12 MARIA JOSEFA SANTOS 555.666.777-88"))
      .toBe("MARIA JOSEFA SANTOS");
  });

  it("chega certo pelo CSV inteiro, não só pela função solta", () => {
    const csv = "Data;Lançamento;Valor\n02/12/2026;PIX RECEBIDO MARTA I02/12 MARTA IOLANDA DE SOUZA BRITO 111.222.333-44;190,00";
    const { entries } = lerExtrato(csv);
    expect(entries).toHaveLength(1);
    expect(entries[0].payer_name).toBe("MARTA IOLANDA DE SOUZA BRITO");
    expect(entries[0].payer_doc).toBe("11122233344");
    expect(entries[0].amount).toBe(190);
  });
});

describe("clienteCombina — busca de cliente na fila do extrato", () => {
  it("acha a cliente pelo nome do Pix já corrigido", () => {
    expect(clienteCombina("MARTA IOLANDA DE SOUZA BRITO", "MARTA IOLANDA DE SOUZA BRITO")).toBe(true);
  });

  it("ignora preposição, acento e ordem", () => {
    expect(clienteCombina("Fabríciana Rosa Silva", "FABRICIANA ROSA DA SILVA")).toBe(true);
    expect(clienteCombina("Silva, Fabriciana Rosa", "fabriciana silva")).toBe(true);
  });

  it("continua achando por pedaço do nome, como antes", () => {
    expect(clienteCombina("Raquel Correa", "raque")).toBe(true);
  });

  it("não sugere cliente a quem falta uma das palavras digitadas", () => {
    expect(clienteCombina("Marta Iolanda de Souza Brito", "MARTA IOLANDA BORGES")).toBe(false);
  });

  it("exige pelo menos duas letras", () => {
    expect(clienteCombina("Ana", "a")).toBe(false);
  });
});

// O CSV do Santander quebra cada lançamento em duas linhas: a data e o tipo
// numa, o pagador, o valor e o saldo na seguinte. Antes disso o arquivo inteiro
// era descartado ("Não achei lançamento nesse arquivo"), porque nenhuma das
// duas linhas sozinha tem data E valor. Arquivo fictício, no formato real.
describe("CSV do Santander (lançamento em duas linhas)", () => {
  const extrato = [
    "Extrato de conta corrente",
    "Nome;FULANO DE TAL ME",
    "Agência;1234",
    "Conta;12345-6",
    "Período do extrato;30/11/2026 a 06/12/2026",
    "Lançamentos:",
    "Data;Lançamento;Valor;Saldo",
    "06/12/2026;Pix recebido",
    "MARIANA FERREIRA LIMA;225,36;1.234,56",
    "05/12/2026;Tarifa pacote",
    "CESTA DE SERVICOS;-45,00;1.009,20",
  ].join("\n");

  it("lê os dois lançamentos e descarta só o cabeçalho", () => {
    const r = lerExtrato(extrato);
    expect(r.formato).toBe("csv");
    expect(r.entries).toHaveLength(2);
    expect(r.ignoradas).toBe(7);
  });

  it("pega o valor, não o saldo", () => {
    const [pix, tarifa] = lerExtrato(extrato).entries;
    expect(pix.amount).toBe(225.36);
    expect(tarifa.amount).toBe(-45);
  });

  it("junta o tipo da primeira linha com o pagador da segunda", () => {
    const [pix] = lerExtrato(extrato).entries;
    expect(pix.posted_at).toBe("2026-12-06");
    expect(pix.payer_name).toBe("MARIANA FERREIRA LIMA");
    expect(pix.kind).toBe("pix");
  });

  it("não tenta achar pagador em saída de dinheiro", () => {
    const [, tarifa] = lerExtrato(extrato).entries;
    expect(tarifa.payer_name).toBeNull();
    expect(tarifa.kind).toBe("outro");
  });

  it("não mexe no extrato que já põe tudo numa linha só", () => {
    const umaLinha = [
      "data;lancamento;valor;saldo",
      "06/12/2026;PIX RECEBIDO ROSANA GOMES;80,00;1.000,00",
      "05/12/2026;PIX RECEBIDO TIAGO COSTA;120,00;920,00",
    ].join("\n");
    const r = lerExtrato(umaLinha);
    expect(r.entries).toHaveLength(2);
    expect(r.entries[0].amount).toBe(80);
    expect(r.entries[0].payer_name).toBe("ROSANA GOMES");
    expect(r.entries[1].amount).toBe(120);
  });

  it("acha o separador mesmo com cabeçalho solto antes da tabela", () => {
    // A primeira linha não tem separador nenhum; antes o leitor decidia por ela.
    const comVirgula = [
      "Extrato de conta corrente",
      "06/12/2026,PIX RECEBIDO ROSANA GOMES,80.00,1000.00",
    ].join("\n");
    const r = lerExtrato(comVirgula);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].amount).toBe(80);
  });

  it("entende tabulação, para extrato colado de planilha", () => {
    const comTab = "06/12/2026\tPIX RECEBIDO ROSANA GOMES\t80,00\t1.000,00";
    const r = lerExtrato(comTab);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].payer_name).toBe("ROSANA GOMES");
  });
});
