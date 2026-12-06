/**
 * Leitura do extrato do banco (OFX e CSV) para dar baixa nas parcelas.
 *
 * O arquivo é lido AQUI, no navegador: o extrato não sobe para servidor nenhum.
 * O que vai para o banco de dados são só os lançamentos já interpretados, pela
 * função import_bank_statement.
 *
 * Preferir sempre o OFX quando o banco oferecer: ele traz o FITID, que é o
 * identificador único do lançamento. Com ele, reimportar o mesmo extrato não
 * duplica nada. No CSV esse identificador não existe e o sistema monta um a
 * partir de data + valor + descrição, que é bom mas não infalível: dois Pix
 * iguais no mesmo dia viram um só, e o segundo precisa ser lançado à mão.
 */

export interface BankEntry {
  /** Identificador do lançamento no banco (FITID). Vazio no CSV. */
  fit_id: string | null;
  /** Data do lançamento, em AAAA-MM-DD. */
  posted_at: string;
  /** Positivo = entrou dinheiro. Negativo = saiu. */
  amount: number;
  /** A descrição crua, como o banco escreveu. */
  memo: string;
  /** Nome de quem pagou, extraído da descrição. */
  payer_name: string | null;
  /** CPF/CNPJ de quem pagou, quando o banco informa. */
  payer_doc: string | null;
  kind: "pix" | "ted" | "outro";
}

export interface ParseResult {
  entries: BankEntry[];
  formato: "ofx" | "csv";
  /** Linhas que não deu para entender, para avisar em vez de sumir com elas. */
  ignoradas: number;
}

/** Palavras que o banco põe na frente do nome e não fazem parte dele. */
const RUIDO = new Set([
  "PIX", "PIXS", "TRANSF", "TRANSFERENCIA", "TRANSFERÊNCIA", "RECEBIDO", "RECEBIDA",
  "RECEB", "ENVIADO", "CREDITO", "CRÉDITO", "CRED", "DEBITO", "DÉBITO", "DEB",
  "TED", "DOC", "QRS", "QRE", "QR", "CIP", "ELET", "ELETRON", "REMET", "REMETENTE",
  "FAVORECIDO", "DE", "DA", "DO", "PARA", "VALOR", "AVULSO", "MESMA", "TITULARIDADE",
  "INT", "ITAU", "ITAÚ", "AG", "CC", "CONTA", "BCO", "BANCO", "LIQUIDACAO", "LIQUIDAÇÃO",
]);

/**
 * Tira do texto do banco o que não é nome e devolve o que sobrou.
 * "PIX TRANSF AMANDA DA SILVA BOENO 24/11" -> "AMANDA DA SILVA BOENO"
 *
 * Mantém as preposições do meio do nome ("DA SILVA"), porque quem compara é a
 * função jmk_nome_chave no banco, que já sabe ignorá-las. Só o começo é limpo.
 */
/**
 * No extrato do Itaú o nome do pagador aparece duas vezes: primeiro abreviado,
 * num campo de 7 caracteres grudado na data, e depois por extenso.
 *
 *   "PIX RECEBIDO ADRIANE01/12 ADRIANE MEIRELES LIMA 342.388.9XX-XX"
 *                  \_____/\___/ \___________________/
 *                  abrev.  data      nome de verdade
 *
 * Sem tratar isso o nome sai "ADRIANE ADRIANE MEIRELES LIMA" e não casa com
 * cadastro nenhum. Quando sobra nome depois da data, é esse que vale.
 *
 * Em extrato que põe a data no fim ("AMANDA DA SILVA BOENO 24/11") não sobra
 * nada depois dela, e aí a descrição inteira continua valendo.
 */
function nomeDepoisDaData(memo: string): string | null {
  const data = memo.match(/\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?/);
  if (!data || data.index === undefined) return null;

  const resto = memo.slice(data.index + data[0].length);
  const letras = resto.replace(/[^\p{L}]/gu, "");
  return letras.length >= 3 ? resto : null;
}

export function extrairNome(memo: string): string | null {
  if (!memo) return null;

  const limpo = (nomeDepoisDaData(memo) ?? memo)
    // datas e horas soltas no fim da descrição
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
    // CPF/CNPJ pontuado ou mascarado
    .replace(/\b[\d*]{2,3}[.\s][\d*]{3}[.\s][\d*]{3}[-\s]?[\d*]{2}\b/g, " ")
    // números de agência, conta e identificadores
    .replace(/\b\d{4,}\b/g, " ")
    .replace(/[^\p{L}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!limpo) return null;

  const palavras = limpo.split(" ");

  // Corta o ruído só do começo: no meio, "DA"/"DE" fazem parte do nome.
  let i = 0;
  while (i < palavras.length && RUIDO.has(palavras[i].toUpperCase())) i++;

  const nome = palavras
    .slice(i)
    // descarta iniciais soltas do fim ("AMANDA S" -> "AMANDA"), que não
    // identificam ninguém e só atrapalhariam a comparação
    .filter((p) => p.length > 1)
    .join(" ")
    .trim();

  return nome.length >= 3 ? nome.toUpperCase() : null;
}

/** CPF/CNPJ só quando vem pontuado — número solto pode ser agência ou conta. */
export function extrairDoc(memo: string): string | null {
  if (!memo) return null;
  const m = memo.match(/\b(\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})\b/);
  if (!m) return null;
  const digitos = m[1].replace(/\D/g, "");
  return digitos.length === 11 || digitos.length === 14 ? digitos : null;
}

