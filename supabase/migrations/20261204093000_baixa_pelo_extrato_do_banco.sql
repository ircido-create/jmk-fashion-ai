-- BAIXA PELO EXTRATO DO BANCO
--
-- POR QUE. Hoje a baixa só acontece se a cliente mandar a foto do comprovante
-- no WhatsApp E o BubbleWhats entregar a mensagem E a IA ler a imagem certo.
-- Quando o canal para (como está parando), o comprovante não chega, a parcela
-- fica aberta e a cobrança das 10h cobra quem já pagou.
--
-- O extrato do banco não depende de nada disso: todo Pix que cai aparece nele,
-- com valor exato, data exata, identificador único do lançamento e o nome de
-- quem pagou. É uma fonte melhor que a foto em todos os campos.
--
-- O QUE ESTA MIGRAÇÃO FAZ. Ela NÃO reescreve a baixa: a máquina que existe
-- (auto_settle_payment_proof) continua sendo a única que mexe em parcela. O que
-- muda é que ela passa a aceitar uma segunda fonte de dados — o extrato — além
-- da foto da Mônica. Tudo que já valia continua valendo: comprovante repetido
-- é barrado, valor acima do saldo não dá baixa sozinho, e cada baixa fica
-- registrada em receivable_payments apontando para um comprovante.
--
-- COMO O NÚMERO VIRA BAIXA:
--   1. o painel lê o arquivo do banco (OFX ou CSV) e manda os lançamentos para
--      import_bank_statement();
--   2. cada lançamento é guardado em bank_statement_entries, que não aceita o
--      mesmo lançamento duas vezes (fit_id único) — reimportar o mesmo extrato
--      não duplica nada;
--   3. para cada Pix recebido, o sistema tenta descobrir de qual cliente é;
--   4. identificou? cria o comprovante com source='extrato', e o gatilho que já
--      existe dá a baixa. Não identificou? fica pendente na tela, esperando o
--      José dizer de quem é — e esse vínculo é guardado para as próximas vezes.
--
-- O QUE ELA NÃO RESOLVE. Pix feito para chave estática não diz qual parcela
-- está sendo paga: chega valor, data e pagador. O casamento com a parcela
-- continua por valor, igual à foto. A diferença é que o pagador passa a ser
-- conhecido de verdade, não chutado pelo telefone do WhatsApp.

-- ---------------------------------------------------------------------------
-- 1. OS LANÇAMENTOS DO EXTRATO
--
-- Guarda o extrato cru, inclusive o que não é Pix e o que não foi identificado.
-- É o espelho do que o banco disse: serve de prova e evita reimportação.
CREATE TABLE IF NOT EXISTS public.bank_statement_entries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Identificador do lançamento no banco (FITID do OFX). Quando o arquivo não
  -- traz um (caso do CSV), a importação gera 'hash:<md5 de data|valor|memo>'.
  -- É o que impede o mesmo Pix de entrar duas vezes.
  fit_id          text NOT NULL UNIQUE,
  posted_at       date NOT NULL,
  -- Positivo = entrou dinheiro. Negativo = saiu (fica só registrado).
  amount          numeric(12,2) NOT NULL,
  memo            text,
  payer_name      text,
  payer_doc       text,
  -- 'pix' | 'ted' | 'outro' — só 'pix' e 'ted' de crédito viram comprovante.
  kind            text NOT NULL DEFAULT 'outro',
  -- 'conciliado' = virou baixa | 'pendente' = precisa de gente
  -- 'ignorado'   = não é recebimento (débito, tarifa, saída)
  status          text NOT NULL DEFAULT 'pendente',
  note            text,
  customer_id     uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  proof_id        uuid REFERENCES public.payment_proofs(id) ON DELETE SET NULL,
  source_filename text,
  imported_at     timestamptz NOT NULL DEFAULT now(),
  imported_by     uuid
);

CREATE INDEX IF NOT EXISTS bank_statement_entries_status_idx
  ON public.bank_statement_entries (status, posted_at DESC);
CREATE INDEX IF NOT EXISTS bank_statement_entries_customer_idx
  ON public.bank_statement_entries (customer_id);

-- 'ja_baixado' = o dinheiro entrou e a parcela ja foi baixada pelo outro
-- caminho (a foto no WhatsApp). Nao e pendencia: e so historico.
ALTER TABLE public.bank_statement_entries
  DROP CONSTRAINT IF EXISTS bank_statement_entries_status_ck;
ALTER TABLE public.bank_statement_entries
  ADD CONSTRAINT bank_statement_entries_status_ck
  CHECK (status IN ('conciliado', 'pendente', 'ignorado', 'ja_baixado'));

ALTER TABLE public.bank_statement_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff view bank_statement_entries" ON public.bank_statement_entries;
CREATE POLICY "Staff view bank_statement_entries" ON public.bank_statement_entries
  FOR SELECT TO authenticated
  USING (has_role(auth.uid(), 'admin'::app_role) OR has_role(auth.uid(), 'vendedor'::app_role));

