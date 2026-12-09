// Envio manual de mensagem WhatsApp, pelo canal ativo (BubbleWhats ou Meta).
// Quem decide o canal é _shared/whatsapp-channel.ts.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { getSecret } from "../_shared/secrets.ts";
import { canalAtivo, ehGrupo, enviarTexto } from "../_shared/whatsapp-channel.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { to, message, save_history = false } = await req.json();
    if (!to || !message) {
      return new Response(JSON.stringify({ error: "to e message obrigatórios" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const canal = await canalAtivo(getSecret);

    // Preserva JID completo para grupos (contém "@g.us"); só limpa dígitos para números pessoais
    const rawTo = String(to).trim();
    const isGroup = ehGrupo(rawTo);
    const convKey = isGroup ? rawTo : rawTo.replace(/\D/g, "");

    const envio = await enviarTexto(canal, rawTo, message);

    if (!envio.ok) {
      console.error("Falha de envio:", canal, envio.erro);
      return new Response(JSON.stringify({
        success: false,
        error: envio.temporario
          ? `${envio.erro}. Tente novamente em instantes.`
          : envio.erro,
        canal,
      }), {
        status: 200, // evita 502 no cliente/tela em branco
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const result = envio.bruto;

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    if (save_history) {
      let { data: conv } = await admin
        .from("whatsapp_conversations")
        .select("*")
        .eq("customer_phone", convKey)
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();

      if (!conv) {
        const { data: customer } = isGroup
          ? { data: null as { id: string } | null }
          : await admin.from("customers").select("id").eq("phone", convKey).maybeSingle();
        const { data: created } = await admin
          .from("whatsapp_conversations")
          .insert({ customer_phone: convKey, customer_id: customer?.id ?? null })
          .select().single();
        conv = created;
      }

      if (conv) {
        await admin.from("whatsapp_messages").insert({
          conversation_id: conv.id,
          direction: "outbound",
          content: message,
        });
        await admin.from("whatsapp_conversations")
          .update({ last_message_at: new Date().toISOString() })
          .eq("id", conv.id);
      }
    }

    return new Response(JSON.stringify({ success: true, result }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Erro" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
