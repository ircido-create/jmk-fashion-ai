// Webhook BubbleWhats — recebe mensagens, aciona a IA Mônica e responde
// via BubbleWhats (texto, imagens quando cliente pede foto, áudio quando cabe).
import {
  supabase,
  loadAISettings,
  getOrCreateConversation,
  saveInboundMedia,
  transcribeAudio,
  buildContext,
  callAI,
  asksForPhoto,
  findPhotoMatches,
  synthesizeVoice,
} from "../_shared/monica-core.ts";
import { getSecret } from "../_shared/secrets.ts";
import { canalAtivo, enviarMidia, enviarTexto } from "../_shared/whatsapp-channel.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const DEVICE_ID = Deno.env.get("BUBBLEWHATS_DEVICE_ID")!;
const BW_TOKEN = Deno.env.get("BUBBLEWHATS_TOKEN")!;
const BW_BASE = `https://${DEVICE_ID}.bubblewhats.com`;
let groupWebhookConfigEnsured = false;

// A função roda com verify_jwt = false (o BubbleWhats não manda JWT do Supabase),
// então ela precisa autorizar por conta própria. Sem isso, qualquer um que
// descubra a URL forja uma mensagem e faz a Mônica responder ficha e PIX de
// cliente real para o número que quiser.
// Variável da função ou, na falta dela, o cofre do banco (_shared/secrets.ts).
const webhookSecret = () => getSecret("BUBBLEWHATS_WEBHOOK_SECRET", "bubblewhats_webhook_secret");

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
 * Aceita o segredo no cabeçalho ou na query (?k=): o BubbleWhats nem sempre
 * permite cabeçalho personalizado na URL de webhook. Nega por padrão — se o
 * segredo não estiver configurado, ninguém entra.
 */
async function webhookAutorizado(req: Request): Promise<boolean> {
  const secret = await webhookSecret();
  if (!secret) return false;
  const viaHeader = req.headers.get("x-webhook-secret") ?? "";
  const viaQuery = new URL(req.url).searchParams.get("k") ?? "";
  return secretsMatch(viaHeader, secret) || secretsMatch(viaQuery, secret);
}

