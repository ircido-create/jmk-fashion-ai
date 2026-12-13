-- Cobrança: a promessa só vale quando vem com data.
--
-- O que já valia, e continua: "vou pagar", "posso pagar", "esqueci de pagar"
-- nunca suspenderam a cobrança — são frases negativas na regra de 08/10/2026.
-- Quem afirma que JÁ pagou ("paguei", "fiz o pix", "mandei o comprovante") ou
-- manda o comprovante fica 48h sem ser cobrada, e isso também continua.
--
-- O que muda: até agora, promessa nenhuma contava — nem com data marcada.
-- A cliente escrevia "pago sexta" e recebia a cobrança no dia seguinte às 10h,
-- e no outro, e no outro. Agora a data combinada é respeitada até o dia
-- seguinte ao prometido; passou disso, a cobrança volta sozinha.
--
-- A conta da data é feita a partir da data DA MENSAGEM, não de hoje. "Dia 20"
-- escrito em 13/12 é 20/12 para sempre; calculando a partir de hoje, no dia 21
-- viraria 20/01 e a cliente ficaria um mês sem ser cobrada por uma promessa
-- que já venceu.

-- Lê a data que a cliente combinou, ou NULL quando não há data nenhuma.
CREATE OR REPLACE FUNCTION public.jmk_data_prometida(
  p_texto text,
  p_ref timestamptz DEFAULT now()
)
RETURNS date
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $function$
DECLARE
  t     text;
  hoje  date := (p_ref AT TIME ZONE 'America/Sao_Paulo')::date;
  m     text[];
  d     int;
  mes   int;
  ano   int;
  alvo  date;
  dow   int;
  alvo_dow int;
BEGIN
  IF p_texto IS NULL THEN RETURN NULL; END IF;

  t := translate(lower(p_texto),
         'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn');

  -- A data só conta se a frase for sobre dinheiro. Sem isto, "chega dia 20"
  -- numa conversa sobre a entrega de uma peça viraria promessa de pagamento.
  IF t !~ '(pag|pix|deposit|transfer|quit|acert|divid|parcel|boleto|dinheiro)' THEN
    RETURN NULL;
  END IF;

  -- Data escrita: 20/12 ou 20/12/2026.
  m := regexp_match(t, '\m(\d{1,2})/(\d{1,2})(?:/(\d{2,4}))?\M');
  IF m IS NOT NULL THEN
    d := m[1]::int;
    mes := m[2]::int;
    ano := CASE
             WHEN m[3] IS NULL          THEN extract(year from hoje)::int
             WHEN length(m[3]) = 2      THEN 2000 + m[3]::int
             ELSE m[3]::int
           END;
    BEGIN
      alvo := make_date(ano, mes, d);
    EXCEPTION WHEN others THEN
      RETURN NULL;
    END;
    -- Sem o ano, uma data que já passou é do ano que vem (dezembro para janeiro).
    IF m[3] IS NULL AND alvo < hoje THEN
      alvo := alvo + interval '1 year';
    END IF;
    RETURN alvo;
  END IF;

  IF t ~ '\mdepois\s+de\s+amanha\M' THEN RETURN hoje + 2; END IF;
  IF t ~ '\mamanha\M'               THEN RETURN hoje + 1; END IF;
  IF t ~ '\mhoje\M'                 THEN RETURN hoje;     END IF;

  m := regexp_match(t, '\mdaqui\s+a\s+(\d{1,2})\s+dias?\M');
  IF m IS NOT NULL THEN RETURN hoje + m[1]::int; END IF;

  -- "dia 20", "no dia 5".
  m := regexp_match(t, '\m(?:no\s+)?dia\s+(\d{1,2})\M');
  IF m IS NOT NULL THEN
    d := m[1]::int;
    IF d < 1 OR d > 31 THEN RETURN NULL; END IF;
    BEGIN
      alvo := make_date(extract(year from hoje)::int, extract(month from hoje)::int, d);
    EXCEPTION WHEN others THEN
      alvo := NULL;
    END;
    IF alvo IS NULL OR alvo < hoje THEN
      -- Já passou neste mês: é o mês que vem.
      alvo := (date_trunc('month', hoje) + interval '1 month')::date;
      BEGIN
        alvo := make_date(extract(year from alvo)::int, extract(month from alvo)::int, d);
      EXCEPTION WHEN others THEN
        RETURN NULL;
      END;
    END IF;
    RETURN alvo;
  END IF;

  -- Dia da semana. Hoje mesmo conta como hoje, não como a semana que vem:
  -- erra para o lado de cobrar antes, que é o lado seguro para a loja.
  alvo_dow := CASE
    WHEN t ~ '\mdomingo\M'  THEN 0
    WHEN t ~ '\msegunda\M'  THEN 1
    WHEN t ~ '\mterca\M'    THEN 2
    WHEN t ~ '\mquarta\M'   THEN 3
    WHEN t ~ '\mquinta\M'   THEN 4
    WHEN t ~ '\msexta\M'    THEN 5
    WHEN t ~ '\msabado\M'   THEN 6
    ELSE NULL
  END;
  IF alvo_dow IS NOT NULL THEN
    dow := extract(dow from hoje)::int;
    RETURN hoje + ((alvo_dow - dow + 7) % 7);
  END IF;

  IF t ~ '\m(semana\s+que\s+vem|proxima\s+semana)\M' THEN RETURN hoje + 7; END IF;
  IF t ~ '\m(fim|final)\s+do\s+mes\M' THEN
    RETURN (date_trunc('month', hoje) + interval '1 month' - interval '1 day')::date;
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.jmk_data_prometida(text, timestamptz) FROM public;
GRANT EXECUTE ON FUNCTION public.jmk_data_prometida(text, timestamptz) TO authenticated, service_role;

