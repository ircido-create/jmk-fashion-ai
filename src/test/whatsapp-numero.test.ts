/**
 * Conversão do telefone para o formato que a Meta exige (E.164 com "+").
 *
 * Isto parece detalhe e não é: um número convertido errado não dá erro — ele
 * manda a mensagem para outro número, possivelmente em outro país. E o cadastro
 * da loja tem telefone dos dois jeitos, com e sem o 55.
 */
import { describe, it, expect } from "vitest";
import { paraE164, paraBubble, ehGrupo } from "../../supabase/functions/_shared/whatsapp-channel";

describe("paraE164", () => {
  it("celular com DDD e sem o 55 ganha o 55", () => {
    expect(paraE164("11988887777")).toBe("+5511988887777");
  });

  it("fixo com DDD e sem o 55 ganha o 55", () => {
    expect(paraE164("1133334444")).toBe("+551133334444");
  });

  it("número que já tem o 55 não ganha outro", () => {
    expect(paraE164("5511988887777")).toBe("+5511988887777");
    expect(paraE164("551133334444")).toBe("+551133334444");
  });

  it("DDD 55 (Santa Maria, RS) não é confundido com código do Brasil", () => {
    // 55 99988-7766 tem onze dígitos e é um celular comum do RS. Se o código
    // olhasse só os dois primeiros dígitos, acharia que já tem DDI e recusaria.
    expect(paraE164("55999887766")).toBe("+5555999887766");
    // E o fixo do mesmo DDD, com dez dígitos.
    expect(paraE164("5533334444")).toBe("+555533334444");
  });

  it("limpa o que não é dígito antes de decidir", () => {
    expect(paraE164("(11) 98888-7777")).toBe("+5511988887777");
    expect(paraE164("+55 11 98888-7777")).toBe("+5511988887777");
    expect(paraE164("5511988887777@s.whatsapp.net")).toBe("+5511988887777");
  });

  it("número de fora com o código do país passa como veio", () => {
    expect(paraE164("351912345678")).toBe("+351912345678"); // Portugal, 12 dígitos
    expect(paraE164("13125551234567")).toBe("+13125551234567"); // 14 dígitos
  });

  it("onze dígitos são resolvidos como Brasil, de propósito", () => {
    // Um celular brasileiro sem o 55 e um número dos EUA (1 + dez) têm o mesmo
    // tamanho — não há como distinguir. A escolha é o Brasil, porque é o caso
    // que acontece na loja: cadastro com o telefone sem o 55. Cliente de fora
    // precisa estar cadastrada com o código do país.
    expect(paraE164("13125551234")).toBe("+5513125551234");
  });

  it("o que não é telefone vira null em vez de virar envio errado", () => {
    expect(paraE164("")).toBeNull();
    expect(paraE164("abc")).toBeNull();
    expect(paraE164("123")).toBeNull();
    expect(paraE164("988887777")).toBeNull(); // nove dígitos: falta o DDD
  });
});

describe("paraBubble", () => {
  it("deixa só os dígitos de um número pessoal", () => {
    expect(paraBubble("+55 (11) 98888-7777")).toBe("5511988887777");
  });

  it("preserva o endereço do grupo inteiro", () => {
    // O JID de grupo não é número: limpar os dígitos dele destruiria o endereço.
    expect(paraBubble("123456789-987654321@g.us")).toBe("123456789-987654321@g.us");
  });
});

describe("ehGrupo", () => {
  it("reconhece grupo pelo sufixo", () => {
    expect(ehGrupo("123456789-987654321@g.us")).toBe(true);
    expect(ehGrupo("5511988887777")).toBe(false);
    expect(ehGrupo("5511988887777@s.whatsapp.net")).toBe(false);
  });
});
