/**
 * POR ONDE A MENSAGEM SAI.
 *
 * Até aqui, cada função montava seu próprio fetch para o BubbleWhats — nove
 * lugares diferentes com a mesma URL escrita à mão. Trocar de canal significava
 * mexer nos nove e torcer para não esquecer nenhum.
 *
 * Agora todos chamam daqui, e o canal é escolhido em um lugar só.
 *
 * CANAIS
 *   'bubblewhats' (padrão) — o aparelho ligado na loja, do jeito que sempre foi.
 *   'telnyx'                — WhatsApp Cloud API oficial, via Telnyx.
 *
 * COMO TROCAR. Variável WHATSAPP_CHANNEL da função; na falta dela, o segredo
 * 'whatsapp_canal' do cofre; na falta dos dois, BubbleWhats. Enquanto ninguém
 * definir nada, NADA MUDA — este arquivo entra em produção inerte, e é de
 * propósito: o código novo chega antes da decisão de usá-lo.
 *
 * O QUE MUDA ENTRE OS DOIS
 *   - Número: o BubbleWhats quer só dígitos ('5511999999999'); a Meta quer
 *     E.164 com mais ('+5511999999999').
 *   - Grupo: só existe no BubbleWhats. Pela Cloud API não há envio para grupo —
 *     o grupo VIP continua no celular da Mônica, fora deste caminho.
 *   - Texto livre: na Meta só vale dentro das 24h desde a última mensagem da
 *     cliente. Fora dessa janela é preciso modelo aprovado (enviarTemplate).
 *     Quem chama não precisa saber disso: o erro volta descrito.
 */

export type CanalWhats = "bubblewhats" | "telnyx";

export interface ResultadoEnvio {
  ok: boolean;
  canal: CanalWhats;
  /** Id da mensagem no provedor, quando ele devolve um. */
  id?: string;
  /** Mensagem de erro pronta para mostrar a gente, não para a cliente. */
  erro?: string;
  /** true quando a falha é do provedor e tentar de novo faz sentido. */
  temporario?: boolean;
  /** Resposta crua, para o log. */
  bruto?: unknown;
}

const TELNYX_API = "https://api.telnyx.com/v2/messages/whatsapp";

/** Dígitos puros, como o BubbleWhats espera. Preserva o JID de grupo. */
export function paraBubble(destino: string): string {
  const cru = String(destino).trim();
  return cru.includes("@g.us") ? cru : cru.replace(/\D/g, "");
}

/**
 * E.164 com '+', como a Meta exige.
 *
 * Número brasileiro guardado sem o 55 é o caso comum no cadastro ('11988887777'),
 * e mandar isso para a Meta vira um número de outro país em silêncio. Por isso o
 * 55 é acrescentado quando falta, em vez de confiar no que veio.
 */
export function paraE164(destino: string): string | null {
  const d = String(destino).replace(/\D/g, "");
  if (!d) return null;

  // A conta é pelo COMPRIMENTO, não pelo prefixo — e isso importa: o DDD 55
  // existe (região de Santa Maria, RS). Olhar só os dois primeiros dígitos
  // faria o sistema achar que 55 99988-7766 já tem código de país e recusar o
  // número de uma cliente de verdade.
  //
  //   10 dígitos = DDD + fixo de 8      → falta o 55
  //   11 dígitos = DDD + celular de 9   → falta o 55
  //   12 dígitos = 55 + DDD + fixo      → completo
  //   13 dígitos = 55 + DDD + celular   → completo
  if (d.length === 10 || d.length === 11) return `+55${d}`;
  if ((d.length === 12 || d.length === 13) && d.startsWith("55")) return `+${d}`;

  // Doze dígitos ou mais sem o 55: número de fora, passa como veio.
  //
  // Onze dígitos são ambíguos — um celular brasileiro sem o 55 e um número dos
  // Estados Unidos (1 + dez dígitos) têm o mesmo tamanho, e não há como
  // distinguir. A regra acima resolve a favor do Brasil, de propósito: as
  // clientes da loja são brasileiras e o cadastro guarda telefone sem o 55 com
  // frequência. Cliente de fora precisa estar cadastrada com o código do país,
  // o que dá doze dígitos ou mais e cai aqui.
  return d.length >= 12 ? `+${d}` : null;
}