// Timeout defensivo — nunca deixa o worker travado esperando uma promise pendurada.
function withTimeout<T>(p: PromiseLike<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout ${label} after ${ms}ms`)), ms),
    ),
  ]);
}

function classifyKind(mime?: string): "image" | "audio" | "video" | "document" | null {
  if (!mime) return null;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "document";
}

function onlyDigits(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

function cleanJid(value: unknown): string {
  return String(value ?? "").trim();
}

/**
 * Grava a falha de envio em whatsapp_send_failures (a tela WhatsApp avisa).
 * Antes ia só para o log da função, que some em poucas horas: em 26–27/09 a
 * Mônica ficou ~24h sem conseguir responder e nada no painel mostrava.
 * Nunca lança — registrar a falha não pode derrubar o atendimento.
 */
async function registrarFalhaEnvio(endpoint: string, destino: unknown, status: number, detalhe: string) {
  try {
    await supabase.from("whatsapp_send_failures").insert({
      origem: "monica",
      endpoint,
      destino: typeof destino === "string" ? destino.slice(0, 120) : null,
      http_status: status,
      detalhe: detalhe.slice(0, 500),
    });
  } catch (e) {
    console.error("falha ao registrar falha de envio:", e);
  }
}

async function bwPost(path: string, body: unknown): Promise<{ ok: boolean; status: number; text: string }> {
  const destino = (body as { jid?: unknown } | null)?.jid;
  try {
    const res = await fetch(`${BW_BASE}${path}`, {
      method: "POST",
      headers: { Authorization: BW_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // Sem limite, um envio pendurado segurava a resposta até o fim da função.
      signal: AbortSignal.timeout(9000),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(`BubbleWhats ${path} ${res.status}: ${text.slice(0, 300)}`);
      if (path !== "/config") await registrarFalhaEnvio(path, destino, res.status, text);
    }
    return { ok: res.ok, status: res.status, text };
  } catch (e) {
    const detalhe = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    console.error(`BubbleWhats ${path} erro:`, detalhe);
    if (path !== "/config") await registrarFalhaEnvio(path, destino, 0, detalhe);
    return { ok: false, status: 0, text: detalhe };
  }
}

async function ensureGroupWebhookConfig() {
  if (groupWebhookConfigEnsured) return;
  // Isto registra a URL de webhook no APARELHO. Pela Meta não existe aparelho
  // para configurar, e insistir só encheria o log de erro a cada mensagem.
  if ((await canalAtivo(getSecret)) === "telnyx") {
    groupWebhookConfigEnsured = true;
    return;
  }
  // A URL registrada precisa carregar o segredo, senão o próprio BubbleWhats
  // passa a bater aqui sem credencial e leva 404.
  const secret = await webhookSecret();
  const webhookUrl =
    `${Deno.env.get("SUPABASE_URL")}/functions/v1/bubblewhats-webhook` +
    (secret ? `?k=${encodeURIComponent(secret)}` : "");
  const res = await bwPost("/config", {
    receiveMessagesWebhook: webhookUrl,
    receiveMessagesFromGroups: true,
  });
  if (res.ok) {
    groupWebhookConfigEnsured = true;
    console.log("BubbleWhats group webhook enabled");
  }
}

/**
 * Resposta em texto, pelo canal ativo.
 *
 * Mantém o retorno { ok, status, text } porque seis pontos deste arquivo leem
 * esse formato — a troca de canal não precisava mexer em nenhum deles.
 */
async function sendText(to: string, message: string) {
  const canal = await canalAtivo(getSecret);
  const envio = await enviarTexto(canal, to, message, 9000);
  if (!envio.ok) {
    const detalhe = String(envio.erro ?? "falha de envio");
    console.error(`envio de texto recusado (${canal}): ${detalhe}`);
    await registrarFalhaEnvio("/send-message", to, envio.temporario ? 0 : 400, detalhe);
    return { ok: false, status: envio.temporario ? 0 : 400, text: detalhe };
  }
  return { ok: true, status: 200, text: JSON.stringify(envio.bruto ?? {}) };
}

async function sendImage(to: string, imageUrl: string, caption: string) {
  if (!imageUrl || !/^https?:\/\//i.test(imageUrl)) {
    console.error("sendImage: URL inválida:", imageUrl);
    return { ok: false, status: 0, text: "invalid url" };
  }
  // Pela Meta basta o link: o provedor é quem baixa o arquivo. Todo o trabalho
  // abaixo (baixar, montar multipart, três tentativas) existe por exigência do
  // BubbleWhats, e não vale repetir onde não é necessário.
  const canal = await canalAtivo(getSecret);
  if (canal === "telnyx") {
    const envio = await enviarMidia(canal, to, "image", imageUrl, { legenda: caption, timeoutMs: 15000 });
    if (!envio.ok) {
      const detalhe = String(envio.erro ?? "falha de envio");
      console.error("envio de imagem recusado (telnyx):", detalhe);
      await registrarFalhaEnvio("/send-image", to, envio.temporario ? 0 : 400, detalhe);
      return { ok: false, status: envio.temporario ? 0 : 400, text: detalhe };
    }
    return { ok: true, status: 200, text: JSON.stringify(envio.bruto ?? {}) };
  }

  // BubbleWhats /send-image aceita multipart com o arquivo em "image".
  // Deno fetch+FormData estava enviando chunked; a nginx do BubbleWhats
  // rejeita (500 ENOENT). Montamos o body multipart manualmente com
  // Content-Length fixo para funcionar igual ao `curl -F`.
  let bytes: Uint8Array;
  let mime = "image/jpeg";
  try {
    const r = await fetch(imageUrl);
    if (!r.ok) {
      console.error("sendImage: falha ao baixar imagem:", r.status);
      return { ok: false, status: r.status, text: "download failed" };
    }
    bytes = new Uint8Array(await r.arrayBuffer());
    mime = (r.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim();
  } catch (e) {
    console.error("sendImage: erro download:", e);
    return { ok: false, status: 0, text: "download error" };
  }

  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  const boundary = "----BWBoundary" + Math.random().toString(16).slice(2);
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const push = (s: string) => parts.push(enc.encode(s));

  push(`--${boundary}\r\nContent-Disposition: form-data; name="jid"\r\n\r\n${to}\r\n`);
  if (caption && caption.trim()) {
    push(`--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption.slice(0, 1024)}\r\n`);
  }
  push(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="photo.${ext}"\r\nContent-Type: ${mime}\r\n\r\n`);
  parts.push(bytes);
  push(`\r\n--${boundary}--\r\n`);

  const totalLen = parts.reduce((n, p) => n + p.byteLength, 0);
  const body = new Uint8Array(totalLen);
  let off = 0;
  for (const p of parts) { body.set(p, off); off += p.byteLength; }

  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${BW_BASE}/send-image`, {
      method: "POST",
      headers: {
        Authorization: BW_TOKEN,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": String(body.byteLength),
      },
      body,
    });
    const text = await res.text();
    if (res.ok) {
      try {
        const j = JSON.parse(text);
        if (j?.status === false) {
          console.error(`BubbleWhats /send-image ok=true but status=false: ${text.slice(0, 300)}`);
          return { ok: false, status: res.status, text };
        }
      } catch { /* not JSON, treat as ok */ }
      return { ok: true, status: res.status, text };
    }
    console.error(`BubbleWhats /send-image ${res.status}: ${text.slice(0, 300)}`);
    if (res.status !== 502 && res.status !== 503 && res.status !== 504) {
      await registrarFalhaEnvio("/send-image", to, res.status, text);
      return { ok: false, status: res.status, text };
    }
    await new Promise((r) => setTimeout(r, 800 * (i + 1)));
  }
  await registrarFalhaEnvio("/send-image", to, 502, "BubbleWhats indisponível após 3 tentativas");
  return { ok: false, status: 502, text: "bubblewhats unavailable" };
}

// Envia áudio (voice note). Faz upload no bucket para gerar URL pública temporária.
async function sendVoiceNote(to: string, bytes: Uint8Array, mime: string): Promise<boolean> {
  try {
    const ext = mime.includes("mpeg") || mime.includes("mp3") ? "mp3" : "ogg";
    const path = `outbound/${to}/${Date.now()}-voice.${ext}`;
    const { error: upErr } = await supabase.storage
      .from("whatsapp-media")
      .upload(path, bytes, { contentType: mime, upsert: false });
    if (upErr) { console.error("voice upload err:", upErr); return false; }
    const { data: signed } = await supabase.storage
      .from("whatsapp-media")
      .createSignedUrl(path, 60 * 60 * 24);
    if (!signed?.signedUrl) return false;
    // A URL assinada serve aos dois canais: o BubbleWhats tem endpoint próprio
    // de nota de voz, a Meta manda como áudio comum.
    const canalVoz = await canalAtivo(getSecret);
    if (canalVoz === "telnyx") {
      const envio = await enviarMidia(canalVoz, to, "audio", signed.signedUrl, { timeoutMs: 15000 });
      if (!envio.ok) console.error("envio de áudio recusado (telnyx):", envio.erro);
      return envio.ok;
    }
    const r = await bwPost("/send-voice-note", { jid: to, audiourl: signed.signedUrl });
    return r.ok;
  } catch (e) {
    console.error("sendVoiceNote error:", e);
    return false;
  }
}

// Registra mensagem outbound de imagem/áudio no painel
async function logOutboundMedia(convId: string, to: string, bytes: Uint8Array, mime: string, kind: "image" | "audio", caption: string) {
  try {
    const ext = mime.split("/")[1]?.replace("jpeg", "jpg") ?? "bin";
    const path = `outbound/${to}/${Date.now()}-log.${ext}`;
    const { error: upErr } = await supabase.storage
      .from("whatsapp-media")
      .upload(path, bytes, { contentType: mime, upsert: false });
    if (upErr) return;
    await supabase.from("whatsapp_messages").insert({
      conversation_id: convId,
      direction: "outbound",
      content: caption || (kind === "image" ? "[📷 Imagem]" : "[🎤 Áudio]"),
      media_path: path,
      media_type: kind,
      media_mime: mime,
    });
  } catch (e) {
    console.error("logOutboundMedia err:", e);
  }
}

// ================= ANÁLISE DE COMPROVANTE =================
const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as any);
  }
  return btoa(bin);
}

/**
 * Grava o resultado de cada leitura de imagem/PDF em whatsapp_media_analysis
 * (caso LETICIA, 05/10/2026: comprovante legível não reconhecido e sem como saber
 * por quê). Nunca lança — o registro não pode atrapalhar o atendimento.
 */
async function registrarLeitura(
  opts: { mediaPath: string; mime: string; conversationId: string; customerId: string | null; whatsappMessageId: string | null },
  resultado: "comprovante" | "nao_comprovante" | "erro",
  extra: { valor?: number | null; resumo?: string | null; detalhe?: string | null; proofId?: string | null } = {},
) {
  try {
    await supabase.from("whatsapp_media_analysis").insert({
      whatsapp_message_id: opts.whatsappMessageId,
      conversation_id: opts.conversationId,
      customer_id: opts.customerId,
      media_path: opts.mediaPath,
      mime_type: opts.mime,
      resultado,
      valor: extra.valor ?? null,
      resumo: extra.resumo ? String(extra.resumo).slice(0, 500) : null,
      detalhe: extra.detalhe ? String(extra.detalhe).slice(0, 500) : null,
      proof_id: extra.proofId ?? null,
    });
  } catch (e) {
    console.error("registrarLeitura err:", e);
  }
}

async function analyzeAndSavePaymentProof(opts: {
  bytes: Uint8Array; mime: string; mediaPath: string;
  conversationId: string; customerId: string | null;
  whatsappMessageId: string | null; fileSize: number;
}): Promise<{ is_payment_proof: boolean; amount: number | null; summary: string | null; proof_id?: string | null } | null> {
  if (!LOVABLE_API_KEY) {
    console.warn("LOVABLE_API_KEY ausente — pulando análise");
    await registrarLeitura(opts, "erro", { detalhe: "LOVABLE_API_KEY ausente" });
    return null;
  }
  const b64 = toBase64(opts.bytes);
  const dataUrl = `data:${opts.mime};base64,${b64}`;
  const isPdf = opts.mime.toLowerCase().includes("pdf");

  const userContent: any[] = [
    {
      type: "text",
      text: `Analise este arquivo enviado por uma cliente no WhatsApp e diga se é um comprovante de pagamento (PIX, transferência, boleto). Responda APENAS com um JSON válido no formato:
{"is_payment_proof": boolean, "amount": number|null, "payer_name": string|null, "bank": string|null, "transaction_id": string|null, "paid_at": string|null, "summary": string}
- amount em reais (número, sem R$).
- paid_at: data e hora do pagamento IMPRESSAS no comprovante, em ISO 8601 com fuso -03:00 (ex.: 2026-11-09T15:43:52-03:00). Se o comprovante não mostrar data (por exemplo telas que só dizem 'Agora'), devolva null. Nunca invente nem use a data de hoje.
- summary curto em português (1 frase).
- Se não for comprovante, is_payment_proof=false e explique brevemente no summary.`
    },
  ];
  if (isPdf) {
    userContent.push({ type: "file", file: { filename: "comprovante.pdf", file_data: dataUrl } });
  } else {
    userContent.push({ type: "image_url", image_url: { url: dataUrl } });
  }

  const res = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${LOVABLE_API_KEY}` },
    body: JSON.stringify({
      model: "google/gemini-3-flash-preview",
      messages: [
        { role: "system", content: "Você é uma assistente que analisa comprovantes de pagamento brasileiros (PIX, TED, boleto). Sempre responda em JSON puro, sem markdown." },
        { role: "user", content: userContent },
      ],
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) {
    const corpo = (await res.text()).slice(0, 300);
    console.error("AI proof analysis error:", res.status, corpo);
    await registrarLeitura(opts, "erro", { detalhe: `IA HTTP ${res.status}: ${corpo}` });
    return null;
  }
  const j = await res.json();
  const raw = j?.choices?.[0]?.message?.content ?? "{}";
  let parsed: any = {};
  try { parsed = JSON.parse(raw); } catch {
    console.warn("AI proof raw not JSON:", raw.slice(0, 200));
    await registrarLeitura(opts, "erro", { detalhe: `resposta da IA não é JSON: ${raw.slice(0, 300)}` });
    return null;
  }

  // Só salvamos na tabela payment_proofs quando a IA identifica como comprovante válido.
  // Fotos aleatórias, memes, prints etc. são ignorados para não poluir a lista.
  let proofId: string | null = null;
  if (!parsed.is_payment_proof) {
    console.log("Ignorado (não é comprovante):", (parsed.summary ?? "").slice(0, 120));
    await registrarLeitura(opts, "nao_comprovante", { valor: parsed.amount ?? null, resumo: parsed.summary ?? null });
  } else {
    // paid_at vem da IA: só é aceito se for data/hora válida e não futura.
    // Data futura ou ilegível é tratada como ausente (o banco mantém o default).
    const paidAtRaw = typeof parsed.paid_at === "string" ? parsed.paid_at.trim() : "";
    let paidAt: string | undefined;
    if (paidAtRaw) {
      const dt = new Date(paidAtRaw);
      if (Number.isNaN(dt.getTime())) {
        console.warn("paid_at ilegível, tratando como ausente:", paidAtRaw.slice(0, 60));
      } else if (dt.getTime() > Date.now() + 5 * 60 * 1000) {
        console.warn("paid_at no futuro, tratando como ausente:", paidAtRaw.slice(0, 60));
      } else {
        paidAt = dt.toISOString();
      }
    }

    const { data: inserted, error } = await supabase.from("payment_proofs").insert({
      storage_path: opts.mediaPath,
      bucket: "whatsapp-media",
      original_filename: opts.mediaPath.split("/").pop() ?? null,
      mime_type: opts.mime,
      file_size: opts.fileSize,
      source: "monica",
      customer_id: opts.customerId,
      whatsapp_message_id: opts.whatsappMessageId,
      ai_is_payment_proof: true,
      ai_amount: parsed.amount ?? null,
      ai_payer_name: parsed.payer_name ?? null,
      ai_bank: parsed.bank ?? null,
      ai_transaction_id: parsed.transaction_id ?? null,
      ai_summary: parsed.summary ?? null,
      description: parsed.summary ?? null,
      payment_date: paidAt,
    }).select("id").single();
    if (error) {
      console.error("payment_proofs insert err:", error);
      await registrarLeitura(opts, "erro", { valor: parsed.amount ?? null, resumo: parsed.summary ?? null, detalhe: `falha ao gravar comprovante: ${error.message}` });
    } else {
      proofId = inserted?.id ?? null;
      console.log("Comprovante salvo:", parsed.amount);
      await registrarLeitura(opts, "comprovante", { valor: parsed.amount ?? null, resumo: parsed.summary ?? null, proofId });
    }
  }

  return {
    is_payment_proof: !!parsed.is_payment_proof,
    amount: parsed.amount ?? null,
    summary: parsed.summary ?? null,
    proof_id: proofId,
  };
}