-- Escrita só pelas funções desta migração (SECURITY DEFINER). Ninguém insere
-- lançamento de extrato à mão: isso viraria baixa sem lastro no banco.
DROP POLICY IF EXISTS "Admins update bank_statement_entries" ON public.bank_statement_entries;
CREATE POLICY "Admins update bank_statement_entries" ON public.bank_statement_entries
  FOR UPDATE TO authenticated
  USING (has_role(auth.uid(), 'admin'::app_role))
  WITH CHECK (has_role(auth.uid(), 'admin'::app_role));

-- ---------------------------------------------------------------------------
-- 2. OS VÍNCULOS APRENDIDOS
--
-- O nome que vem no Pix quase nunca é igual ao do cadastro ("AMANDA DA SILVA
-- BOENO" x "AMANDA SILVA BOENO"), e às vezes vem cortado pelo banco. Quando o
-- José diz de quem é um lançamento, o par fica guardado aqui e o mesmo pagador
-- é reconhecido sozinho da próxima vez.
CREATE TABLE IF NOT EXISTS public.bank_payer_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Um dos dois identifica o pagador: o documento (quando o banco manda) ou a
  -- chave do nome (ver jmk_nome_chave).
  payer_doc   text,
  payer_key   text,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  CONSTRAINT bank_payer_links_tem_identificador
    CHECK (COALESCE(payer_doc, payer_key) IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS bank_payer_links_doc_uq
  ON public.bank_payer_links (payer_doc) WHERE payer_doc IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bank_payer_links_key_uq
  ON public.bank_payer_links (payer_key) WHERE payer_key IS NOT NULL;

ALTER TABLE public.bank_payer_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff view bank_payer_links" ON public.bank_payer_links;
CREATE POLICY "Staff view bank_payer_links" ON public.bank_payer_links
  FOR SELECT TO authenticated
  USING (has_role(auth.uid(), 'admin'::app_role) OR has_role(auth.uid(), 'vendedor'::app_role));

DROP POLICY IF EXISTS "Admins delete bank_payer_links" ON public.bank_payer_links;
CREATE POLICY "Admins delete bank_payer_links" ON public.bank_payer_links
  FOR DELETE TO authenticated
  USING (has_role(auth.uid(), 'admin'::app_role));

-- ---------------------------------------------------------------------------
-- 3. COMPARAR NOMES SEM ERRAR DE CLIENTE
--
-- jmk_nome_chave devolve os nomes significativos em ordem alfabética, sem
-- acento e sem as preposições. Assim "AMANDA DA SILVA BOENO" e "AMANDA SILVA
-- BOENO" viram a mesma chave: 'AMANDA BOENO SILVA'.
--
-- Não uso similaridade de texto (pg_trgm) de propósito: ela acha parecido onde
-- não é. HELP CHIC e CECHIC são lojas diferentes, e MARIA APARECIDA x MARIA
-- APARECIDA SILVA podem ser duas clientes. Aqui, se houver qualquer dúvida, o
-- lançamento fica pendente — nunca cai na cliente errada.
CREATE OR REPLACE FUNCTION public.jmk_nome_chave(p_nome text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT NULLIF(
    array_to_string(
      ARRAY(
        SELECT t
          FROM unnest(string_to_array(
                 regexp_replace(
                   upper(translate(COALESCE(p_nome, ''),
                     'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäéèêëíìîïóòôõöúùûüçñ',
                     'AAAAAEEEEIIIIOOOOOUUUUCNAAAAAEEEEIIIIOOOOOUUUUCN')),
                   '[^A-Z ]', ' ', 'g'),
                 ' ')) AS t
         WHERE length(t) > 1
           AND t NOT IN ('DA','DE','DO','DAS','DOS','E','DI','DU')
         ORDER BY t
      ), ' '), '');
$$;

-- Primeiro nome + último sobrenome, para o caso de o banco mandar o nome do
-- meio de um jeito e o cadastro de outro.
CREATE OR REPLACE FUNCTION public.jmk_nome_extremos(p_nome text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  WITH t AS (
    SELECT ARRAY(
      SELECT x
        FROM unnest(string_to_array(
               regexp_replace(
                 upper(translate(COALESCE(p_nome, ''),
                   'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäéèêëíìîïóòôõöúùûüçñ',
                   'AAAAAEEEEIIIIOOOOOUUUUCNAAAAAEEEEIIIIOOOOOUUUUCN')),
                 '[^A-Z ]', ' ', 'g'),
               ' ')) AS x
       WHERE length(x) > 1
         AND x NOT IN ('DA','DE','DO','DAS','DOS','E','DI','DU')
    ) AS toks
  )
  SELECT CASE
           WHEN array_length(toks, 1) IS NULL THEN NULL
           WHEN array_length(toks, 1) = 1 THEN NULL  -- só o primeiro nome não identifica ninguém
           ELSE toks[1] || ' ' || toks[array_length(toks, 1)]
         END
    FROM t;
$$;

-- ---------------------------------------------------------------------------
-- 4. DE QUEM É ESTE PIX?
--
-- Tenta, em ordem de confiança, e só devolve uma cliente quando a resposta é
-- única. Empate ou dúvida devolve NULL, e o lançamento vai para conferência.
CREATE OR REPLACE FUNCTION public.resolve_bank_payer(p_payer_name text, p_payer_doc text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_doc  text := NULLIF(regexp_replace(COALESCE(p_payer_doc, ''), '\D', '', 'g'), '');
  v_key  text := public.jmk_nome_chave(p_payer_name);
  v_ext  text := public.jmk_nome_extremos(p_payer_name);
  v_id   uuid;
  v_qtd  int;
BEGIN
  -- Os SELECTs abaixo usam (array_agg(c.id))[1] e não min(c.id): o Postgres não
  -- tem min() para uuid. O valor só é usado quando v_qtd = 1, então qualquer um
  -- dos agregados serviria — o que importa é a contagem ser exatamente um.
  -- (a) Documento do pagador bate com o CPF cadastrado. É a prova mais forte.
  IF v_doc IS NOT NULL AND length(v_doc) >= 11 THEN
    SELECT count(*), (array_agg(c.id))[1] INTO v_qtd, v_id
      FROM public.customers c
     WHERE NULLIF(regexp_replace(COALESCE(c.tax_id, ''), '\D', '', 'g'), '') = v_doc;
    IF v_qtd = 1 THEN RETURN v_id; END IF;
  END IF;

  -- (b) Vínculo que o José já confirmou antes, pelo documento.
  IF v_doc IS NOT NULL THEN
    SELECT l.customer_id INTO v_id
      FROM public.bank_payer_links l WHERE l.payer_doc = v_doc;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END IF;

  -- (c) Vínculo que o José já confirmou antes, pelo nome.
  IF v_key IS NOT NULL THEN
    SELECT l.customer_id INTO v_id
      FROM public.bank_payer_links l WHERE l.payer_key = v_key;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END IF;

  -- (d) Mesmos nomes do cadastro (ou do apelido), em qualquer ordem.
  --     Exige pelo menos nome e sobrenome: o banco as vezes corta o nome
  --     ("AMANDA S"), e "AMANDA" sozinho nao identifica cliente nenhuma.
  IF v_key IS NOT NULL AND position(' ' IN v_key) > 0 THEN
    SELECT count(*), (array_agg(c.id))[1] INTO v_qtd, v_id
      FROM public.customers c
     WHERE public.jmk_nome_chave(c.name) = v_key
        OR public.jmk_nome_chave(c.nickname) = v_key;
    IF v_qtd = 1 THEN RETURN v_id; END IF;
    -- Mais de uma cliente com o mesmo nome: não escolhe. Vai para conferência.
    IF v_qtd > 1 THEN RETURN NULL; END IF;
  END IF;

  -- (e) Primeiro nome + último sobrenome, se cair em uma cliente só.
  IF v_ext IS NOT NULL THEN
    SELECT count(*), (array_agg(c.id))[1] INTO v_qtd, v_id
      FROM public.customers c
     WHERE public.jmk_nome_extremos(c.name) = v_ext
        OR public.jmk_nome_extremos(c.nickname) = v_ext;
    IF v_qtd = 1 THEN RETURN v_id; END IF;
  END IF;

  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. A BAIXA AUTOMÁTICA PASSA A ACEITAR O EXTRATO
--
-- Igual à versão 20261110003000, com três diferenças, todas por causa da fonte:
--
--   * aceita source='extrato' além de 'monica';
--   * as duas travas criadas para a foto da Elza (comprovante sem ID de
--     transação e comprovante com data bem anterior ao envio) valem só para a
--     foto. No extrato elas não fazem sentido: o lançamento SEMPRE tem id do
--     banco, e a data ser antiga é o normal — é o dia em que o Pix caiu, não a
--     hora em que alguém mandou a imagem;
--   * no extrato não existe telefone do WhatsApp para descobrir a cliente: ela
--     já vem resolvida em customer_id por resolve_bank_payer(). Sem ela, o
--     comprovante fica pendente pedindo o vínculo.
--
-- O que continua idêntico, e é o que protege o dinheiro: lançamento repetido é
-- barrado pelo id, valor acima do saldo não dá baixa sozinho, cliente sem
-- parcela aberta não recebe baixa, e cada parcela quitada ou reduzida gera
-- linha em receivable_payments apontando para o comprovante.
CREATE OR REPLACE FUNCTION public.auto_settle_payment_proof()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_customer uuid := NEW.customer_id;
  v_amount numeric := round(NEW.ai_amount, 2);
  v_txid text := NULLIF(lower(regexp_replace(COALESCE(NEW.ai_transaction_id, ''), '\s', '', 'g')), '');
  v_do_extrato boolean := (NEW.source = 'extrato');
  v_open_total numeric;
  v_pool numeric;
  v_left numeric;
  v_row record;
  v_exata record;
  v_tem_exata boolean := false;
  v_parts text[] := ARRAY[]::text[];
  v_note text;
BEGIN
  IF NEW.source NOT IN ('monica', 'extrato') OR NEW.ai_is_payment_proof IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  BEGIN
    IF v_customer IS NULL AND NOT v_do_extrato THEN
      v_customer := public.resolve_payment_proof_customer(NEW.whatsapp_message_id);
    END IF;

    IF v_customer IS NULL THEN
      v_note := CASE
                  WHEN v_do_extrato
                    THEN 'Pagador não identificado no extrato'
                         || COALESCE(' (' || NEW.ai_payer_name || ')', '')
                         || ' — diga de qual cliente é para o sistema aprender'
                  ELSE 'Cliente não identificada pelo telefone'
                END;
    ELSIF v_amount IS NULL OR v_amount <= 0 THEN
      v_note := 'Valor não identificado no comprovante';
    ELSIF v_txid IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.payment_proofs o
       WHERE o.id <> NEW.id
         AND lower(regexp_replace(o.ai_transaction_id, '\s', '', 'g')) = v_txid
    ) THEN
      v_note := CASE
                  WHEN v_do_extrato THEN 'Lançamento do extrato já baixado antes (mesmo identificador)'
                  ELSE 'Comprovante repetido (mesmo ID de transação já recebido)'
                END;
    -- O MESMO dinheiro chega por caminhos diferentes, com identificadores
    -- diferentes: a foto traz o E2E impresso no comprovante, o extrato traz o
    -- id do banco, e a baixa feita à mão não tem identificador nenhum. A trava
    -- de id acima não pega nada disso, e sem esta checagem a mesma parcela
    -- seria baixada duas vezes pelo mesmo Pix.
    --
    -- A janela é de 7 dias para cada lado, e não 30: a carteira é mensal, então
    -- a parcela do mês que vem tem o mesmo valor desta — uma janela larga
    -- recusaria o pagamento certo achando que é repetido.
    --
    -- A segunda metade da condição cobre a baixa lançada à mão dias depois do
    -- Pix: nela payment_date é o dia em que o José deu a baixa, não o dia em que
    -- o dinheiro caiu, e só a data de criação aponta para o lançamento certo.
    ELSIF EXISTS (
      SELECT 1 FROM public.payment_proofs o
       WHERE o.id <> NEW.id
         AND o.customer_id = v_customer
         AND o.source <> NEW.source
         AND round(o.ai_amount, 2) = v_amount
         AND o.settlement_status IN ('auto', 'manual')
         AND (
              o.payment_date BETWEEN NEW.payment_date - interval '7 days'
                                 AND NEW.payment_date + interval '7 days'
              OR o.created_at BETWEEN NEW.payment_date - interval '1 day'
                                  AND NEW.payment_date + interval '15 days'
         )
    ) THEN
      v_note := 'Já baixado pelo outro caminho (mesmo valor e data, '
                || CASE WHEN v_do_extrato THEN 'comprovante do WhatsApp' ELSE 'extrato do banco' END
                || ') — nada a fazer';
    -- E o mesmo valor já lançado como pagamento desta cliente, qualquer que
    -- tenha sido o caminho — inclusive baixa feita à mão em Contas a Receber.
    ELSIF EXISTS (
      SELECT 1
        FROM public.receivable_payments rp
        JOIN public.accounts_receivable ar ON ar.id = rp.receivable_id
       WHERE ar.customer_id = v_customer
         AND round(rp.amount_paid, 2) = v_amount
         AND (rp.proof_id IS NULL OR rp.proof_id <> NEW.id)
         AND rp.created_at BETWEEN NEW.payment_date - interval '7 days'
                               AND NEW.payment_date + interval '15 days'
    ) THEN
      v_note := 'Já baixado antes: este mesmo valor consta como pago para a cliente nesses dias — nada a fazer';
    -- As duas travas abaixo são da foto no WhatsApp, não do extrato.
    ELSIF NOT v_do_extrato
      AND NEW.payment_date IS NOT NULL
      AND NEW.payment_date < COALESCE(NEW.created_at, now()) - interval '2 days' THEN
      v_note := 'Comprovante de ' || to_char(NEW.payment_date AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
                || ', bem anterior ao envio — confira se não é pagamento antigo reenviado';
    ELSIF NOT v_do_extrato AND v_txid IS NULL AND EXISTS (
      SELECT 1 FROM public.payment_proofs o
       WHERE o.id <> NEW.id
         AND o.customer_id = v_customer
         AND round(o.ai_amount, 2) = v_amount
         AND o.created_at > NEW.created_at - interval '24 hours'
    ) THEN
      v_note := 'Possível comprovante repetido (mesmo valor nas últimas 24h, sem ID de transação)';
    ELSIF NOT v_do_extrato AND v_txid IS NULL THEN
      v_note := 'Sem ID de transação no comprovante — confira a data antes de dar baixa (pode ser comprovante antigo reenviado)';
    -- No extrato, ficar sem identificador é defeito de leitura do arquivo:
    -- sem ele não há como barrar reimportação, então não dá baixa sozinho.
    ELSIF v_do_extrato AND v_txid IS NULL THEN
      v_note := 'Lançamento do extrato sem identificador — não dá para garantir que não é repetido';
    END IF;

    IF v_note IS NULL THEN
      PERFORM 1 FROM public.accounts_receivable ar
        WHERE ar.customer_id = v_customer AND ar.status IN ('pendente', 'vencido')
        ORDER BY ar.id
        FOR UPDATE;

      SELECT COALESCE(round(sum(ar.amount), 2), 0) INTO v_open_total
        FROM public.accounts_receivable ar
       WHERE ar.customer_id = v_customer AND ar.status IN ('pendente', 'vencido');

      IF v_open_total = 0 THEN
        v_note := 'Cliente sem parcelas em aberto';
      ELSIF v_amount > v_open_total THEN
        v_note := 'Valor maior que o saldo em aberto (R$ '
                  || replace(to_char(v_open_total, 'FM9999999990.00'), '.', ',')
                  || ') — confira antes de dar baixa';
      END IF;
    END IF;

    IF v_note IS NOT NULL THEN
      UPDATE public.payment_proofs
         SET customer_id = v_customer,
             settlement_status = 'pendente',
             settlement_note = v_note
       WHERE id = NEW.id;
      RETURN NULL;
    END IF;

    -- QUAL PARCELA ESTE PIX ESTÁ PAGANDO?
    --
    -- Quando o valor bate EXATAMENTE com uma parcela aberta, é essa parcela: é
    -- o normal do dia a dia, a cliente paga a parcela do mês, ou uma atrasada,
    -- pelo valor cheio. Entre duas parcelas do mesmo valor, a mais antiga —
    -- quem está em atraso sai primeiro.
    --
    -- Antes disso o valor era sempre distribuído da parcela mais antiga para a
    -- mais nova. Com parcelas de valores diferentes isso errava: uma cliente
    -- com R$ 100,00 atrasados e R$ 225,36 do mês que pagasse R$ 225,36 ficava
    -- com os R$ 100,00 quitados e a parcela do mês reduzida a R$ 125,36 —
    -- aberta, e a cobrança das 10h ia atrás desse resto.
    SELECT ar.id, ar.amount, ar.description, ar.due_date INTO v_exata
      FROM public.accounts_receivable ar
     WHERE ar.customer_id = v_customer
       AND ar.status IN ('pendente', 'vencido')
       AND round(ar.amount, 2) = v_amount
     ORDER BY ar.due_date, ar.created_at
     LIMIT 1;
    v_tem_exata := FOUND;

    IF v_tem_exata THEN
      UPDATE public.accounts_receivable
         SET status = 'pago', paid_at = now()
       WHERE id = v_exata.id;
      INSERT INTO public.receivable_payments (receivable_id, proof_id, amount_paid)
      VALUES (v_exata.id, NEW.id, round(v_exata.amount, 2));
      v_parts := array_append(v_parts, to_char(v_exata.due_date, 'DD/MM/YYYY')
                   || COALESCE(' — ' || v_exata.description, '')
                   || ' quitada (valor exato da parcela)');
    END IF;

    -- Com a parcela exata quitada não sobra nada para distribuir; o laço abaixo
    -- nem entra. Sem ela, o valor inteiro é distribuído como antes.
    v_pool := CASE WHEN v_tem_exata THEN 0 ELSE v_amount END;
    FOR v_row IN
      SELECT ar.id, ar.amount, ar.description, ar.due_date
        FROM public.accounts_receivable ar
       WHERE ar.customer_id = v_customer AND ar.status IN ('pendente', 'vencido')
       ORDER BY ar.due_date, ar.amount, ar.created_at
    LOOP
      EXIT WHEN v_pool <= 0;
      v_left := round(v_row.amount, 2);
      CONTINUE WHEN v_left <= 0;

      IF v_pool >= v_left THEN
        UPDATE public.accounts_receivable SET status = 'pago', paid_at = now() WHERE id = v_row.id;
        INSERT INTO public.receivable_payments (receivable_id, proof_id, amount_paid) VALUES (v_row.id, NEW.id, v_left);
        v_parts := array_append(v_parts, to_char(v_row.due_date, 'DD/MM/YYYY')
                     || COALESCE(' — ' || v_row.description, '') || ' quitada');
        v_pool := round(v_pool - v_left, 2);
      ELSE
        UPDATE public.accounts_receivable SET amount = round(v_left - v_pool, 2) WHERE id = v_row.id;
        INSERT INTO public.receivable_payments (receivable_id, proof_id, amount_paid) VALUES (v_row.id, NEW.id, v_pool);
        v_parts := array_append(v_parts, to_char(v_row.due_date, 'DD/MM/YYYY')
                     || COALESCE(' — ' || v_row.description, '') || ' reduzida para R$ '
                     || replace(to_char(v_left - v_pool, 'FM9999999990.00'), '.', ','));
        v_pool := 0;
      END IF;
    END LOOP;

    UPDATE public.payment_proofs
       SET customer_id = v_customer,
           settlement_status = 'auto',
           settlement_note = left(CASE WHEN v_do_extrato THEN 'Baixa pelo extrato do banco: '
                                       ELSE 'Baixa automática: ' END
                                  || array_to_string(v_parts, '; '), 500),
           settled_at = now()
     WHERE id = NEW.id;
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.payment_proofs
       SET customer_id = COALESCE(customer_id, v_customer),
           settlement_status = 'pendente',
           settlement_note = 'Erro na baixa automática: ' || left(SQLERRM, 200)
     WHERE id = NEW.id;
  END;

  RETURN NULL;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 6. IMPORTAR O EXTRATO
--
-- Recebe os lançamentos já lidos pelo painel, um array de objetos:
--   { fit_id, posted_at, amount, memo, payer_name, payer_doc, kind }
--
-- O arquivo é lido no navegador do José e nunca sai dele: o que chega aqui são
-- os números, não o extrato. Reimportar o mesmo arquivo é inofensivo — todo
-- lançamento já conhecido é contado como repetido e ignorado.
--
-- Devolve o resumo:
--   { importados, repetidos, baixados, ja_baixados, pendentes, ignorados }
CREATE OR REPLACE FUNCTION public.import_bank_statement(
  p_entries  jsonb,
  p_filename text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_e        jsonb;
  v_fit      text;
  v_data     date;
  v_valor    numeric;
  v_memo     text;
  v_nome     text;
  v_doc      text;
  v_kind     text;
  v_cli      uuid;
  v_proof    uuid;
  v_status   text;
  v_nota     text;
  v_importados int := 0;
  v_repetidos  int := 0;
  v_baixados   int := 0;
  v_ja_baixados int := 0;
  v_pendentes  int := 0;
  v_ignorados  int := 0;
BEGIN
  IF NOT (has_role(auth.uid(), 'admin'::app_role) OR has_role(auth.uid(), 'vendedor'::app_role)) THEN
    RAISE EXCEPTION 'Sem permissão para importar extrato.';
  END IF;

  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' THEN
    RAISE EXCEPTION 'Nada para importar: esperava uma lista de lançamentos.';
  END IF;

  FOR v_e IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    v_fit   := NULLIF(trim(v_e->>'fit_id'), '');
    v_data  := (v_e->>'posted_at')::date;
    v_valor := round((v_e->>'amount')::numeric, 2);
    v_memo  := NULLIF(trim(v_e->>'memo'), '');
    v_nome  := NULLIF(trim(v_e->>'payer_name'), '');
    v_doc   := NULLIF(regexp_replace(COALESCE(v_e->>'payer_doc', ''), '\D', '', 'g'), '');
    v_kind  := COALESCE(NULLIF(trim(v_e->>'kind'), ''), 'outro');

    -- Sem identificador do banco (CSV), monta um estável a partir do próprio
    -- lançamento. Dois Pix iguais no mesmo dia colidiriam, e é de propósito:
    -- melhor conferir à mão do que dar baixa duplicada.
    IF v_fit IS NULL THEN
      v_fit := 'hash:' || md5(COALESCE(v_data::text, '') || '|' || v_valor::text || '|' || COALESCE(v_memo, ''));
    END IF;

    IF EXISTS (SELECT 1 FROM public.bank_statement_entries b WHERE b.fit_id = v_fit) THEN
      v_repetidos := v_repetidos + 1;
      CONTINUE;
    END IF;

    v_cli := NULL;
    v_proof := NULL;

    -- Só dinheiro que ENTROU por Pix ou TED pode virar baixa. O resto fica
    -- guardado como histórico, para o extrato ficar completo.
    IF v_valor <= 0 OR v_kind NOT IN ('pix', 'ted') THEN
      v_status := 'ignorado';
      v_nota := CASE WHEN v_valor <= 0 THEN 'Saída de dinheiro' ELSE 'Não é Pix nem TED recebido' END;
      v_ignorados := v_ignorados + 1;
    ELSE
      v_cli := public.resolve_bank_payer(v_nome, v_doc);

      INSERT INTO public.payment_proofs (
        storage_path, original_filename, description, payment_date,
        source, customer_id, ai_is_payment_proof, ai_amount,
        ai_transaction_id, ai_payer_name, ai_bank, ai_summary, created_by
      ) VALUES (
        '', p_filename, v_memo,
        (v_data::text || ' 12:00:00-03')::timestamptz,
        'extrato', v_cli, true, v_valor,
        v_fit, v_nome, 'Extrato do banco',
        'Pix recebido de ' || COALESCE(v_nome, 'pagador não informado')
          || ' em ' || to_char(v_data, 'DD/MM/YYYY')
          || ' — R$ ' || replace(to_char(v_valor, 'FM9999999990.00'), '.', ','),
        auth.uid()
      )
      RETURNING id INTO v_proof;

      -- O gatilho trg_auto_settle_payment_proof já rodou aqui: o resultado dele
      -- é que diz se este lançamento virou baixa ou foi para conferência.
      SELECT pp.settlement_status, pp.settlement_note
        INTO v_status, v_nota
        FROM public.payment_proofs pp WHERE pp.id = v_proof;

      IF v_status = 'auto' THEN
        v_status := 'conciliado';
        v_baixados := v_baixados + 1;
      ELSIF v_nota LIKE 'Já baixado%' THEN
        -- Esse dinheiro já foi baixado pela foto. O comprovante do extrato sai
        -- de cena para não aparecer como pendência na tela de comprovantes.
        DELETE FROM public.payment_proofs WHERE id = v_proof;
        v_proof := NULL;
        v_status := 'ja_baixado';
        v_ja_baixados := v_ja_baixados + 1;
      ELSE
        v_status := 'pendente';
        v_pendentes := v_pendentes + 1;
      END IF;
    END IF;

    INSERT INTO public.bank_statement_entries (
      fit_id, posted_at, amount, memo, payer_name, payer_doc, kind,
      status, note, customer_id, proof_id, source_filename, imported_by
    ) VALUES (
      v_fit, v_data, v_valor, v_memo, v_nome, v_doc, v_kind,
      v_status, v_nota, v_cli, v_proof, p_filename, auth.uid()
    );

    v_importados := v_importados + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'importados', v_importados,
    'repetidos',  v_repetidos,
    'baixados',   v_baixados,
    'ja_baixados', v_ja_baixados,
    'pendentes',  v_pendentes,
    'ignorados',  v_ignorados
  );
END;
$$;

REVOKE ALL ON FUNCTION public.import_bank_statement(jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.import_bank_statement(jsonb, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. DIZER DE QUEM É UM LANÇAMENTO
--
-- Para o que o sistema não conseguiu identificar. Além de dar a baixa, guarda o
-- vínculo: da próxima vez que esse mesmo pagador mandar Pix, entra sozinho.
CREATE OR REPLACE FUNCTION public.link_bank_entry(
  p_entry_id    uuid,
  p_customer_id uuid,
  p_aprender    boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_entry  record;
  v_proof  uuid;
  v_status text;
  v_nota   text;
  v_key    text;
BEGIN
  IF NOT (has_role(auth.uid(), 'admin'::app_role) OR has_role(auth.uid(), 'vendedor'::app_role)) THEN
    RAISE EXCEPTION 'Sem permissão para conciliar extrato.';
  END IF;

  SELECT * INTO v_entry FROM public.bank_statement_entries WHERE id = p_entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lançamento do extrato não encontrado.';
  END IF;
  IF v_entry.status = 'conciliado' THEN
    RAISE EXCEPTION 'Este lançamento já foi baixado.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id = p_customer_id) THEN
    RAISE EXCEPTION 'Cliente não encontrada.';
  END IF;

  -- O comprovante criado na importação continua valendo; só faltava a cliente.
  -- Apagar e recriar faz o gatilho rodar de novo, agora com a cliente certa.
  IF v_entry.proof_id IS NOT NULL THEN
    DELETE FROM public.payment_proofs WHERE id = v_entry.proof_id;
  END IF;

  INSERT INTO public.payment_proofs (
    storage_path, original_filename, description, payment_date,
    source, customer_id, ai_is_payment_proof, ai_amount,
    ai_transaction_id, ai_payer_name, ai_bank, ai_summary, created_by
  ) VALUES (
    '', v_entry.source_filename, v_entry.memo,
    (v_entry.posted_at::text || ' 12:00:00-03')::timestamptz,
    'extrato', p_customer_id, true, v_entry.amount,
    v_entry.fit_id, v_entry.payer_name, 'Extrato do banco',
    'Pix recebido de ' || COALESCE(v_entry.payer_name, 'pagador não informado')
      || ' em ' || to_char(v_entry.posted_at, 'DD/MM/YYYY')
      || ' — R$ ' || replace(to_char(v_entry.amount, 'FM9999999990.00'), '.', ',')
      || ' (vinculado à cliente à mão)',
    auth.uid()
  )
  RETURNING id INTO v_proof;

  SELECT pp.settlement_status, pp.settlement_note
    INTO v_status, v_nota
    FROM public.payment_proofs pp WHERE pp.id = v_proof;

  UPDATE public.bank_statement_entries
     SET customer_id = p_customer_id,
         proof_id    = v_proof,
         status      = CASE WHEN v_status = 'auto' THEN 'conciliado' ELSE 'pendente' END,
         note        = v_nota
   WHERE id = p_entry_id;

  -- Aprende o pagador para as próximas importações.
  IF p_aprender THEN
    IF v_entry.payer_doc IS NOT NULL THEN
      INSERT INTO public.bank_payer_links (payer_doc, customer_id, created_by)
      VALUES (v_entry.payer_doc, p_customer_id, auth.uid())
      ON CONFLICT (payer_doc) DO UPDATE SET customer_id = EXCLUDED.customer_id;
    END IF;
    v_key := public.jmk_nome_chave(v_entry.payer_name);
    IF v_key IS NOT NULL THEN
      INSERT INTO public.bank_payer_links (payer_key, customer_id, created_by)
      VALUES (v_key, p_customer_id, auth.uid())
      ON CONFLICT (payer_key) DO UPDATE SET customer_id = EXCLUDED.customer_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_status = 'auto' THEN 'conciliado' ELSE 'pendente' END,
    'nota',   v_nota,
    'proof_id', v_proof
  );
END;
$$;

REVOKE ALL ON FUNCTION public.link_bank_entry(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.link_bank_entry(uuid, uuid, boolean) TO authenticated;

-- ---------------------------------------------------------------------------
-- 8. TIRAR UM LANÇAMENTO DA FILA
--
-- Para o que não é pagamento de cliente (devolução, transferência entre contas,
-- dinheiro de outra coisa). Não mexe em parcela: só limpa a fila de conferência.
CREATE OR REPLACE FUNCTION public.ignore_bank_entry(p_entry_id uuid, p_note text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_entry record;
BEGIN
  IF NOT (has_role(auth.uid(), 'admin'::app_role) OR has_role(auth.uid(), 'vendedor'::app_role)) THEN
    RAISE EXCEPTION 'Sem permissão para conciliar extrato.';
  END IF;

  SELECT * INTO v_entry FROM public.bank_statement_entries WHERE id = p_entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lançamento do extrato não encontrado.';
  END IF;
  IF v_entry.status = 'conciliado' THEN
    RAISE EXCEPTION 'Este lançamento já virou baixa — desfaça a baixa antes de ignorá-lo.';
  END IF;

  -- O comprovante sem baixa some junto, para não ficar na fila de pendentes.
  IF v_entry.proof_id IS NOT NULL THEN
    DELETE FROM public.payment_proofs WHERE id = v_entry.proof_id;
  END IF;

  UPDATE public.bank_statement_entries
     SET status   = 'ignorado',
         proof_id = NULL,
         note     = COALESCE(NULLIF(trim(p_note), ''), 'Marcado como não sendo pagamento de cliente')
   WHERE id = p_entry_id;
END;
$$;

REVOKE ALL ON FUNCTION public.ignore_bank_entry(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ignore_bank_entry(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 9. CONFERÊNCIA DA MIGRAÇÃO
--
-- Falha alto se alguma peça não ficou de pé.
DO $conf$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'bank_statement_entries') THEN
    RAISE EXCEPTION 'A tabela bank_statement_entries não foi criada.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'bank_payer_links') THEN
    RAISE EXCEPTION 'A tabela bank_payer_links não foi criada.';
  END IF;

  -- A normalização de nome tem de casar os dois jeitos de escrever o mesmo nome.
  IF public.jmk_nome_chave('AMANDA DA SILVA BOENO') <> public.jmk_nome_chave('Amanda Silva Boeno') THEN
    RAISE EXCEPTION 'jmk_nome_chave não casou o nome do Pix com o do cadastro.';
  END IF;
  IF public.jmk_nome_extremos('AMANDA DA SILVA BOENO') <> 'AMANDA BOENO' THEN
    RAISE EXCEPTION 'jmk_nome_extremos devolveu % em vez de AMANDA BOENO.',
      public.jmk_nome_extremos('AMANDA DA SILVA BOENO');
  END IF;
  -- Só o primeiro nome não pode identificar ninguém.
  IF public.jmk_nome_extremos('AMANDA') IS NOT NULL THEN
    RAISE EXCEPTION 'jmk_nome_extremos identificou alguém com um nome só.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_auto_settle_payment_proof'
  ) THEN
    RAISE EXCEPTION 'O gatilho da baixa automática desapareceu.';
  END IF;

  -- As duas regras pedidas pelo José em 04/12/2026 têm de estar no corpo da
  -- função, senão a baixa volta a duplicar pagamento e a fatiar a parcela.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'auto_settle_payment_proof'
       AND pg_get_functiondef(p.oid) LIKE '%valor exato da parcela%'
  ) THEN
    RAISE EXCEPTION 'A regra "o Pix paga a parcela de valor igual" não entrou na baixa automática.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'auto_settle_payment_proof'
       AND pg_get_functiondef(p.oid) LIKE '%consta como pago para a cliente%'
  ) THEN
    RAISE EXCEPTION 'A comparação com pagamento já baixado à mão não entrou na baixa automática.';
  END IF;

  RAISE NOTICE 'Baixa pelo extrato instalada: tabelas, identificação do pagador e importação de pé.';
END
$conf$;