const PREPOSICOES = new Set(["DA", "DE", "DO", "DAS", "DOS", "E", "DI", "DU"]);

/** Maiúsculas, sem acento, só letras/números e espaços simples. */
function normalizar(texto: string): string {
  return (texto || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A busca de cliente na fila do extrato. Cada palavra digitada tem de aparecer
 * no nome da cliente, em qualquer ordem, sem ligar para acento e ignorando
 * "DA/DE/DOS". Assim o nome do Pix, "FRANCISCA ROMANA DA SILVA", acha a
 * cliente cadastrada como "Francisca Romana Silva".
 *
 * Só sugere: quem decide é a pessoa, clicando no nome. Por isso aqui pode ser
 * mais solta que a jmk_nome_chave do banco, que dá baixa sozinha.
 */
export function clienteCombina(nomeCliente: string, termo: string): boolean {
  const nome = normalizar(nomeCliente);
  const t = normalizar(termo);
  if (t.length < 2 || !nome) return false;

  const palavras = t.split(" ").filter((p) => !PREPOSICOES.has(p));
  // Só preposição digitada ("DA"): compara o texto inteiro, como antes.
  if (palavras.length === 0) return nome.includes(t);
  return palavras.every((p) => nome.includes(p));
}

function classificar(memo: string): BankEntry["kind"] {
  const t = (memo || "").toUpperCase();
  if (/\bPIX\b/.test(t)) return "pix";
  if (/\b(TED|DOC)\b/.test(t)) return "ted";
  return "outro";
}

/** <DTPOSTED>20261124120000[-3:BRT] -> 2026-11-24 */
function dataOfx(bruto: string): string | null {
  const m = (bruto || "").match(/(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function tag(bloco: string, nome: string): string {
  // O OFX é SGML: a tag pode não ter fechamento, então vale até o próximo
  // "<" ou até a quebra de linha.
  const re = new RegExp(`<${nome}>([^<\\r\\n]*)`, "i");
  const m = bloco.match(re);
  return m ? m[1].trim() : "";
}

function lerOfx(texto: string): ParseResult {
  const entries: BankEntry[] = [];
  let ignoradas = 0;

  const blocos = texto.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) ?? [];
  for (const bloco of blocos) {
    const data = dataOfx(tag(bloco, "DTPOSTED"));
    // O OFX pode vir com decimal em ponto ("240.00") ou em vírgula
    // ("1.234,56"). Só quando há vírgula o ponto é separador de milhar.
    const bruto = tag(bloco, "TRNAMT");
    const valor = Number(
      bruto.includes(",") ? bruto.replace(/\./g, "").replace(",", ".") : bruto,
    );
    if (!data || !Number.isFinite(valor) || valor === 0) {
      ignoradas++;
      continue;
    }

    const memo = [tag(bloco, "MEMO"), tag(bloco, "NAME")].filter(Boolean).join(" ").trim();
    entries.push({
      fit_id: tag(bloco, "FITID") || null,
      posted_at: data,
      amount: valor,
      memo,
      payer_name: valor > 0 ? extrairNome(memo) : null,
      payer_doc: valor > 0 ? extrairDoc(memo) : null,
      kind: classificar(memo + " " + tag(bloco, "TRNTYPE")),
    });
  }

  return { entries, formato: "ofx", ignoradas };
}

/** 1.234,56 ou -1234.56 -> número. Devolve null se não for valor. */
function valorBr(bruto: string): number | null {
  const t = (bruto || "").trim().replace(/R\$\s*/gi, "").replace(/\s/g, "");
  if (!t || !/\d/.test(t)) return null;
  const negativo = /^-/.test(t) || /-$/.test(t) || /^\(.*\)$/.test(t);
  const limpo = t.replace(/[()-]/g, "");
  // Vírgula como decimal (padrão brasileiro) quando ela vem depois do ponto.
  const n = limpo.includes(",")
    ? Number(limpo.replace(/\./g, "").replace(",", "."))
    : Number(limpo);
  if (!Number.isFinite(n)) return null;
  return negativo ? -Math.abs(n) : n;
}

/** Data no formato brasileiro ocupando a coluna inteira. */
const DATA_BR = /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/;

/**
 * O extrato em CSV do Santander quebra cada lançamento em DUAS linhas:
 *
 *   06/12/2026;Pix recebido
 *   FULANA DE TAL;225,36;1.234,56
 *
 * A de cima traz a data e o tipo; a de baixo, quem pagou, o valor e o saldo.
 * Sozinha nenhuma das duas é um lançamento — falta valor numa e data na outra —
 * e o arquivo inteiro era descartado ("Não achei lançamento nesse arquivo").
 *
 * Quando esse par aparece, as duas viram uma linha só. Extrato que já põe tudo
 * numa linha não é tocado, porque aí a linha da data também tem valor.
 */
function juntarLinhaPartida(linhas: string[][]): string[][] {
  const temData = (cols: string[]) => cols.some((c) => DATA_BR.test(c));
  const temValor = (cols: string[]) =>
    cols.some((c) => !DATA_BR.test(c) && /\d/.test(c) && valorBr(c) !== null);

  const saida: string[][] = [];
  for (let i = 0; i < linhas.length; i++) {
    const atual = linhas[i];
    const proxima = linhas[i + 1];
    const partida =
      proxima !== undefined &&
      temData(atual) &&
      !temValor(atual) &&
      !temData(proxima) &&
      temValor(proxima);

    if (partida) {
      saida.push([...atual, ...proxima]);
      i++; // a segunda linha já foi consumida
    } else {
      saida.push(atual);
    }
  }
  return saida;
}

/**
 * Escolhe o separador pela linha que parece a tabela, não pela primeira.
 * Extratos começam com cabeçalho solto ("Extrato de conta corrente", nome,
 * agência, conta), onde não há separador nenhum para contar.
 */
function escolherSeparador(linhas: string[]): string {
  let melhor = ";";
  let melhorNota = -1;
  for (const sep of [";", ",", "\t", "|"]) {
    // Vale o separador que mais linhas usam para isolar uma data ou um valor.
    // A data pesa mais: um "80,00" partido ao meio deixa um "00" que parece
    // número, então contar só número elegeria a vírgula em arquivo com TAB.
    const nota = linhas.reduce((acc, l) => {
      const cols = l.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));
      if (cols.length < 2) return acc;
      const temData = cols.some((c) => DATA_BR.test(c));
      const temValor = cols.some((c) => {
        const v = valorBr(c);
        return v !== null && v !== 0 && !DATA_BR.test(c);
      });
      return acc + (temData ? 2 : 0) + (temValor ? 1 : 0);
    }, 0);
    if (nota > melhorNota) {
      melhorNota = nota;
      melhor = sep;
    }
  }
  return melhor;
}

function lerCsv(texto: string): ParseResult {
  const entries: BankEntry[] = [];
  let ignoradas = 0;

  const brutas = texto.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const sep = escolherSeparador(brutas);
  const linhas = juntarLinhaPartida(
    brutas.map((l) => l.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""))),
  );

  for (const cols of linhas) {
    // Data no formato brasileiro em qualquer coluna.
    const iData = cols.findIndex((c) => DATA_BR.test(c));
    if (iData < 0) {
      ignoradas++;
      continue;
    }
    const [d, m, a] = cols[iData].split(/[/-]/);
    const ano = a.length === 2 ? `20${a}` : a;
    const data = `${ano}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;

    // O valor é a última coluna numérica que não seja a própria data.
    // Em extratos com saldo, a penúltima é o valor e a última é o saldo —
    // por isso procuro de trás para frente e, se houver duas, uso a primeira
    // encontrada de direita para esquerda que não seja o saldo acumulado.
    const numericas: { i: number; v: number }[] = [];
    cols.forEach((c, i) => {
      if (i === iData) return;
      const v = valorBr(c);
      if (v !== null && /[\d]/.test(c) && !DATA_BR.test(c)) numericas.push({ i, v });
    });
    if (numericas.length === 0) {
      ignoradas++;
      continue;
    }
    const escolhida = numericas.length >= 2 ? numericas[numericas.length - 2] : numericas[0];
    const valor = escolhida.v;
    if (!Number.isFinite(valor) || valor === 0) {
      ignoradas++;
      continue;
    }

    const memo = cols
      .filter((c, i) => i !== iData && i !== escolhida.i && c && !/^-?[\d.,]+$/.test(c))
      .join(" ")
      .trim();

    entries.push({
      fit_id: null,
      posted_at: data,
      amount: valor,
      memo,
      payer_name: valor > 0 ? extrairNome(memo) : null,
      payer_doc: valor > 0 ? extrairDoc(memo) : null,
      kind: classificar(memo),
    });
  }

  return { entries, formato: "csv", ignoradas };
}

/**
 * Lê o conteúdo de um extrato e devolve os lançamentos.
 * Reconhece OFX pelo conteúdo, não pela extensão — alguns bancos entregam OFX
 * com nome .txt.
 */
export function lerExtrato(texto: string): ParseResult {
  if (/<STMTTRN>/i.test(texto) || /<OFX>/i.test(texto)) return lerOfx(texto);
  return lerCsv(texto);
}
