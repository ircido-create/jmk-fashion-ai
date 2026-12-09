/**
 * TRADUÇÃO DO EVENTO DA META (via Telnyx) PARA O FORMATO DO BUBBLEWHATS.
 *
 * Separado da função do webhook de propósito: aqui não há rede, nem segredo,
 * nem Deno — só entra um objeto e sai outro. Assim dá para testar a tradução
 * com os exemplos da documentação do Telnyx, que é a parte onde um campo no
 * lugar errado faz a Mônica responder para o número errado.
 */

/** Campos que o bubblewhats-webhook lê de uma mensagem recebida. */
export interface MensagemTraduzida {
  id?: string;
  fromNumber: string;
  toNumber: string;
  body: string;
  caption: string;
  url?: string;
  mimetype?: string;
  messageType: string;
  timestamp?: number;
  isGroup: false;
  fromMe: boolean;
  messageContext: { key: { fromMe: boolean; id?: string } };
  canalOrigem: "meta";
}

export function somenteDigitos(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "");
}

/**
 * Devolve null quando não há o que repassar: status de entrega, mensagem lida,
 * evento de conta, mensagem apagada ou editada. Esses chegam bastante e não são
 * pergunta nova de cliente — repassar faria a Mônica responder duas vezes.
 */
export function traduzirEventoMeta(evento: any): MensagemTraduzida | null {
  const tipoEvento = evento?.data?.event_type;
  if (tipoEvento !== "message.received" && tipoEvento !== "message.echo") return null;

  const p = evento?.data?.payload ?? {};
  const corpo = p.body ?? {};
  const tipo = String(corpo.type ?? "");

  if (tipo === "edit" || tipo === "revoke") return null;

  // message.echo é o que a equipe digitou no celular da loja. Chega de graça,
  // não abre a janela de 24h, e o webhook já sabe o que fazer com fromMe:
  // grava no histórico e não dispara automação.
  const doAparelho = tipoEvento === "message.echo";

  // Quem é a cliente. No echo o "from" de dentro do body é o número da LOJA e o
  // destinatário real está em payload.to — é o contrário do recebido. Trocar os
  // dois aqui mandaria a conversa da cliente para a ficha da própria loja.
  const numeroCliente = doAparelho
    ? somenteDigitos(p.to)
    : somenteDigitos(corpo.from ?? p.from?.phone_number);

  if (!numeroCliente) return null;

  // Mídia: o Telnyx costuma hospedar e mandar "url". Quando não hospedou vem só
  // o "id" da Meta, sem URL para o webhook baixar — aí a mensagem é repassada
  // sem o arquivo, para ao menos aparecer na conversa em vez de desaparecer.
  const midia = corpo.image ?? corpo.audio ?? corpo.video ?? corpo.document ?? corpo.sticker ?? null;

  return {
    id: corpo.foreign_id ?? corpo.id ?? p.id,
    fromNumber: numeroCliente,
    toNumber: doAparelho ? somenteDigitos(p.from?.phone_number) : somenteDigitos(p.to),
    body: String(corpo.text?.body ?? midia?.caption ?? ""),
    caption: String(midia?.caption ?? ""),
    url: midia?.url ?? undefined,
    mimetype: midia?.mime_type ?? undefined,
    messageType: tipo,
    timestamp: Number(corpo.timestamp ?? 0) || undefined,
    isGroup: false,
    fromMe: doAparelho,
    messageContext: { key: { fromMe: doAparelho, id: corpo.foreign_id ?? corpo.id } },
    canalOrigem: "meta",
  };
}
