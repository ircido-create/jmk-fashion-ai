/**
 * Tradução do evento da Meta (via Telnyx) para o formato que o webhook já lê.
 *
 * Os payloads abaixo são os exemplos literais da documentação do Telnyx. Vale
 * testar justamente isso: quem manda e quem recebe trocam de lugar entre a
 * mensagem recebida e o echo, e um campo no lugar errado faria a Mônica
 * responder para o número errado — ou gravar a conversa da cliente na ficha da
 * própria loja.
 */
import { describe, it, expect } from "vitest";
import { traduzirEventoMeta } from "../../supabase/functions/_shared/meta-inbound";

const LOJA = "+13125551234";
const CLIENTE = "+18655550001";

describe("traduzirEventoMeta", () => {
  it("mensagem de texto da cliente vira o formato do webhook", () => {
    const r = traduzirEventoMeta({
      data: {
        event_type: "message.received",
        payload: {
          direction: "inbound",
          type: "WHATSAPP",
          to: LOJA,
          from: { phone_number: CLIENTE },
          body: {
            from: CLIENTE,
            id: "c7b87bc9-d220-4b2c-916a-83c11ef9821f",
            foreign_id: "wamid.HBgLMTg2NTU1NTAwMDE=",
            timestamp: "1788344130",
            type: "text",
            text: { body: "Oi, chegou meu Pix?" },
          },
        },
      },
    });

    expect(r).not.toBeNull();
    expect(r!.fromNumber).toBe("18655550001");
    expect(r!.toNumber).toBe("13125551234");
    expect(r!.body).toBe("Oi, chegou meu Pix?");
    expect(r!.fromMe).toBe(false);
    expect(r!.isGroup).toBe(false);
    expect(r!.id).toBe("wamid.HBgLMTg2NTU1NTAwMDE=");
    expect(r!.timestamp).toBe(1788344130);
  });

  it("echo do celular da loja aponta para a CLIENTE, não para a loja", () => {
    // No echo o body.from é o número da LOJA e payload.to é a cliente — o
    // contrário do recebido. Se trocar, a conversa vai para a ficha errada.
    const r = traduzirEventoMeta({
      data: {
        event_type: "message.echo",
        payload: {
          direction: "outbound",
          origin: "whatsapp_business_app",
          from: { phone_number: LOJA },
          to: CLIENTE,
          body: {
            from: LOJA,
            foreign_id: "wamid.HBgLMTg2NTU1NTAwMDEFQIAERgSODQ2",
            timestamp: "1788344130",
            type: "text",
            text: { body: "Chegou sim, obrigada!" },
          },
        },
      },
    });

    expect(r).not.toBeNull();
    expect(r!.fromNumber).toBe("18655550001"); // a cliente
    expect(r!.toNumber).toBe("13125551234"); // a loja
    expect(r!.fromMe).toBe(true);
    expect(r!.messageContext.key.fromMe).toBe(true);
  });

  it("imagem hospedada pelo Telnyx traz url, tipo e legenda", () => {
    const r = traduzirEventoMeta({
      data: {
        event_type: "message.received",
        payload: {
          to: LOJA,
          body: {
            from: CLIENTE,
            type: "image",
            image: {
              url: "https://telnyx.example/midia/abc",
              mime_type: "image/jpeg",
              caption: "comprovante",
              sha256: "x",
            },
          },
        },
      },
    });

    expect(r!.url).toBe("https://telnyx.example/midia/abc");
    expect(r!.mimetype).toBe("image/jpeg");
    expect(r!.caption).toBe("comprovante");
    // Sem texto, a legenda serve de corpo: é o que a cliente escreveu.
    expect(r!.body).toBe("comprovante");
    expect(r!.messageType).toBe("image");
  });

  it("imagem que o Telnyx não hospedou vem sem url, mas não é descartada", () => {
    const r = traduzirEventoMeta({
      data: {
        event_type: "message.received",
        payload: {
          to: LOJA,
          body: {
            from: CLIENTE,
            type: "image",
            image: { id: "1234567890", mime_type: "image/jpeg" },
          },
        },
      },
    });

    expect(r).not.toBeNull();
    expect(r!.url).toBeUndefined();
    expect(r!.messageType).toBe("image");
  });

  it("áudio da cliente é reconhecido", () => {
    const r = traduzirEventoMeta({
      data: {
        event_type: "message.received",
        payload: {
          to: LOJA,
          body: {
            from: CLIENTE,
            type: "audio",
            audio: { url: "https://telnyx.example/midia/voz", mime_type: "audio/ogg" },
          },
        },
      },
    });

    expect(r!.mimetype).toBe("audio/ogg");
    expect(r!.url).toBe("https://telnyx.example/midia/voz");
  });

  it("status de entrega e leitura não são repassados", () => {
    for (const tipo of ["message.sent", "message.finalized", "message.read", "whatsapp.account.update"]) {
      expect(traduzirEventoMeta({ data: { event_type: tipo, payload: {} } })).toBeNull();
    }
  });

  it("mensagem editada ou apagada não vira pergunta nova", () => {
    for (const tipo of ["edit", "revoke"]) {
      const r = traduzirEventoMeta({
        data: {
          event_type: "message.received",
          payload: { to: LOJA, body: { from: CLIENTE, type: tipo } },
        },
      });
      expect(r).toBeNull();
    }
  });

  it("evento sem número identificável é descartado em vez de virar conversa órfã", () => {
    expect(traduzirEventoMeta({
      data: { event_type: "message.received", payload: { to: LOJA, body: { type: "text", text: { body: "oi" } } } },
    })).toBeNull();
  });

  it("lixo não derruba a função", () => {
    expect(traduzirEventoMeta(null)).toBeNull();
    expect(traduzirEventoMeta({})).toBeNull();
    expect(traduzirEventoMeta({ data: {} })).toBeNull();
    expect(traduzirEventoMeta({ data: { event_type: "message.received" } })).toBeNull();
  });
});
