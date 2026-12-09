// Cobrança automática diária pelo WhatsApp.
//
// O canal (BubbleWhats ou Meta) é escolhido em _shared/whatsapp-channel.ts.
// Pela Meta a mensagem precisa ser um modelo aprovado, porque a cobrança começa
// a conversa — e fora das 24h desde a última mensagem da cliente só modelo passa.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { getSecret } from "../_shared/secrets.ts";
import { canalAtivo, enviarTemplate } from "../_shared/whatsapp-channel.ts";

// Os nomes são os cadastrados na Meta. Ficam em variável para poder corrigir
// sem republicar, caso a aprovação saia com outro nome.
const MODELO_LEMBRETE = Deno.env.get("WHATSAPP_TEMPLATE_LEMBRETE") ?? "jmk_lembrete_vencimento";
const MODELO_COBRANCA = Deno.env.get("WHATSAPP_TEMPLATE_COBRANCA") ?? "jmk_cobranca_vencida";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-dunning-secret",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

/** Compara sem vazar pelo tempo de resposta onde as strings divergem. */
function secretsMatch(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

/**
 * A função dispara mensagens reais para clientes e roda com verify_jwt = false,
 * então precisa autorizar por conta própria. Aceita dois chamadores: o agendamento
 * (segredo no cabeçalho) e o botão do painel (JWT de admin).
 *
 * Nega por padrão. Antes, sem DUNNING_SECRET definido ela retornava true e o
 * endpoint ficava aberto para qualquer um disparar a cobrança da loja inteira.
 *
 * Devolve null quando autorizado, ou o motivo da recusa.
 */
async function motivoRecusa(req: Request): Promise<string | null> {
  // Variável da função ou, na falta dela, o cofre do banco — o mesmo que o agendamento lê.
  const segredo = await getSecret("DUNNING_SECRET", "dunning_secret");
  if (!segredo) {
    return "Segredo da cobrança não encontrado (DUNNING_SECRET ou cofre dunning_secret) — a cobrança automática está parada.";
  }

  const enviado = req.headers.get("x-dunning-secret");
  if (enviado && secretsMatch(enviado, segredo)) return null;

  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return enviado
      ? "Segredo inválido na chamada da cobrança automática."
      : "Chamada sem credencial — verifique se o agendamento envia o cabeçalho x-dunning-secret.";
  }
  try {
    const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData } = await authClient.auth.getUser();
    if (!userData?.user) return "Sessão inválida.";
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: isAdmin } = await admin.rpc("has_role", {
      _user_id: userData.user.id,
      _role: "admin",
    });
    return isAdmin ? null : "Apenas administradores podem disparar a cobrança.";
  } catch {
    return "Falha ao validar a credencial.";
  }
}

/**
 * Registra a recusa como rodada falha para o painel mostrar a interrupção — um
 * 401 silencioso pararia a cobrança sem ninguém perceber, que é exatamente o
 * problema que dunning_runs existe para evitar. Deduplicado por hora, para que
 * varredura na URL não encha a tabela.
 */