export function ehGrupo(destino: string): boolean {
  return String(destino).includes("@g.us");
}

/** Lê o canal escolhido. Sem configuração, BubbleWhats. */
export async function canalAtivo(
  getSecret: (envName: string, vaultName: string) => Promise<string | null>,
): Promise<CanalWhats> {
  try {
    const bruto = (await getSecret("WHATSAPP_CHANNEL", "whatsapp_canal"))?.trim().toLowerCase();
    return bruto === "telnyx" ? "telnyx" : "bubblewhats";
  } catch {
    return "bubblewhats";
  }
}

function faltaConfig(canal: CanalWhats, oque: string): ResultadoEnvio {
  return { ok: false, canal, erro: `${oque} não configurado`, temporario: false };
}

/** 5xx e falha de rede valem retentativa; 4xx é erro nosso e não adianta repetir. */
function ehTemporario(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

// ---------------------------------------------------------------------------
// BubbleWhats

async function bubbleFetch(caminho: string, corpo: unknown, timeoutMs = 20000): Promise<ResultadoEnvio> {
  const deviceId = Deno.env.get("BUBBLEWHATS_DEVICE_ID");
  const token = Deno.env.get("BUBBLEWHATS_TOKEN");
  if (!deviceId || !token) return faltaConfig("bubblewhats", "BubbleWhats");

  try {
    const res = await fetch(`https://${deviceId}.bubblewhats.com${caminho}`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const texto = await res.text();
    let dados: unknown;
    try { dados = JSON.parse(texto); } catch { dados = { raw: texto }; }

    if (!res.ok) {
      return {
        ok: false,
        canal: "bubblewhats",
        erro: `BubbleWhats HTTP ${res.status}`,
        temporario: ehTemporario(res.status),
        bruto: dados,
      };
    }
    return { ok: true, canal: "bubblewhats", bruto: dados };
  } catch (e) {
    return {
      ok: false,
      canal: "bubblewhats",
      erro: e instanceof Error ? e.message : "erro de rede",
      temporario: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Telnyx (WhatsApp Cloud API)

async function telnyxFetch(whatsappMessage: unknown, destino: string, timeoutMs = 20000): Promise<ResultadoEnvio> {
  const apiKey = Deno.env.get("TELNYX_API_KEY");
  const de = Deno.env.get("TELNYX_WHATSAPP_FROM");
  if (!apiKey || !de) return faltaConfig("telnyx", "Telnyx");

  if (ehGrupo(destino)) {
    return {
      ok: false,
      canal: "telnyx",
      erro: "Grupo não passa pela Cloud API — essa mensagem é do celular",
      temporario: false,
    };
  }
  const para = paraE164(destino);
  if (!para) {
    return { ok: false, canal: "telnyx", erro: `Número inválido: ${destino}`, temporario: false };
  }

  const corpo: Record<string, unknown> = { from: de, to: para, whatsapp_message: whatsappMessage };
  // Número que não é da Telnyx precisa dizer por qual perfil sai, senão vem
  // erro 10004 "Invalid source number".
  const perfil = Deno.env.get("TELNYX_MESSAGING_PROFILE_ID");
  if (perfil) corpo.messaging_profile_id = perfil;

  try {
    const res = await fetch(TELNYX_API, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const texto = await res.text();
    let dados: any;
    try { dados = JSON.parse(texto); } catch { dados = { raw: texto }; }

    if (!res.ok) {
      const erros = Array.isArray(dados?.errors) ? dados.errors : [];
      const primeiro = erros[0] ?? {};
      const codigo = String(primeiro.code ?? res.status);
      // 40008 = modelo pendente, recusado ou desligado. Erro de cadastro, não de rede.
      const detalhe = primeiro.detail ?? primeiro.title ?? `HTTP ${res.status}`;
      return {
        ok: false,
        canal: "telnyx",
        erro: `Telnyx ${codigo}: ${detalhe}`,
        temporario: ehTemporario(res.status),
        bruto: dados,
      };
    }
    return { ok: true, canal: "telnyx", id: dados?.data?.id, bruto: dados };
  } catch (e) {
    return {
      ok: false,
      canal: "telnyx",
      erro: e instanceof Error ? e.message : "erro de rede",
      temporario: true,
    };
  }
}

// ---------------------------------------------------------------------------
// O que as funções chamam

/** Texto simples. Na Meta, só vale dentro da janela de 24h. */
export async function enviarTexto(
  canal: CanalWhats,
  destino: string,
  texto: string,
  timeoutMs?: number,
): Promise<ResultadoEnvio> {
  if (canal === "telnyx") {
    return telnyxFetch({ type: "text", text: { body: texto, preview_url: false } }, destino, timeoutMs);
  }
  return bubbleFetch("/send-message", { jid: paraBubble(destino), message: texto }, timeoutMs);
}

/**
 * Modelo aprovado pela Meta. É o único jeito de começar conversa fora das 24h —
 * a cobrança das 10h cai aqui.
 *
 * As variáveis são posicionais: a primeira da lista vira {{1}} no modelo.
 * No BubbleWhats não existe modelo: o texto já montado é enviado como está, que
 * é exatamente o que a cobrança sempre fez.
 */
export async function enviarTemplate(
  canal: CanalWhats,
  destino: string,
  modelo: { nome: string; idioma?: string; variaveis?: string[] },
  textoEquivalente: string,
  timeoutMs?: number,
): Promise<ResultadoEnvio> {
  if (canal !== "telnyx") return enviarTexto(canal, destino, textoEquivalente, timeoutMs);

  const parametros = (modelo.variaveis ?? []).map((v) => ({ type: "text", text: v }));
  return telnyxFetch({
    type: "template",
    template: {
      name: modelo.nome,
      language: { policy: "deterministic", code: modelo.idioma ?? "pt_BR" },
      components: parametros.length ? [{ type: "body", parameters: parametros }] : [],
    },
  }, destino, timeoutMs);
}

export type TipoMidia = "image" | "audio" | "video" | "document";

export interface OpcoesMidia {
  legenda?: string;
  nomeArquivo?: string;
  mimeType?: string;
  /**
   * Os bytes do arquivo. Só o BubbleWhats precisa deles, e só para imagem:
   * o /send-image dele recusa URL em JSON (dá ENOENT 'https:undefined') e
   * exige o arquivo em multipart. Áudio e documento vão por URL nos dois
   * canais, e a Meta sempre vai por URL.
   */
  bytes?: Uint8Array;
  timeoutMs?: number;
}

/** Monta o multipart na mão: o /send-image do BubbleWhats não aceita outra coisa. */
function montarMultipart(
  campos: Record<string, string>,
  arquivo: { campo: string; nome: string; mimeType: string; bytes: Uint8Array },
): { corpo: Uint8Array; boundary: string } {
  const boundary = "----BWBoundary" + Math.random().toString(16).slice(2);
  const enc = new TextEncoder();
  const partes: Uint8Array[] = [];
  const texto = (t: string) => partes.push(enc.encode(t));

  for (const [nome, valor] of Object.entries(campos)) {
    texto(`--${boundary}
Content-Disposition: form-data; name="${nome}"

${valor}
`);
  }
  texto(
    `--${boundary}
Content-Disposition: form-data; name="${arquivo.campo}"; ` +
    `filename="${arquivo.nome}"
Content-Type: ${arquivo.mimeType}

`,
  );
  partes.push(arquivo.bytes);
  texto(`
--${boundary}--
`);

  const total = partes.reduce((n, parte) => n + parte.byteLength, 0);
  const corpo = new Uint8Array(total);
  let pos = 0;
  for (const parte of partes) { corpo.set(parte, pos); pos += parte.byteLength; }
  return { corpo, boundary };
}

async function bubbleImagem(
  destino: string,
  opcoes: OpcoesMidia,
): Promise<ResultadoEnvio> {
  const deviceId = Deno.env.get("BUBBLEWHATS_DEVICE_ID");
  const token = Deno.env.get("BUBBLEWHATS_TOKEN");
  if (!deviceId || !token) return faltaConfig("bubblewhats", "BubbleWhats");
  if (!opcoes.bytes) {
    return { ok: false, canal: "bubblewhats", erro: "Imagem sem os bytes do arquivo", temporario: false };
  }

  const campos: Record<string, string> = { jid: paraBubble(destino) };
  if (opcoes.legenda) campos.caption = opcoes.legenda.slice(0, 1024);
  const { corpo, boundary } = montarMultipart(campos, {
    campo: "image",
    nome: opcoes.nomeArquivo ?? "foto.jpg",
    mimeType: opcoes.mimeType ?? "image/jpeg",
    bytes: opcoes.bytes,
  });

  try {
    const res = await fetch(`https://${deviceId}.bubblewhats.com/send-image`, {
      method: "POST",
      headers: {
        Authorization: token,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": String(corpo.byteLength),
      },
      body: corpo,
      signal: AbortSignal.timeout(opcoes.timeoutMs ?? 30000),
    });
    const texto = await res.text();
    let dados: any;
    try { dados = JSON.parse(texto); } catch { dados = { raw: texto }; }

    // O BubbleWhats devolve 200 com status:false quando recusa. Tratar só o
    // código HTTP daria sucesso em envio que não aconteceu.
    if (!res.ok || dados?.status === false) {
      return {
        ok: false,
        canal: "bubblewhats",
        erro: typeof dados?.response === "string" ? dados.response : `BubbleWhats HTTP ${res.status}`,
        temporario: ehTemporario(res.status),
        bruto: dados,
      };
    }
    return { ok: true, canal: "bubblewhats", bruto: dados };
  } catch (e) {
    return {
      ok: false,
      canal: "bubblewhats",
      erro: e instanceof Error ? e.message : "erro de rede",
      temporario: true,
    };
  }
}

/**
 * Mídia. Na Meta tudo vai por URL pública — o provedor é quem baixa o arquivo,
 * então um link assinado do Storage serve.
 *
 * No BubbleWhats cada tipo tem seu endpoint e seu jeito, e imagem precisa dos
 * bytes (veja OpcoesMidia.bytes).
 *
 * Áudio não aceita legenda — regra da Meta — e por isso ela é ignorada ali.
 */
export async function enviarMidia(
  canal: CanalWhats,
  destino: string,
  tipo: TipoMidia,
  url: string,
  opcoes: OpcoesMidia = {},
): Promise<ResultadoEnvio> {
  if (canal === "telnyx") {
    const midia: Record<string, unknown> = { link: url };
    if (opcoes.legenda && tipo !== "audio") midia.caption = opcoes.legenda;
    if (opcoes.nomeArquivo && tipo === "document") midia.filename = opcoes.nomeArquivo;
    return telnyxFetch({ type: tipo, [tipo]: midia }, destino, opcoes.timeoutMs);
  }

  if (tipo === "image" || tipo === "video") return bubbleImagem(destino, opcoes);

  const jid = paraBubble(destino);
  if (tipo === "audio") {
    // Os dois nomes de campo vão juntos: versões do BubbleWhats leem um ou outro.
    return bubbleFetch("/send-audio", { jid, audiourl: url, audio: url }, opcoes.timeoutMs);
  }
  return bubbleFetch("/send-doc", {
    jid,
    docurl: url,
    document: url,
    filename: opcoes.nomeArquivo,
  }, opcoes.timeoutMs);
}
