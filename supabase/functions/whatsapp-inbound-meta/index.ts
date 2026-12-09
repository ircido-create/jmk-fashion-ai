/**
 * ENTRADA DAS MENSAGENS PELA META (Cloud API via Telnyx).
 *
 * O que chega aqui é traduzido para o formato que o bubblewhats-webhook já
 * entende e repassado para ele. Parece rodeio, mas é de propósito: toda a
 * inteligência da Mônica — ficha da cliente, PIX, comprovante, baixa, voz,
 * bloqueio de contato — está testada naquele caminho. Reescrever aquilo para
 * um segundo formato de entrada seria trocar código que funciona por código
 * novo justamente no dia da virada.
 *
 * Então esta função é fina de propósito. Ela faz quatro coisas:
 *   1. confere se a chamada é de verdade do Telnyx (assinatura Ed25519);
 *   2. descarta o que não é mensagem recebida;
 *   3. traduz o payload;
 *   4. repassa.
 *
 * O QUE SE PERDE em relação ao BubbleWhats, e é bom saber antes:
 *   - Grupo. A Cloud API não entrega mensagem de grupo. O grupo VIP continua
 *     no celular, e simplesmente não chega aqui.
 *   - Reação (emoji numa mensagem) e mensagem citada não vêm no mesmo formato.
 *     O atalho da ficha por reação, que hoje funciona no celular, não vai
 *     funcionar por aqui.
 *   - Mensagem que a equipe digita no celular chega como "message.echo", de
 *     graça, e NÃO abre a janela de 24h. Ela é repassada marcada como fromMe,
 *     que é como o webhook já trata esse caso: grava no histórico e não
 *     dispara automação.
 */
import { getSecret } from "../_shared/secrets.ts";
import { traduzirEventoMeta } from "../_shared/meta-inbound.ts";

const webhookSecret = () => getSecret("BUBBLEWHATS_WEBHOOK_SECRET", "bubblewhats_webhook_secret");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Tolerância do carimbo de hora, em segundos. Acima disso é replay. */
const JANELA_ASSINATURA = 300;

function base64ParaBytes(b64: string): Uint8Array {
  const bruto = atob(b64);
  const bytes = new Uint8Array(bruto.length);
  for (let i = 0; i < bruto.length; i++) bytes[i] = bruto.charCodeAt(i);
  return bytes;
}

/**
 * Confere a assinatura Ed25519 do Telnyx.
 *
 * A assinatura cobre "{timestamp}|{corpo}" — e tem que ser o corpo BRUTO, do
 * jeito que chegou. Serializar o JSON de novo muda espaços e ordem e faz a
 * conferência falhar sempre, mesmo com a chave certa.
 */
async function assinaturaValida(req: Request, corpoBruto: string): Promise<boolean> {
  const chaveB64 = await getSecret("TELNYX_PUBLIC_KEY", "telnyx_public_key");
  if (!chaveB64) {
    console.error("TELNYX_PUBLIC_KEY ausente — recusando tudo");
    return false;
  }

  const assinatura = req.headers.get("telnyx-signature-ed25519");
  const carimbo = req.headers.get("telnyx-timestamp");
  if (!assinatura || !carimbo) return false;

  const idade = Math.abs(Math.floor(Date.now() / 1000) - Number(carimbo));
  if (!Number.isFinite(idade) || idade > JANELA_ASSINATURA) {
    console.error("carimbo de hora fora da janela:", carimbo);
    return false;
  }

  try {
    const chave = await crypto.subtle.importKey(
      "raw",
      base64ParaBytes(chaveB64),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      chave,
      base64ParaBytes(assinatura),
      new TextEncoder().encode(`${carimbo}|${corpoBruto}`),
    );
  } catch (e) {
    console.error("falha ao conferir assinatura:", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Já vimos este evento? O Telnyx avisa que pode repetir e pedir desordenado. */
const vistos = new Map<string, number>();
function repetido(id: string): boolean {
  const agora = Date.now();
  // Limpa o que passou de dez minutos, para o mapa não crescer sem fim.
  for (const [chave, quando] of vistos) {
    if (agora - quando > 600_000) vistos.delete(chave);
  }
  if (vistos.has(id)) return true;
  vistos.set(id, agora);
  return false;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok");
  if (req.method !== "POST") return json({ error: "método não suportado" }, 405);

  // Corpo bruto primeiro: a assinatura é calculada sobre ele.
  const corpoBruto = await req.text();

  if (!(await assinaturaValida(req, corpoBruto))) {
    return json({ error: "assinatura inválida" }, 401);
  }

  let evento: any;
  try {
    evento = JSON.parse(corpoBruto);
  } catch {
    return json({ error: "corpo não é JSON" }, 400);
  }

  const idEvento = String(evento?.data?.id ?? "");
  if (idEvento && repetido(idEvento)) {
    return json({ ok: true, ignorado: "repetido" });
  }

  const traduzido = traduzirEventoMeta(evento);
  if (!traduzido) {
    // 200 de propósito: o Telnyx reenvia o que não recebe 2xx, e não queremos
    // retentativa de um evento que simplesmente não nos interessa.
    return json({ ok: true, ignorado: evento?.data?.event_type ?? "desconhecido" });
  }

  const segredo = await webhookSecret();
  if (!segredo) {
    console.error("segredo do webhook ausente — não é possível repassar");
    return json({ error: "não configurado" }, 500);
  }

  const destino =
    `${Deno.env.get("SUPABASE_URL")}/functions/v1/bubblewhats-webhook` +
    `?k=${encodeURIComponent(segredo)}`;

  try {
    const res = await fetch(destino, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(traduzido),
      // O Telnyx desiste em 10s. Melhor responder antes disso do que levar
      // uma retentativa e processar a mesma mensagem duas vezes.
      signal: AbortSignal.timeout(8000),
    });
    const resposta = await res.text();
    if (!res.ok) {
      console.error("repasse recusado:", res.status, resposta.slice(0, 300));
      // 200 mesmo assim: a retentativa do Telnyx não vai consertar um erro
      // nosso, e o log já guarda o que falhou.
      return json({ ok: false, repasse: res.status });
    }
    return json({ ok: true });
  } catch (e) {
    console.error("falha no repasse:", e instanceof Error ? e.message : e);
    return json({ ok: false, erro: "repasse falhou" });
  }
});