async function registrarRecusa(motivo: string) {
  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const umaHoraAtras = new Date(Date.now() - 3_600_000).toISOString();
    const { count } = await supabase
      .from("dunning_runs")
      .select("id", { count: "exact", head: true })
      .eq("status", "falha")
      .eq("erro", motivo)
      .gte("started_at", umaHoraAtras);
    if ((count ?? 0) > 0) return;

    await supabase.from("dunning_runs").insert({
      origem: "cron",
      status: "falha",
      erro: motivo,
      finished_at: new Date().toISOString(),
    });
  } catch (e) {
    console.error("falha ao registrar recusa da cobrança:", e);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const recusa = await motivoRecusa(req);
  if (recusa) {
    console.warn("cobrança recusada:", recusa);
    await registrarRecusa(recusa);
    return json({ error: "Não autorizado" }, 401);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const origem = req.headers.get("x-dunning-secret") ? "cron" : "manual";

  // Abre o registro antes do trabalho: se a rodada morrer no meio, a linha fica
  // como 'executando' e denuncia a interrupção.
  const { data: run } = await supabase
    .from("dunning_runs")
    .insert({ origem })
    .select("id")
    .single();
  const runId = run?.id as string | undefined;

  const fecharRun = async (campos: Record<string, unknown>) => {
    if (!runId) return;
    await supabase
      .from("dunning_runs")
      .update({ finished_at: new Date().toISOString(), ...campos })
      .eq("id", runId);
  };

  try {
    // Qual canal vai levar as mensagens de hoje. Decidido uma vez, não a cada
    // cliente: a rodada inteira sai pelo mesmo caminho.
    const canal = await canalAtivo(getSecret);

    if (canal === "bubblewhats" && !(Deno.env.get("BUBBLEWHATS_DEVICE_ID") && Deno.env.get("BUBBLEWHATS_TOKEN"))) {
      await fecharRun({ status: "falha", erro: "BubbleWhats não configurado" });
      return json({ skipped: "BubbleWhats não configurado" });
    }
    if (canal === "telnyx" && !(Deno.env.get("TELNYX_API_KEY") && Deno.env.get("TELNYX_WHATSAPP_FROM"))) {
      await fecharRun({ status: "falha", erro: "Telnyx não configurado" });
      return json({ skipped: "Telnyx não configurado" });
    }

    const today = new Date(new Date().toLocaleString("en-US", {timeZone: "America/Sao_Paulo"})).toISOString().slice(0, 10);
    await supabase
      .from("accounts_receivable")
      .update({ status: "vencido" })
      .lt("due_date", today)
      .eq("status", "pendente");

    // Lembretes: títulos que vencem HOJE (ainda pendentes) recebem um aviso amigável
    // antes de virarem cobrança de atraso.
    const { data: dueToday, error: erroHoje } = await supabase
      .rpc("get_due_today_receivables_to_dunning", { p_today: today, p_limit: 50 });

    if (erroHoje) {
      console.error("Falha ao buscar vencimentos de hoje:", erroHoje.message);
    }

    // 3. Busca débitos vencidos (status 'vencido') que possuem cliente com telefone
    // Filtramos para ignorar os que já foram cobrados hoje via dunning_logs
    const { data: overdue, error: erroBusca } = await supabase
      .rpc('get_overdue_receivables_to_dunning', {
        p_today: today,
        p_limit: 60,
        // Sem corte por idade da divida: a loja cobra todos os vencidos.
        p_max_dias_vencido: 36500
      });

    // O erro desta chamada era descartado. Se a RPC não existir no banco, overdue
    // vem nulo, o laço não roda e a rodada termina "com sucesso" tendo enviado
    // zero — nenhuma cobrança sai e nada denuncia o motivo.
    if (erroBusca) {
      const detalhe = `Falha ao buscar vencidos (RPC get_overdue_receivables_to_dunning): ${erroBusca.message}`;
      console.error(detalhe);
      await fecharRun({ status: "falha", erro: detalhe });
      return json({ error: detalhe }, 500);
    }

    const total = (overdue?.length ?? 0) + (dueToday?.length ?? 0);
    let sent = 0;
    let reminders = 0;
    let failed = 0;
    let skippedAlreadySent = 0;
    let skippedBlocked = 0;
    let skippedOld = 0;
    const erros: string[] = [];

    const dataBR = (d: unknown) => {
      const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
      return m ? `${m[3]}/${m[2]}/${m[1]}` : String(d);
    };

    /**
     * As quatro lacunas do modelo da Meta, na ordem: {{1}} nome, {{2}} valor,
     * {{3}} do que se trata, {{4}} data. São os mesmos quatro pedaços que os
     * textos abaixo encaixam — e precisam continuar na mesma ordem dos modelos
     * cadastrados, senão a cliente recebe o valor no lugar do nome.
     */
    const variaveisDaMensagem = (nome: string, r: any) => [
      String(nome),
      String(r.amount),
      String(r.description ?? "sua comprinha"),
      dataBR(r.due_date),
    ];

    const mensagemLembrete = (nome: string, r: any) =>
      `Bom dia, ${nome} 💕 Aqui é da JMK! Passando só para lembrar com carinho que sua parcela de R$ ${r.amount} (${r.description ?? "sua comprinha"}) vence hoje (${dataBR(r.due_date)}). Se precisar do Pix ou de qualquer ajuda, é só me chamar. Que Deus te abençoe! 🌸\n\n👉🏻 Se já pagou, desconsidere este lembrete!`;

    const mensagemCobranca = (nome: string, r: any) =>
      `Olá, ${nome} 💕 Aqui é da JMK! Passando com muito carinho para te lembrar do pagamento de R$ ${r.amount} (${r.description ?? "sua comprinha"}) que venceu em ${dataBR(r.due_date)}. Qualquer dúvida estou por aqui, tá? Que Deus te abençoe! 🌸\n\n👉🏻 Caso tenha efetuado o pagamento, desconsidere este lembrete!`;

    const processarItem = async (r: any, tipo: "lembrete" | "cobranca") => {
        const cust: any = (r as any).customers;
        const phone = String(cust?.phone || "").replace(/\D/g, "");
        if (!phone) return;

        // O corte de 180 dias saiu a pedido da loja: dívida antiga continua
        // sendo cobrada. skippedOld fica em zero, mantido no relatório para não
        // mudar o formato da resposta que o painel lê.

        // Não envia se já houve mensagem para ESTE título HOJE
        const { count } = await supabase
          .from("dunning_logs")
          .select("*", { count: "exact", head: true })
          .eq("receivable_id", r.id)
          .gte("sent_at", new Date(today).toISOString());

        if ((count ?? 0) > 0) {
          skippedAlreadySent++;
          return;
        }

        // Verifica se o contato está na White List (Silêncio)
        const { data: isBlocked } = await supabase
          .from("ai_blocked_contacts")
          .select("id")
          .eq("phone", phone)
          .maybeSingle();
        if (isBlocked) {
          skippedBlocked++;
          return;
        }

        const msg = tipo === "lembrete"
          ? mensagemLembrete(cust.name, r)
          : mensagemCobranca(cust.name, r);

        const jid = phone.includes("@") ? phone : `${phone}@s.whatsapp.net`;

        // Pela Meta a cobrança sai como modelo aprovado — é o único jeito de
        // começar conversa fora das 24h. O texto montado acima vai junto porque
        // no BubbleWhats é ele que é enviado, e porque é ele que fica gravado no
        // histórico: a cliente precisa ver na tela o que de fato recebeu.
        const envio = await enviarTemplate(
          canal,
          jid,
          {
            nome: tipo === "lembrete" ? MODELO_LEMBRETE : MODELO_COBRANCA,
            variaveis: variaveisDaMensagem(cust.name, r),
          },
          msg,
          // 8s de propósito: um envio pendurado não pode travar a rodada e
          // deixar o resto da fila sem cobrança.
          8000,
        );

        if (envio.ok) {
          await supabase.from("dunning_logs").insert({
            customer_id: r.customer_id,
            receivable_id: r.id,
            message: msg,
            sent_at: new Date().toISOString()
          });

          // CRITICAL: Salva também em whatsapp_messages para aparecer na aba de conversas
          const { data: conv } = await supabase
            .from("whatsapp_conversations")
            .select("id")
            .eq("customer_phone", phone)
            .maybeSingle();

          if (conv) {
            await supabase.from("whatsapp_messages").insert({
              conversation_id: conv.id,
              direction: "outbound",
              content: msg,
              sent_at: new Date().toISOString()
            });
          }

          if (tipo === "lembrete") reminders++; else sent++;
        } else {
          failed++;
          console.error(`Falha de envio (${canal}) para ${phone}:`, envio.erro);
          if (erros.length < 5) erros.push(`${phone}: ${envio.erro}`);
        }

    };

    // Mantém poucos envios simultâneos para terminar dentro do limite da função,
    // sem disparar toda a fila de uma vez contra o provedor.
    const processar = async (
      lista: any[],
      tipo: "lembrete" | "cobranca",
    ) => {
      const fila = [...lista];
      const workers = Array.from({ length: Math.min(8, fila.length) }, async () => {
        while (fila.length > 0) {
          const item = fila.shift();
          if (item) await processarItem(item, tipo);
        }
      });
      await Promise.all(workers);
    };

    await processar(dueToday ?? [], "lembrete");
    await processar(overdue ?? [], "cobranca");

    // Falha de envio ia para whatsapp_config.last_error_message, campo que descreve
    // o estado da sessão do WhatsApp e das respostas da IA. Misturar cobrança ali
    // fazia o painel acusar problema de conexão quando o que falhou foi um envio.
    // O lugar do resultado da cobrança é dunning_runs, que o painel exibe.
    await fecharRun({
      status: "sucesso",
      total,
      enviadas: sent + reminders,
      falhadas: failed,
      erro: erros.length ? erros.join(" | ") : null,
    });

    console.log(`Resumo: ${reminders} lembretes (vencem hoje), ${sent} cobranças (vencidas), ${failed} falhas, ${total} analisados.`);
    console.log(`Skips: ${skippedAlreadySent} já enviados hoje, ${skippedBlocked} bloqueados, ${skippedOld} dívidas antigas.`);

    return json({ reminders, sent, failed, total_processed: total, skipped: { already_sent: skippedAlreadySent, blocked: skippedBlocked, old: skippedOld } });

  } catch (e) {
    const detalhe = e instanceof Error ? e.message : "Erro";
    console.error(detalhe);
    await fecharRun({ status: "falha", erro: detalhe });
    return json({ error: detalhe }, 500);
  }
});