/**
 * Resposta ao comprovante. A baixa automática (trigger auto_settle_payment_proof)
 * roda dentro do insert; se ela marcou o comprovante como repetido, a cliente
 * precisa saber — antes ouvia "Recebi seu comprovante" e achava que estava pago
 * (caso LUCILA, 05/10/2026: reenviou a imagem do PIX de 04/09 e o de outubro
 * ficou sem baixa).
 */
async function respostaComprovante(proofId: string | null): Promise<string> {
  const padrao = "Recebi seu comprovante, muito obrigada! Deus abençoe 🙏";
  if (!proofId) return padrao;
  try {
    const { data: pr } = await supabase
      .from("payment_proofs")
      .select("settlement_note, ai_transaction_id")
      .eq("id", proofId)
      .maybeSingle();
    const nota = String(pr?.settlement_note ?? "");
    if (!/repetido/i.test(nota)) return padrao;

    let quando = "";
    if (pr?.ai_transaction_id) {
      const { data: original } = await supabase
        .from("payment_proofs")
        .select("payment_date, created_at")
        .neq("id", proofId)
        .ilike("ai_transaction_id", pr.ai_transaction_id.replace(/\s/g, ""))
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      const d = original?.payment_date ?? original?.created_at;
      if (d) {
        const dt = new Date(new Date(d).toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
        quando = ` (${String(dt.getDate()).padStart(2, "0")}/${String(dt.getMonth() + 1).padStart(2, "0")})`;
      }
    }
    return `Recebi! Mas esse comprovante é de um pagamento que já foi lançado antes${quando}. ` +
      "Se você fez um pagamento novo, me manda o comprovante dele, por favor 🙏";
  } catch (e) {
    console.error("respostaComprovante err:", e);
    return padrao;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return new Response("ok", { headers: corsHeaders });

  // 404 em vez de 401: não confirma a existência do endpoint para quem varre.
  if (!(await webhookAutorizado(req))) {
    console.warn("webhook rejeitado: segredo ausente ou inválido");
    return new Response("not found", { status: 404, headers: corsHeaders });
  }

  try {
    const payload = await req.json();
    console.log("bubblewhats-webhook payload:", JSON.stringify(payload).slice(0, 2000));
    await ensureGroupWebhookConfig();

    const messageKey = payload.messageContext?.key ?? {};
    const remoteJid = cleanJid(messageKey.remoteJid);
    const remoteJidAlt = cleanJid(messageKey.remoteJidAlt);
    const participant = cleanJid(messageKey.participant);
    const fromGroup = cleanJid(payload.fromGroup);
    const isGroup = Boolean(payload.isGroup) || fromGroup.includes("@g.us") || remoteJid.includes("@g.us");
    const senderNumber = onlyDigits(payload.fromNumber) || onlyDigits(participant) || onlyDigits(remoteJidAlt);
    const conversationKey = isGroup
      ? ((remoteJid.includes("@g.us") ? remoteJid : "") || fromGroup || `grupo-${senderNumber || payload.id || Date.now()}`)
      : senderNumber;
    if (!conversationKey) return new Response("ok", { headers: corsHeaders });

    // Nome do contato (salvo na agenda do celular conectado) e nome do grupo
    const senderAlias = cleanJid(payload.fromAlias) || cleanJid(payload.pushName) || cleanJid(payload.messageContext?.pushName);
    const groupName =
      cleanJid(payload.groupName) ||
      cleanJid(payload.groupSubject) ||
      cleanJid(payload.chatName) ||
      (fromGroup && !fromGroup.includes("@g.us") ? fromGroup : "");
    const displayName = isGroup
      ? (groupName || `Grupo ${senderAlias || senderNumber || ""}`.trim())
      : (senderAlias || senderNumber);

    let text: string = (payload.body ?? "").toString();
    const caption: string = (payload.caption ?? "").toString();
    if (!text && caption) text = caption;

    // ---- HORA REAL DE ENVIO (para medir atraso do provedor) ----
    const rawSentTs = Number(payload.messageContext?.messageTimestamp ?? payload.timestamp ?? 0);
    const sentAtIso = rawSentTs > 0
      ? new Date(rawSentTs > 1e12 ? rawSentTs : rawSentTs * 1000).toISOString()
      : null;
    const delayMinutes = sentAtIso ? (Date.now() - new Date(sentAtIso).getTime()) / 60000 : 0;
    if (delayMinutes > 15) {
      console.warn(`[atraso] mensagem entregue com ${Math.round(delayMinutes)} min de atraso pelo BubbleWhats`);
    }

    console.log("[chk] parsed", { conversationKey, isGroup, hasText: !!text, senderNumber, delayMinutes: Math.round(delayMinutes) });

    // ---- MENSAGEM DO PRÓPRIO APARELHO ----
    // O BubbleWhats também entrega o que a equipe digita no celular (key.fromMe).
    // Não é cliente falando: sem este filtro a Mônica respondia a si mesma — em
    // 18/09 reenviou a chave PIX que a equipe tinha acabado de mandar pelo celular.
    // Grava do lado certo (enviada), sem contar como não lida e sem acionar nada.
    // As respostas automáticas saem pela API e não voltam como eco (histórico até
    // 21/09: 973 cobranças e 422 confirmações de comprovante, nenhum eco recente).
    // Só conversa individual: em grupo nenhuma automação responde.
    const fromMe = messageKey.fromMe === true || payload.fromMe === true || payload.isFromMe === true;
    if (fromMe && !isGroup) {
      console.log("[fromMe] enviada pelo próprio aparelho — sem automação", { conversationKey });
      try {
        // Sem nome: o pushName do eco é o de quem digitou no celular, e
        // getOrCreateConversation renomearia a conversa da cliente com ele.
        const convOwn = await withTimeout(
          getOrCreateConversation(conversationKey, null),
          5000, "fromMe:getOrCreateConversation",
        );
        if (convOwn) {
          await supabase.from("whatsapp_messages").insert({
            conversation_id: convOwn.id,
            direction: "outbound",
            content: text || "[mídia enviada pelo celular]",
          });
        }
      } catch (e) {
        console.error("[fromMe] log err:", e);
      }
      return new Response(JSON.stringify({ ok: true, fromMe: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }


    // ---- ATENDIMENTO HUMANO (prioridade máxima) ----
    // Se a conversa está marcada como handoff humano, a Mônica fica em silêncio total:
    // NÃO responde ficha, NÃO reage a status, NÃO responde comprovante, NÃO chama IA.
    // A mensagem inbound continua sendo salva normalmente para o atendente ver.
    let humanHandoff = false;
    try {
      const { data: existingConv } = await withTimeout(
        supabase
          .from("whatsapp_conversations")
          .select("ai_handoff")
          .eq("customer_phone", conversationKey)
          .maybeSingle(),
        3000, "handoff:lookup",
      );
      humanHandoff = !!existingConv?.ai_handoff;
    } catch (e) {
      console.error("[handoff] lookup err:", e);
    }
    if (humanHandoff) console.log("[handoff] ATIVO — Mônica em silêncio para", conversationKey);

    // ---- FAST-PATH: cliente pede FICHA/EXTRATO/PARCELAS ----
    // Executa ANTES de qualquer análise pesada (mídia, comprovante, IA) e usa
    // timeouts defensivos para nunca travar o worker.
    const stripAccents = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const fichaText = stripAccents((text ?? "").toLowerCase());
    const fichaRegex = new RegExp(
      [
        "\\b(ficha|fichao|extrato|carne)\\b",
        "\\bminhas?\\s+parcelas?\\b",
        "\\bquais?\\s+(as\\s+)?parcelas?\\b",
        "\\bminhas?\\s+contas?\\b",
        "\\b(manda|mande|envia|envie|passa|passe|manda\\s+a|me\\s+manda)\\b[^.!?]{0,20}\\bcontas?\\b",
        "\\bquanto\\s+(eu\\s+)?(devo|estou\\s+devendo|falta\\s+pagar|ficou|fico|deu)\\b",
        "\\bo\\s+que\\s+eu\\s+devo\\b",
        "\\bmeu\\s+saldo\\b",
        "\\bsaldo\\s+devedor\\b",
        "\\bmeus?\\s+debitos?\\b",
        "\\b(valores?|parcelas?|contas?|titulos?)\\s+em\\s+aberto\\b",
        "\\bpendencias?\\b",
        "\\bem\\s+aberto\\b",
      ].join("|"),
      "i",
    );
    // Caso SHIRLEY (22/09/2026): "3x de 220 todo dia 15… Seria fora das minhas contas"
    // é negociação de compra, não pedido de extrato. Proposta de parcelamento
    // ("3x", "4x de") ou "fora das contas" não dispara a ficha.
    const naoEhPedidoDeFicha = /\b\d+\s*x\b|\bfora\s+d[ao]s?\b/.test(fichaText);
    if (!humanHandoff && text && !isGroup && senderNumber && fichaRegex.test(fichaText) && !naoEhPedidoDeFicha) {

      console.log("[chk] ficha fast-path start");
      try {
        const digits = senderNumber.replace(/\D/g, "");
        const variants = new Set<string>([senderNumber, digits]);
        if (digits.startsWith("55")) variants.add(digits.slice(2));
        else if (digits.length >= 10) variants.add("55" + digits);
        const variantsArr = Array.from(variants).filter(Boolean);
        const orExpr = variantsArr.map((v) => `phone.ilike.%${v}%`).join(",");
        const { data: custsRaw, error: custsErr } = await withTimeout(
          supabase.from("customers").select("id, name, phone").or(orExpr),
          5000, "ficha:customers",
        );
        // Sem ler o banco não dá para afirmar nada sobre a conta: cai no fluxo normal.
        if (custsErr) throw new Error(`ficha:customers ${custsErr.message}`);
        const custs = (custsRaw ?? []).filter((c: any) => {
          const d = (c.phone ?? "").replace(/\D/g, "");
          if (!d) return false;
          return variantsArr.some((v) => d === v || d.endsWith(v) || v.endsWith(d));
        });
        const custIds = custs.map((c: any) => c.id);
        let fichaReply = "";
        if (custIds.length === 0) {
          fichaReply = "Não localizei seu cadastro aqui 💕 Me diga seu nome completo por favor?";
        } else {
          const { data: recs, error: recsErr } = await withTimeout(
            supabase
              .from("accounts_receivable")
              .select("description, amount, due_date, status")
              .in("customer_id", custIds)
              .in("status", ["pendente", "vencido"])
              .order("due_date", { ascending: true }),
            7000, "ficha:receivables",
          );
          // Caso SHIRLEY (22/09/2026): com a leitura falhando, `recs` vinha null e a
          // Mônica disse "nenhuma parcela em aberto" para quem devia. Erro nunca vira "nada a pagar".
          if (recsErr || !recs) throw new Error(`ficha:receivables ${recsErr?.message ?? "sem dados"}`);
          if (recs.length === 0) {
            fichaReply = `Boa notícia, ${custs![0].name.split(" ")[0]}! Você não tem nenhuma parcela em aberto 💕 Deus abençoe 🙏`;
          } else {
            const fmtBRL = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
            const fmtDate = (iso: string) => {
              const [y, m, d] = String(iso).slice(0, 10).split("-");
              return `${d}/${m}/${y}`;
            };
            let total = 0;
            const lines = recs.map((r: any) => {
              const open = Number(r.amount || 0);
              total += open;
              const flag = r.status === "vencido" ? " ⚠️ vencida" : "";
              const desc = r.description ? ` — ${r.description}` : "";
              return `• ${fmtDate(r.due_date)}: ${fmtBRL(open)}${desc}${flag}`;
            }).join("\n");
            fichaReply =
              `Segue sua ficha, ${custs![0].name.split(" ")[0]} 💕\n\n` +
              `${lines}\n\n` +
              `Total em aberto: ${fmtBRL(total)}\n\n` +
              `Qualquer dúvida é só me chamar! 🙏`;
          }
        }
        console.log("[chk] ficha sending reply");
        const envioFast = await withTimeout(sendText(conversationKey, fichaReply), 10000, "ficha:sendText");
        // Log de conversa (best-effort) — nunca bloqueia a resposta
        try {
          const convFast = await withTimeout(
            getOrCreateConversation(conversationKey, displayName || null),
            5000, "ficha:getOrCreateConversation",
          );
          if (convFast) {
            // A resposta só entra na conversa se saiu de fato (falha fica em whatsapp_send_failures).
            await supabase.from("whatsapp_messages").insert([
              { conversation_id: convFast.id, direction: "inbound", content: text },
              ...(envioFast.ok ? [{ conversation_id: convFast.id, direction: "outbound", content: fichaReply }] : []),
            ]);
            await supabase.rpc("bump_conversation_unread", { conv_id: convFast.id });
          }
        } catch (e) { console.error("[ficha] log conv err:", e); }
        console.log("[chk] ficha fast-path done");
        return new Response(JSON.stringify({ ok: true, ficha: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (e) {
        console.error("ficha fast-path err:", e);
        // Cai no fluxo normal se algo falhou
      }
    }

    // ---- FAST-PATH: cliente pede a CHAVE PIX ----
    // Garante resposta mesmo quando o modelo classificaria a conversa como "não-financeira".
    const pixRegex = /\b(pix|qr\s*code|qrcode)\b/i;
    if (!humanHandoff && text && !isGroup && senderNumber && pixRegex.test(text)) {
      console.log("[chk] pix fast-path start");
      try {
        const { data: aiCfg } = await withTimeout(
          supabase.from("ai_settings").select("pix_key, pix_key_type, pix_recipient_name, ai_paused").maybeSingle(),
          4000, "pix:ai_settings",
        );
        const { data: blockedPix } = await withTimeout(
          supabase.from("ai_blocked_contacts").select("id").eq("phone", senderNumber).maybeSingle(),
          4000, "pix:blocked",
        );
        if (aiCfg?.ai_paused || blockedPix) {
          console.log("[pix] pausada ou contato silenciado — sem resposta automática");
        } else {
          const isReligious = /\b(a\s+)?paz\s+d[eo]\s+(deus|senhor)\b|\bpaz\s+deus\b|\bgra[çc]a\s+e\s+paz\b|\bdeus\s+aben[çc]oe\b/i.test(text);
          const prefix = isReligious ? "Amém! " : "";
          const pixReply = aiCfg?.pix_key
            ? `${prefix}Claro! Segue nossa chave PIX:\n\nPIX (${aiCfg.pix_key_type ?? "chave"}): ${aiCfg.pix_key}` +
              (aiCfg.pix_recipient_name ? `\nRecebedor: ${aiCfg.pix_recipient_name}` : "") +
              `\n\nMe manda o comprovante quando pagar 💕`
            : `${prefix}Vou verificar a chave PIX com a equipe e já te retorno, tá? 💕`;

          console.log("[chk] pix sending reply");
          const envioPix = await withTimeout(sendText(conversationKey, pixReply), 10000, "pix:sendText");
          try {
            const convPix = await withTimeout(
              getOrCreateConversation(conversationKey, displayName || null),
              5000, "pix:getOrCreateConversation",
            );
            if (convPix) {
              // A resposta só entra na conversa se saiu de fato (falha fica em whatsapp_send_failures).
              await supabase.from("whatsapp_messages").insert([
                { conversation_id: convPix.id, direction: "inbound", content: text },
                ...(envioPix.ok ? [{ conversation_id: convPix.id, direction: "outbound", content: pixReply }] : []),
              ]);
              await supabase.rpc("bump_conversation_unread", { conv_id: convPix.id });
            }
          } catch (e) { console.error("[pix] log conv err:", e); }
          console.log("[chk] pix fast-path done");
          return new Response(JSON.stringify({ ok: true, pix: true }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      } catch (e) {
        console.error("pix fast-path err:", e);
      }
    }




    // ---- REAÇÃO A STATUS (curtida em foto que postamos) ----
    // Resposta automática DESATIVADA: a Mônica não responde reações a status.
    // A reação continua registrada na aba de Conversas para atendimento manual.
    try {
      const reactionMsg = payload.messageContext?.message?.reactionMessage;
      if (reactionMsg && !isGroup) {
        console.log("[WEBHOOK] status reaction received — no auto reply");
        return new Response(JSON.stringify({ ok: true, statusReaction: true, skippedAI: "reaction-no-reply" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    } catch (e) { console.error("reaction parse err:", e); }




    // ---- CITAÇÃO / RESPOSTA A STATUS ----
    // Detecta se o cliente respondeu a um status do WhatsApp postado por NÓS.
    // Estrutura: messageContext.message.extendedTextMessage.contextInfo.quotedMessage.imageMessage
    // Status = participant do contextInfo aponta para o NOSSO número (toNumber).
    let quotedThumbnailPath: string | null = null;
    let quotedThumbnailBytes: Uint8Array | null = null;
    let quotedIsStatus = false;
    let quotedCaption: string | null = null;
    try {
      const ctxInfo = payload.messageContext?.message?.extendedTextMessage?.contextInfo
        ?? payload.messageContext?.message?.imageMessage?.contextInfo
        ?? payload.messageContext?.message?.conversation?.contextInfo;
      const quoted = ctxInfo?.quotedMessage;
      const quotedImg = quoted?.imageMessage;
      const quotedParticipant = onlyDigits(ctxInfo?.participant);
      const ownNumber = onlyDigits(payload.toNumber);
      if (quotedImg) {
        quotedIsStatus =
          (ctxInfo?.remoteJid?.toString().includes("status@broadcast") ?? false) ||
          (!!quotedParticipant && !!ownNumber && quotedParticipant === ownNumber);
        quotedCaption = (quotedImg.caption ?? "").toString() || null;
        // jpegThumbnail é base64 (sem prefixo data:)
        const thumbB64: string | undefined = quotedImg.jpegThumbnail;
        if (thumbB64 && !isGroup) {
          try {
            const bin = atob(thumbB64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            quotedThumbnailBytes = bytes;
            quotedThumbnailPath = await saveInboundMedia(
              bytes,
              "image/jpeg",
              `quoted/${conversationKey.replace(/[^\w.-]/g, "_")}`,
            );
          } catch (e) { console.error("quoted thumb save err:", e); }
        }
      }
    } catch (e) { console.error("quoted parse err:", e); }

    // ---- MÍDIA RECEBIDA ----
    const mediaUrl: string | undefined = payload.url || undefined;
    const mimetype: string | undefined = payload.mimetype || undefined;
    // Entrada em áudio detectada pelo próprio payload (ptt/voice), mesmo que o download falhe.
    const audioInbound =
      (mimetype ?? "").toLowerCase().startsWith("audio/") ||
      /ptt|voice|audio/i.test(String(payload.messageType ?? payload.type ?? ""));
    let mediaPath: string | null = null;
    let mediaKind: string | null = null;
    let mediaBytes: Uint8Array | null = null;

    if (mediaUrl && mimetype) {
      try {
        // Três tentativas: o arquivo às vezes ainda não está no servidor do
        // aparelho quando o webhook chega. Antes era uma tentativa só e, pior,
        // uma resposta de erro não gerava log nenhum — em 19/10/2026 dois áudios
        // ficaram sem resposta e só deu para descobrir baixando a URL na mão.
        let res: Response | null = null;
        for (let tentativa = 1; tentativa <= 3; tentativa++) {
          if (tentativa > 1) await new Promise((r) => setTimeout(r, tentativa === 2 ? 800 : 2000));
          res = await fetch(mediaUrl, { signal: AbortSignal.timeout(10_000) });
          if (res.ok) break;
          console.error(
            `[media] tentativa ${tentativa} falhou: HTTP ${res.status} em ${mediaUrl} — ${(await res.text().catch(() => "")).slice(0, 200)}`,
          );
        }
        if (res && res.ok) {
          mediaBytes = new Uint8Array(await res.arrayBuffer());
          mediaKind = classifyKind(mimetype);
          mediaPath = await saveInboundMedia(mediaBytes, mimetype, conversationKey.replace(/[^\w.-]/g, "_"));

          // Áudio: transcreve para alimentar a IA
          if (mediaKind === "audio" && !text) {
            // base64 chunked
            let bin = "";
            const CHUNK = 0x8000;
            for (let i = 0; i < mediaBytes.length; i += CHUNK) {
              bin += String.fromCharCode.apply(null, mediaBytes.subarray(i, i + CHUNK) as any);
            }
            const b64 = btoa(bin);
            const t = await transcribeAudio(b64, mimetype);
            if (t) { text = t; console.log("áudio transcrito:", t.slice(0, 120)); }
            else console.error("[media] áudio baixado mas não transcrito — a cliente não vai receber resposta");
          }
        }
      } catch (e) {
        console.error("media download err:", e);
      }
      // Sem o arquivo, a mensagem ficava gravada como texto vazio e sumia da
      // tela de conversas. Pelo menos registra que veio uma mídia.
      if (!mediaKind) {
        mediaKind = classifyKind(mimetype);
        console.error(`[media] mídia (${mimetype}) não pôde ser baixada de ${mediaUrl}`);
      }
    }

    // Cria/pega conversa (armazena/atualiza nome do grupo ou do contato)
    console.log("[chk] before getOrCreateConversation");
    let conv: Awaited<ReturnType<typeof getOrCreateConversation>> | null = null;
    try {
      conv = await withTimeout(
        getOrCreateConversation(conversationKey, displayName || null),
        8000, "getOrCreateConversation",
      );
    } catch (e) {
      console.error("[chk] getOrCreateConversation timeout/err:", e);
      return new Response(JSON.stringify({ ok: false, error: "conv timeout" }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    console.log("[chk] conv", conv?.id);
    if (!conv) return new Response("ok", { headers: corsHeaders });

    // Grava inbound
    const isPdf = (mimetype ?? "").toLowerCase().includes("pdf");
    const labelByKind: Record<string, string> = {
      image: "[📷 Imagem]", audio: "[🎤 Áudio]",
      document: isPdf ? "[📄 PDF]" : "[📎 Documento]", video: "[🎥 Vídeo]",
    };
    const senderLabel = senderAlias || senderNumber || "Participante";
    const inboundContentBase = text?.trim() || (mediaKind ? labelByKind[mediaKind] : "");
    const inboundContent = isGroup && inboundContentBase ? `${senderLabel}: ${inboundContentBase}` : inboundContentBase;
    const { data: insertedMsg } = await supabase.from("whatsapp_messages").insert({
      conversation_id: conv.id,
      direction: "inbound",
      content: inboundContent,
      media_path: mediaPath,
      media_type: mediaKind,
      media_mime: mimetype ?? null,
      quoted_thumbnail_path: quotedThumbnailPath,
      quoted_is_status: quotedIsStatus,
      quoted_caption: quotedCaption,
      sent_at: sentAtIso,

    }).select("id").single();
    await supabase.from("whatsapp_conversations")
      .update({ last_message_at: new Date().toISOString() })
      .eq("id", conv.id);

    // ---- ANÁLISE DE COMPROVANTE (imagem/PDF) via Lovable AI ----
    // Executa SÍNCRONO para poder curto-circuitar a resposta caso seja comprovante.
    let proofResult: { is_payment_proof: boolean; amount: number | null; summary: string | null; proof_id?: string | null } | null = null;
    if (mediaBytes && mediaPath && (mediaKind === "image" || mediaKind === "document") && !isGroup) {
      try {
        proofResult = await analyzeAndSavePaymentProof({
          bytes: mediaBytes,
          mime: mimetype!,
          mediaPath,
          conversationId: conv.id,
          customerId: (conv as any).customer_id ?? null,
          whatsappMessageId: insertedMsg?.id ?? null,
          fileSize: mediaBytes.length,
        });
      } catch (e) {
        console.error("analyzeAndSavePaymentProof err:", e);
        await registrarLeitura(
          { mediaPath, mime: mimetype!, conversationId: conv.id, customerId: (conv as any).customer_id ?? null, whatsappMessageId: insertedMsg?.id ?? null },
          "erro",
          { detalhe: e instanceof Error ? `${e.name}: ${e.message}` : String(e) },
        );
      }
    }

    // Se for comprovante de pagamento, responde SEMPRE com "Deus abençoe 🙏" e não chama a IA.
    if (proofResult?.is_payment_proof && !humanHandoff) {
      const fixedReply = await respostaComprovante(proofResult.proof_id ?? null);
      const envioComprovante = await sendText(conversationKey, fixedReply);
      if (envioComprovante.ok) {
        await supabase.from("whatsapp_messages").insert({
          conversation_id: conv.id,
          direction: "outbound",
          content: fixedReply,
        });
      }
      await supabase.rpc("bump_conversation_unread", { conv_id: conv.id });
      return new Response(JSON.stringify({ ok: true, paymentProof: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Atendimento humano ativo → Mônica em silêncio total nesta conversa
    if (humanHandoff) {
      return new Response(JSON.stringify({ ok: true, skippedAI: "human-handoff" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Se não temos texto (foto sem caption) ou é grupo, não chama a IA
    if (!text || isGroup) return new Response(JSON.stringify({ ok: true, skippedAI: isGroup ? "group" : "no-text" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });

    // ---- IA MÔNICA ----
    const ai = await loadAISettings();

    // Pausa global da IA
    if (ai?.ai_paused) {
      console.log("Monica pausada globalmente — pulando resposta");
      return new Response(JSON.stringify({ ok: true, skippedAI: "paused" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Whitelist de contatos que a Mônica nunca deve responder
    const { data: blocked } = await supabase
      .from("ai_blocked_contacts")
      .select("phone")
      .eq("phone", senderNumber)
      .maybeSingle();
    if (blocked) {
      console.log("Contato na whitelist — Mônica não responde:", senderNumber);
      return new Response(JSON.stringify({ ok: true, skippedAI: "blocked" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // (atalho de FICHA já foi tratado no fast-path lá em cima)



    const { data: history } = await supabase
      .from("whatsapp_messages")
      .select("direction, content, media_type, media_filename, created_at")
      .eq("conversation_id", conv.id)
      .order("created_at", { ascending: true })
      .limit(20);
    const isFirstMessage = (history?.length ?? 0) <= 1;

    const contactAliasForCtx = isGroup ? null : (senderAlias || null);
    const ctx = await buildContext(conversationKey, text, history ?? [], contactAliasForCtx);
    // Se a cliente respondeu ao nosso status, injeta a miniatura para a IA "ver" a peça.
    const quotedImageForAI = quotedIsStatus && quotedThumbnailBytes
      ? { bytes: quotedThumbnailBytes, mime: "image/jpeg" }
      : null;
    const reply = await callAI(
      ai?.system_prompt ?? "",
      history ?? [],
      text,
      ctx,
      isFirstMessage,
      { key: ai?.pix_key, type: ai?.pix_key_type, recipient: ai?.pix_recipient_name },
      quotedImageForAI,
    );

    // Mônica é assistente exclusivamente financeira — não envia fotos de produtos
    // nem faz "handoff fantasma" por foto. Qualquer pedido não-financeiro é
    // tratado pelo próprio prompt da IA (encaminha à equipe).
    // Se a mensagem chegou com muito atraso (fila do provedor), avisa antes de responder.
    const finalReply = reply && reply.trim() && delayMinutes > 360
      ? `Desculpe a demora, sua mensagem só chegou para nós agora 🙏\n\n${reply}`
      : reply;


    // Assunto não-financeiro → IA retorna vazio ([SILENCIO]). Não enviamos nada.
    if (!finalReply || !finalReply.trim()) {
      console.log("[chk] reply vazio (SILENCIO) — não enviando resposta");
      await supabase.rpc("bump_conversation_unread", { conv_id: conv.id });
      return new Response(JSON.stringify({ ok: true, silenced: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- ANTI-DUPLICIDADE ----
    // O provedor às vezes reentrega a mesma mensagem (ou o cliente manda duas
    // seguidas) e dois workers respondem quase ao mesmo tempo. Se já saiu uma
    // resposta nesta conversa nos últimos 20s, não enviamos outra.
    try {
      const { data: lastOut } = await withTimeout(
        supabase
          .from("whatsapp_messages")
          .select("created_at")
          .eq("conversation_id", conv.id)
          .eq("direction", "outbound")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        3000, "dedupe:lastOutbound",
      );
      if (lastOut?.created_at && Date.now() - new Date(lastOut.created_at).getTime() < 20000) {
        console.log("[dedupe] resposta recente encontrada — não enviando duplicata");
        return new Response(JSON.stringify({ ok: true, skippedAI: "duplicate-reply" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    } catch (e) {
      console.error("[dedupe] lookup err:", e);
    }



    // ---- ÁUDIO (quando cliente mandou áudio ou pediu) ----
    // REGRA: se a entrada da cliente veio em áudio, a resposta SEMPRE sai em áudio.
    const clientSentAudio = mediaKind === "audio" || audioInbound;
    const low = text.toLowerCase();
    const clientAskedForAudio =
      /\b(a[uú]dio|voz|falando|falada|por v[oó]z)\b/.test(low) ||
      /n[ãa]o\s+(sei|consigo|posso)\s+ler/.test(low) ||
      /(me\s+)?(manda|envia|responde|fala)\s+(em|por|de)?\s*(a[uú]dio|voz)/.test(low);
    let audioSent = false;
    if (clientSentAudio || clientAskedForAudio) {
      // Uma tentativa só. A segunda repetia a mesma chamada ao mesmo provedor e,
      // quando a voz estava fora do ar, só consumia o tempo da função — que então
      // era cortada antes de mandar o texto e a cliente não recebia nada (foram
      // 193 áudios sem resposta entre 12 e 19/10/2026). Melhor responder por
      // escrito do que ficar calada.
      try {
        const voice = await synthesizeVoice(finalReply);
        if (voice) {
          audioSent = await sendVoiceNote(conversationKey, voice.bytes, voice.mime);
          if (audioSent) await logOutboundMedia(conv.id, conversationKey, voice.bytes, voice.mime, "audio", finalReply);
        }
      } catch (e) {
        console.error("[audio] erro ao gerar ou enviar a nota de voz:", e);
      }
      if (!audioSent) console.warn("[audio] resposta em áudio falhou");
    }

    if (!audioSent) {
      if (clientSentAudio) console.error("[audio] fallback para texto — TTS/envio de voz indisponível");
      const envioResposta = await sendText(conversationKey, finalReply);
      if (envioResposta.ok) {
        await supabase.from("whatsapp_messages").insert({
          conversation_id: conv.id,
          direction: "outbound",
          content: finalReply,
        });
      }
    }


    await supabase.rpc("bump_conversation_unread", { conv_id: conv.id });

    return new Response(JSON.stringify({ ok: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("bubblewhats-webhook error:", e);
    return new Response(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : "erro" }), {
      status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