-- A regra de quem fica de fora da cobrança. O miolo das frases é o mesmo de
-- 20261008120000; a parte nova é o terceiro caso, da data combinada.
CREATE OR REPLACE FUNCTION public.cliente_avisou_pagamento(
  p_customer_id uuid,
  p_horas int DEFAULT 48,
  p_ref timestamptz DEFAULT now()
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  WITH janela AS (SELECT p_ref - make_interval(hours => p_horas) AS desde),
  -- Promessa com data é lembrada por bem mais tempo que 48h: quem combina o
  -- dia 20 no dia 13 precisa continuar de fora até lá. O limite verdadeiro é
  -- a própria data combinada, logo abaixo.
  janela_prazo AS (SELECT p_ref - interval '45 days' AS desde),
  base AS (
    SELECT m.content, m.created_at
      FROM public.whatsapp_messages m
      JOIN public.whatsapp_conversations c ON c.id = m.conversation_id
      JOIN public.customers cu ON cu.id = p_customer_id
      CROSS JOIN janela_prazo jp
     WHERE m.direction = 'inbound'
       AND m.created_at >= jp.desde AND m.created_at <= p_ref
       AND m.content IS NOT NULL
       -- Nem toda conversa tem o vínculo com o cadastro; o telefone cobre o resto.
       AND (c.customer_id = p_customer_id
            OR right(regexp_replace(c.customer_phone, '\D', '', 'g'), 11)
               = right(regexp_replace(cu.phone, '\D', '', 'g'), 11))
       AND c.customer_phone NOT LIKE '%@g.us'
  ),
  msg AS (
    SELECT translate(lower(b.content),
             'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc') AS txt
      FROM base b CROSS JOIN janela j
     WHERE b.created_at >= j.desde
  )
  SELECT
    -- 1. Disse que já pagou.
    EXISTS (
      SELECT 1 FROM msg
       WHERE (
               txt ~ '\m(ja\s+)?paguei\M'
            OR txt ~ '\macabei\s+de\s+(pagar|fazer|efetuar|realizar|mandar|enviar)\M'
            OR txt ~ '\m(fiz|faco|efetuei|realizei|fechei)\s+(o\s+|a\s+)?(pagamento|pix|deposito|transferencia)\M'
            OR txt ~ '\m(mandei|enviei|segue|mandando|enviando)\s+(o\s+|a\s+)?(comprovante|pix|deposito)\M'
            OR txt ~ '\mcomprovante\s+(em\s+)?anexo\M'
            OR txt ~ '\m(pagamento|pix|deposito)\s+(feito|realizado|efetuado|enviado|concluido)\M'
            OR txt ~ '\m(ta|esta|foi|ja\s+esta)\s+pago\M'
            OR txt ~ '\m(depositei|transferi)\M'
             )
         AND NOT (
               txt ~ '\m(nao|ainda\s+nao)\s+(paguei|consegui|deu\s+pra\s+pagar)\M'
            OR txt ~ '\mvou\s+(pagar|fazer|efetuar|realizar|depositar|mandar|enviar)\M'
            OR txt ~ '\m(posso|poderia|consigo|da\s+pra)\s+pagar\M'
            OR txt ~ '\mquando\s+(eu\s+)?(pago|pagar)\M'
            OR txt ~ '\mesqueci\s+de\s+pagar\M'
            OR txt ~ '\mso\s+(vou|consigo)\s+pagar\M'
             )
    )
    -- 2. Mandou o comprovante.
    OR EXISTS (
      SELECT 1 FROM public.payment_proofs pp CROSS JOIN janela j
       WHERE pp.customer_id = p_customer_id
         AND pp.created_at >= j.desde AND pp.created_at <= p_ref
    )
    -- 3. Combinou um dia, e esse dia ainda não passou. Um dia de folga depois
    --    da data: quem paga na lotérica à tarde não merece cobrança na manhã
    --    seguinte antes da baixa cair.
    OR EXISTS (
      SELECT 1 FROM base b
       WHERE public.jmk_data_prometida(b.content, b.created_at)
             >= (p_ref AT TIME ZONE 'America/Sao_Paulo')::date - 1
    );
$function$;

REVOKE ALL ON FUNCTION public.cliente_avisou_pagamento(uuid, int, timestamptz) FROM public;
GRANT EXECUTE ON FUNCTION public.cliente_avisou_pagamento(uuid, int, timestamptz) TO authenticated, service_role;

-- Confere o comportamento antes de dar por aplicada. Datas fixas, para o teste
-- não mudar de resultado conforme o dia em que a migração rodar.
DO $conf$
DECLARE
  ref timestamptz := '2026-12-13 09:00:00-03';  -- um domingo
BEGIN
  -- Promessa COM data: reconhecida.
  IF public.jmk_data_prometida('pago dia 20', ref) <> DATE '2026-12-20' THEN
    RAISE EXCEPTION 'dia do mes nao foi lido';
  END IF;
  IF public.jmk_data_prometida('vou pagar amanha', ref) <> DATE '2026-12-14' THEN
    RAISE EXCEPTION 'amanha nao foi lido';
  END IF;
  IF public.jmk_data_prometida('faco o pix 20/12', ref) <> DATE '2026-12-20' THEN
    RAISE EXCEPTION 'data com barra nao foi lida';
  END IF;
  IF public.jmk_data_prometida('so consigo pagar sexta', ref) <> DATE '2026-12-18' THEN
    RAISE EXCEPTION 'dia da semana nao foi lido';
  END IF;
  IF public.jmk_data_prometida('deposito daqui a 3 dias', ref) <> DATE '2026-12-16' THEN
    RAISE EXCEPTION 'daqui a N dias nao foi lido';
  END IF;

  -- Dia que já passou no mês corrente cai no mês seguinte.
  IF public.jmk_data_prometida('pago dia 5', ref) <> DATE '2027-01-05' THEN
    RAISE EXCEPTION 'dia que ja passou deveria ir para o mes que vem';
  END IF;

  -- Promessa SEM data: continua sendo cobrada.
  IF public.jmk_data_prometida('vou pagar', ref) IS NOT NULL THEN
    RAISE EXCEPTION 'promessa sem data nao pode suspender';
  END IF;
  IF public.jmk_data_prometida('semana que vem eu acerto', ref) <> DATE '2026-12-20' THEN
    RAISE EXCEPTION 'semana que vem nao foi lido';
  END IF;

  -- Data sem assunto de dinheiro não é promessa de pagamento.
  IF public.jmk_data_prometida('vcs entregam dia 20?', ref) IS NOT NULL THEN
    RAISE EXCEPTION 'data fora de assunto de pagamento nao pode contar';
  END IF;

  -- Texto vazio e lixo não derrubam a função.
  PERFORM public.jmk_data_prometida(NULL, ref);
  PERFORM public.jmk_data_prometida('dia 99 pagamento', ref);
  PERFORM public.jmk_data_prometida('pago 45/13/2026', ref);

  RAISE NOTICE 'jmk_data_prometida: todos os casos passaram';
END;
$conf$;
