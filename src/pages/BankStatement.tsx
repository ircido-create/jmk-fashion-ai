import { useEffect, useMemo, useRef, useState } from "react";
import { PageHeader, GlassCard } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { lerExtrato, clienteCombina, type BankEntry } from "@/lib/bankStatement";
import {
  importarExtrato, listarPendentes, vincularCliente, ignorarLancamento,
  type ResumoImportacao, type LancamentoPendente,
} from "@/lib/bankStatementDb";
import {
  Upload, Landmark, CheckCircle2, AlertTriangle, Ban, Loader2, FileText,
} from "lucide-react";

interface ClienteOpt { id: string; name: string; phone: string | null }

const reais = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const dataBr = (iso: string) => {
  const [a, m, d] = iso.split("-");
  return `${d}/${m}/${a}`;
};

export default function BankStatement() {
  const { toast } = useToast();
  const inputArquivo = useRef<HTMLInputElement>(null);

  const [lidos, setLidos] = useState<BankEntry[] | null>(null);
  const [nomeArquivo, setNomeArquivo] = useState("");
  const [formato, setFormato] = useState<"ofx" | "csv" | null>(null);
  const [naoEntendidas, setNaoEntendidas] = useState(0);
  const [importando, setImportando] = useState(false);
  const [resumo, setResumo] = useState<ResumoImportacao | null>(null);

  const [pendentes, setPendentes] = useState<LancamentoPendente[]>([]);
  const [carregandoFila, setCarregandoFila] = useState(true);
  const [clientes, setClientes] = useState<ClienteOpt[]>([]);
  const [buscaPor, setBuscaPor] = useState<Record<string, string>>({});
  const [agindoEm, setAgindoEm] = useState<string | null>(null);

  const recarregarFila = async () => {
    setCarregandoFila(true);
    try {
      setPendentes(await listarPendentes());
    } catch (e) {
      toast({
        title: "Não deu para ler a fila",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      });
    } finally {
      setCarregandoFila(false);
    }
  };

  useEffect(() => {
    void recarregarFila();
    void (async () => {
      const { data } = await supabase
        .from("customers")
        .select("id, name, phone")
        .order("name")
        .limit(5000);
      setClientes((data ?? []) as ClienteOpt[]);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const recebimentos = useMemo(
    () => (lidos ?? []).filter((e) => e.amount > 0 && (e.kind === "pix" || e.kind === "ted")),
    [lidos],
  );
  const saidas = useMemo(() => (lidos ?? []).filter((e) => e.amount <= 0), [lidos]);
  const semNome = useMemo(() => recebimentos.filter((e) => !e.payer_name).length, [recebimentos]);
  const totalRecebido = useMemo(
    () => recebimentos.reduce((s, e) => s + e.amount, 0),
    [recebimentos],
  );

  async function escolherArquivo(file: File | null) {
    setResumo(null);
    if (!file) {
      setLidos(null);
      return;
    }
    try {
      const texto = await file.text();
      const r = lerExtrato(texto);
      if (r.entries.length === 0) {
        toast({
          title: "Não achei lançamento nesse arquivo",
          description:
            "Baixe o extrato no formato OFX, se o banco oferecer — é o que traz o identificador de cada lançamento.",
          variant: "destructive",
        });
        setLidos(null);
        return;
      }
      setLidos(r.entries);
      setFormato(r.formato);
      setNaoEntendidas(r.ignoradas);
      setNomeArquivo(file.name);
    } catch (e) {
      toast({
        title: "Não deu para ler o arquivo",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      });
    }
  }

  async function importar() {
    if (!lidos) return;
    setImportando(true);
    try {
      const r = await importarExtrato(lidos, nomeArquivo);
      setResumo(r);
      setLidos(null);
      if (inputArquivo.current) inputArquivo.current.value = "";
      await recarregarFila();
      toast({
        title: r.baixados > 0 ? `${r.baixados} parcela(s) baixada(s)` : "Extrato importado",
        description:
          `${r.importados} lançamento(s) novo(s), ${r.repetidos} já conhecido(s).` +
          (r.pendentes > 0 ? ` ${r.pendentes} precisa(m) de conferência.` : ""),
      });
    } catch (e) {
      toast({
        title: "A importação falhou",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      });
    } finally {
      setImportando(false);
    }
  }

  function candidatas(entry: LancamentoPendente): ClienteOpt[] {
    const termo = (buscaPor[entry.id] ?? entry.payer_name ?? "").trim();
    if (termo.length < 2) return [];
    const digitos = termo.replace(/\D/g, "");
    return clientes
      .filter(
        (c) =>
          clienteCombina(c.name, termo) ||
          // telefone só quando foi digitado número, senão "" casaria com tudo
          (digitos.length >= 4 && (c.phone ?? "").replace(/\D/g, "").includes(digitos)),
      )
      .slice(0, 6);
  }

  async function vincular(entry: LancamentoPendente, cliente: ClienteOpt) {
    setAgindoEm(entry.id);
    try {
      const r = await vincularCliente(entry.id, cliente.id);
      await recarregarFila();
      // Tres desfechos: virou baixa, ja estava baixado (sai da fila sozinho) ou
      // sobrou algo para conferir. So o ultimo e problema.
      if (r.status === "conciliado") {
        toast({
          title: "Baixa feita",
          description: `${reais(entry.amount)} de ${cliente.name}. Da próxima vez esse pagador entra sozinho.`,
        });
      } else if (r.status === "ja_baixado") {
        toast({
          title: "Já estava baixado",
          description:
            `${reais(entry.amount)} de ${cliente.name} já tinha sido baixado pelo comprovante. ` +
            "Tirei da fila; nenhuma parcela foi mexida. Da próxima vez esse pagador entra sozinho.",
        });
      } else {
        toast({
          title: "Vinculado, mas sem baixa",
          description: r.nota ?? "Confira a conta da cliente.",
          variant: "destructive",
        });
      }
    } catch (e) {
      toast({
        title: "Não deu para vincular",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      });
    } finally {
      setAgindoEm(null);
    }
  }

  async function arquivar(entry: LancamentoPendente) {
    setAgindoEm(entry.id);
    try {
      await ignorarLancamento(entry.id);
      await recarregarFila();
      toast({ title: "Tirado da fila", description: "Nenhuma parcela foi mexida." });
    } catch (e) {
      toast({
        title: "Não deu para arquivar",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      });
    } finally {
      setAgindoEm(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="Extrato do banco"
        description="Dá baixa nas parcelas pelo que caiu na conta, sem depender do comprovante no WhatsApp."
      />

      {/* ------------------------------------------------------- importação */}
      <GlassCard className="mb-6">
        <div className="flex items-start gap-3 mb-4">
          <Landmark className="h-5 w-5 mt-0.5 text-primary shrink-0" />
          <div>
            <h2 className="font-semibold">Importar o extrato do dia</h2>
            <p className="text-sm text-muted-foreground mt-1">
              Baixe o extrato no app do banco e escolha o arquivo aqui. Prefira
              <strong> OFX</strong>: ele traz o identificador de cada lançamento, e com ele
              reimportar o mesmo extrato não duplica nada. O arquivo é lido no seu
              navegador — o extrato não sai daqui, só os lançamentos.
            </p>
          </div>
        </div>

        <input
          ref={inputArquivo}
          type="file"
          accept=".ofx,.csv,.txt"
          className="hidden"
          onChange={(e) => void escolherArquivo(e.target.files?.[0] ?? null)}
        />
        <Button variant="outline" onClick={() => inputArquivo.current?.click()}>
          <Upload className="h-4 w-4 mr-2" />
          Escolher arquivo do banco
        </Button>

        {lidos && (
          <div className="mt-5 border-t pt-4">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <FileText className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm font-medium">{nomeArquivo}</span>
              <Badge variant="secondary">{formato?.toUpperCase()}</Badge>
              {formato === "csv" && (
                <span className="text-xs text-amber-600 dark:text-amber-500">
                  sem identificador do banco — dois Pix iguais no mesmo dia viram um só
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4 text-sm">
              <div>
                <div className="text-muted-foreground text-xs">Recebimentos</div>
                <div className="font-semibold text-lg">{recebimentos.length}</div>
              </div>
              <div>
                <div className="text-muted-foreground text-xs">Total que entrou</div>
                <div className="font-semibold text-lg">{reais(totalRecebido)}</div>
              </div>
              <div>
                <div className="text-muted-foreground text-xs">Saídas (só registro)</div>
                <div className="font-semibold text-lg">{saidas.length}</div>
              </div>
              <div>
                <div className="text-muted-foreground text-xs">Sem pagador legível</div>
                <div className="font-semibold text-lg">{semNome}</div>
              </div>
            </div>

            {naoEntendidas > 0 && (
              <p className="text-xs text-muted-foreground mb-3">
                {naoEntendidas} linha(s) do arquivo não eram lançamento (cabeçalho, saldo) e
                ficaram de fora.
              </p>
            )}

            <div className="max-h-72 overflow-auto rounded-md border mb-4">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 sticky top-0">
                  <tr>
                    <th className="text-left p-2 font-medium">Dia</th>
                    <th className="text-left p-2 font-medium">Quem pagou</th>
                    <th className="text-right p-2 font-medium">Valor</th>
                  </tr>
                </thead>
                <tbody>
                  {recebimentos.map((e, i) => (
                    <tr key={`${e.fit_id ?? i}`} className="border-t">
                      <td className="p-2 whitespace-nowrap">{dataBr(e.posted_at)}</td>
                      <td className="p-2">
                        {e.payer_name ?? (
                          <span className="text-muted-foreground italic">
                            não deu para ler — vai para conferência
                          </span>
                        )}
                        <div className="text-xs text-muted-foreground truncate max-w-md">
                          {e.memo}
                        </div>
                      </td>
                      <td className="p-2 text-right whitespace-nowrap font-medium">
                        {reais(e.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Button onClick={() => void importar()} disabled={importando}>
              {importando ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <CheckCircle2 className="h-4 w-4 mr-2" />
              )}
              Importar e dar baixa
            </Button>
            <p className="text-xs text-muted-foreground mt-2">
              A baixa só sai sozinha quando o pagador é reconhecido e o valor fecha com
              parcela em aberto. Valor acima do saldo, pagador desconhecido ou pagamento que
              já foi baixado por outro caminho ficam para você conferir.
            </p>
          </div>
        )}

        {resumo && (
          <div className="mt-5 border-t pt-4">
            <h3 className="font-medium mb-3">Resultado da importação</h3>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
              <Linha rotulo="Parcelas baixadas" valor={resumo.baixados} destaque />
              <Linha rotulo="Já estavam baixadas" valor={resumo.ja_baixados} />
              <Linha rotulo="Para conferir" valor={resumo.pendentes} />
              <Linha rotulo="Lançamentos novos" valor={resumo.importados} />
              <Linha rotulo="Já conhecidos" valor={resumo.repetidos} />
              <Linha rotulo="Não são recebimento" valor={resumo.ignorados} />
            </div>
          </div>
        )}
      </GlassCard>

      {/* ----------------------------------------------------------- a fila */}
      <GlassCard>
        <div className="flex items-start gap-3 mb-4">
          <AlertTriangle className="h-5 w-5 mt-0.5 text-amber-500 shrink-0" />
          <div>
            <h2 className="font-semibold">
              Esperando você dizer de quem é
              {pendentes.length > 0 && (
                <Badge variant="secondary" className="ml-2">{pendentes.length}</Badge>
              )}
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Dinheiro que entrou na conta e o sistema não conseguiu ligar a uma cliente.
              Quando você disser de quem é, a baixa sai e o vínculo fica guardado — o mesmo
              pagador passa a ser reconhecido sozinho.
            </p>
          </div>
        </div>

        {carregandoFila ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-6">
            <Loader2 className="h-4 w-4 animate-spin" /> carregando…
          </div>
        ) : pendentes.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6">
            Nada esperando. Todo lançamento do extrato está resolvido.
          </p>
        ) : (
          <div className="space-y-3">
            {pendentes.map((p) => (
              <div key={p.id} className="rounded-md border p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <span className="font-medium">{reais(p.amount)}</span>
                    <span className="text-muted-foreground text-sm"> em {dataBr(p.posted_at)}</span>
                    {p.payer_name && (
                      <span className="text-sm"> — pagou: <strong>{p.payer_name}</strong></span>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void arquivar(p)}
                    disabled={agindoEm === p.id}
                  >
                    <Ban className="h-4 w-4 mr-1" />
                    Não é pagamento de cliente
                  </Button>
                </div>

                {p.memo && (
                  <div className="text-xs text-muted-foreground mt-1">{p.memo}</div>
                )}
                {p.note && (
                  <div className="text-xs text-amber-700 dark:text-amber-500 mt-1">{p.note}</div>
                )}

                <div className="mt-3">
                  <Input
                    placeholder="Procurar a cliente pelo nome ou telefone"
                    value={buscaPor[p.id] ?? p.payer_name ?? ""}
                    onChange={(e) =>
                      setBuscaPor((b) => ({ ...b, [p.id]: e.target.value }))
                    }
                  />
                  <div className="flex flex-wrap gap-2 mt-2">
                    {candidatas(p).map((c) => (
                      <Button
                        key={c.id}
                        size="sm"
                        variant="outline"
                        disabled={agindoEm === p.id}
                        onClick={() => void vincular(p, c)}
                      >
                        {agindoEm === p.id ? (
                          <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3 w-3 mr-1" />
                        )}
                        {c.name}
                      </Button>
                    ))}
                    {candidatas(p).length === 0 && (
                      <span className="text-xs text-muted-foreground">
                        {(buscaPor[p.id] ?? p.payer_name ?? "").trim().length < 2
                          ? "digite pelo menos duas letras do nome"
                          : "nenhuma cliente com esse nome — tente só o primeiro nome e o sobrenome"}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </GlassCard>
    </div>
  );
}

function Linha({ rotulo, valor, destaque }: { rotulo: string; valor: number; destaque?: boolean }) {
  return (
    <div>
      <div className="text-muted-foreground text-xs">{rotulo}</div>
      <div className={destaque && valor > 0 ? "font-bold text-lg text-primary" : "font-semibold text-lg"}>
        {valor}
      </div>
    </div>
  );
}
