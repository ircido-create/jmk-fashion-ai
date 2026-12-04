/**
 * Acesso ao banco para a baixa pelo extrato.
 *
 * As tabelas (bank_statement_entries, bank_payer_links) e as funções
 * (import_bank_statement, link_bank_entry, ignore_bank_entry) entraram pela
 * migração 20261204093000. O src/integrations/supabase/types.ts é gerado pelo
 * Lovable e só vai conhecê-las quando ele regerar os tipos — até lá, todo o
 * acesso a elas fica concentrado aqui, com um cast só e bem comentado, em vez
 * de espalhar remendo de tipo pela tela.
 */
import { supabase } from "@/integrations/supabase/client";
import type { BankEntry } from "@/lib/bankStatement";

export interface ResumoImportacao {
  /** Lançamentos novos, que entraram agora. */
  importados: number;
  /** Lançamentos que já estavam no sistema (reimportação do mesmo extrato). */
  repetidos: number;
  /** Viraram baixa de parcela sozinhos. */
  baixados: number;
  /** O dinheiro entrou, mas a parcela já tinha sido baixada pelo outro caminho. */
  ja_baixados: number;
  /** Precisam de conferência: pagador não identificado, valor que não fecha. */
  pendentes: number;
  /** Não são recebimento de cliente (saídas, tarifas, outros créditos). */
  ignorados: number;
}

export interface LancamentoPendente {
  id: string;
  posted_at: string;
  amount: number;
  memo: string | null;
  payer_name: string | null;
  payer_doc: string | null;
  note: string | null;
  customer_id: string | null;
}

type RpcDoExtrato = "import_bank_statement" | "link_bank_entry" | "ignore_bank_entry";

interface Resposta {
  data: unknown;
  error: { message: string } | null;
}

interface ConsultaOrdenada {
  order: (coluna: string, opts: { ascending: boolean }) => PromiseLike<Resposta>;
}

interface SemTipos {
  from: (tabela: string) => {
    select: (colunas: string) => {
      eq: (coluna: string, valor: string) => ConsultaOrdenada;
      in: (coluna: string, valores: string[]) => ConsultaOrdenada;
    };
  };
  rpc: (nome: RpcDoExtrato, args: Record<string, unknown>) => PromiseLike<Resposta>;
}

const db = supabase as unknown as SemTipos;

function erro(resposta: Resposta, oQue: string): void {
  if (resposta.error) throw new Error(`${oQue}: ${resposta.error.message}`);
}

/** Manda os lançamentos lidos do arquivo. O extrato em si nunca sai do navegador. */
export async function importarExtrato(
  entries: BankEntry[],
  nomeDoArquivo: string,
): Promise<ResumoImportacao> {
  const r = await db.rpc("import_bank_statement", {
    p_entries: entries,
    p_filename: nomeDoArquivo,
  });
  erro(r, "Não deu para importar o extrato");
  return r.data as ResumoImportacao;
}

/** Os lançamentos que o sistema não conseguiu resolver sozinho. */
export async function listarPendentes(): Promise<LancamentoPendente[]> {
  const r = await db
    .from("bank_statement_entries")
    .select("id, posted_at, amount, memo, payer_name, payer_doc, note, customer_id")
    .eq("status", "pendente")
    .order("posted_at", { ascending: false });
  erro(r, "Não deu para ler a fila do extrato");
  return (r.data ?? []) as LancamentoPendente[];
}

/**
 * Diz de qual cliente é o lançamento. Dá a baixa e guarda o vínculo: o mesmo
 * pagador passa a ser reconhecido sozinho nas próximas importações.
 */
export async function vincularCliente(
  entryId: string,
  customerId: string,
): Promise<{ status: string; nota: string | null }> {
  const r = await db.rpc("link_bank_entry", {
    p_entry_id: entryId,
    p_customer_id: customerId,
    p_aprender: true,
  });
  erro(r, "Não deu para vincular a cliente");
  return r.data as { status: string; nota: string | null };
}

/** Tira da fila o que não é pagamento de cliente. Não mexe em parcela. */
export async function ignorarLancamento(entryId: string, nota?: string): Promise<void> {
  const r = await db.rpc("ignore_bank_entry", { p_entry_id: entryId, p_note: nota ?? null });
  erro(r, "Não deu para arquivar o lançamento");
}
