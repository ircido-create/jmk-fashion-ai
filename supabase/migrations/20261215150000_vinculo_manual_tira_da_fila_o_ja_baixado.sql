-- O vínculo manual do extrato passa a tirar da fila o que já foi baixado
--
-- O QUE ACONTECIA
--
-- Ao dizer de quem era um lançamento, a tela mostrava, em vermelho:
--
--   "Vinculado, mas sem baixa
--    Já baixado pelo outro caminho (mesmo valor e data, comprovante do
--    WhatsApp) — nada a fazer"
--
-- E o lançamento CONTINUAVA na fila de conferência, pedindo a mesma decisão
-- toda vez. Não havia o que fazer com ele: o dinheiro entrou e a parcela já
-- tinha sido baixada pela foto do comprovante.
--
-- POR QUE
--
-- A importação (import_bank_statement) já trata esse caso: quando a nota do
-- gatilho começa com 'Já baixado', ela apaga o comprovante do extrato (para
-- não virar pendência na tela de comprovantes), marca o lançamento como
-- 'ja_baixado' e ele sai da fila, que só mostra status 'pendente'.
--
-- O vínculo manual (link_bank_entry) nunca recebeu esse tratamento: fazia
--
--   status = CASE WHEN v_status = 'auto' THEN 'conciliado' ELSE 'pendente' END
--
-- ou seja, TUDO que não virasse baixa automática voltava para 'pendente',
-- inclusive o que já estava baixado e não tinha mais nada a resolver.
--
-- O QUE MUDA
--
-- A função abaixo é a mesma de 20261204210000, com um unico trecho novo: o
-- mesmo desfecho 'ja_baixado' da importação. O aprendizado do pagador continua
-- acontecendo — o vínculo cliente/pagador é correto e serve para as próximas
-- importações, mesmo quando este lançamento não gera baixa.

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
  v_entry     record;
  v_proof     uuid;
  v_status    text;
  v_nota      text;
  v_key       text;
  v_resultado text;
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

  -- TRECHO NOVO: mesmo desfecho da importação para o dinheiro que já foi
  -- baixado pela foto do comprovante. O comprovante do extrato sai de cena
  -- (senão vira pendência na tela de comprovantes) e o lançamento deixa a
  -- fila: não há decisão nenhuma a tomar sobre ele.
  IF v_status = 'auto' THEN
    v_resultado := 'conciliado';
  ELSIF v_nota LIKE 'Já baixado%' THEN
    DELETE FROM public.payment_proofs WHERE id = v_proof;
    v_proof     := NULL;
    v_resultado := 'ja_baixado';
  ELSE
    v_resultado := 'pendente';
  END IF;

  UPDATE public.bank_statement_entries
     SET customer_id = p_customer_id,
         proof_id    = v_proof,
         status      = v_resultado,
         note        = v_nota
   WHERE id = p_entry_id;

  -- Aprende o pagador para as próximas importações.
  -- O "WHERE ... IS NOT NULL" repete a condição do índice parcial; sem ele o
  -- Postgres não acha o índice e recusa o comando.
  IF p_aprender THEN
    IF v_entry.payer_doc IS NOT NULL THEN
      INSERT INTO public.bank_payer_links (payer_doc, customer_id, created_by)
      VALUES (v_entry.payer_doc, p_customer_id, auth.uid())
      ON CONFLICT (payer_doc) WHERE payer_doc IS NOT NULL
      DO UPDATE SET customer_id = EXCLUDED.customer_id;
    END IF;
    v_key := public.jmk_nome_chave(v_entry.payer_name);
    IF v_key IS NOT NULL THEN
      INSERT INTO public.bank_payer_links (payer_key, customer_id, created_by)
      VALUES (v_key, p_customer_id, auth.uid())
      ON CONFLICT (payer_key) WHERE payer_key IS NOT NULL
      DO UPDATE SET customer_id = EXCLUDED.customer_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'status',   v_resultado,
    'nota',     v_nota,
    'proof_id', v_proof
  );
END;
$$;

REVOKE ALL ON FUNCTION public.link_bank_entry(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.link_bank_entry(uuid, uuid, boolean) TO authenticated;

-- Tira da fila o que já está nesse estado desde antes da correção: lançamento
-- em 'pendente' cuja nota diz que o dinheiro já foi baixado pelo outro caminho.
UPDATE public.bank_statement_entries
   SET status = 'ja_baixado'
 WHERE status = 'pendente'
   AND note LIKE 'Já baixado%';

-- Conferência.
DO $conf$
DECLARE
  v_corpo    text;
  v_na_fila  int;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_corpo
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'link_bank_entry';

  IF v_corpo IS NULL THEN
    RAISE EXCEPTION 'A função link_bank_entry não existe.';
  END IF;
  IF v_corpo NOT LIKE '%v_resultado := ''ja_baixado''%' THEN
    RAISE EXCEPTION 'O vínculo manual continua sem o desfecho ja_baixado.';
  END IF;
  IF v_corpo NOT LIKE '%ON CONFLICT (payer_doc) WHERE payer_doc IS NOT NULL%'
     OR v_corpo NOT LIKE '%ON CONFLICT (payer_key) WHERE payer_key IS NOT NULL%' THEN
    RAISE EXCEPTION 'A correção dos ON CONFLICT se perdeu nesta versão.';
  END IF;

  SELECT count(*) INTO v_na_fila
    FROM public.bank_statement_entries
   WHERE status = 'pendente' AND note LIKE 'Já baixado%';

  IF v_na_fila > 0 THEN
    RAISE EXCEPTION 'Ainda ha % lancamento(s) "ja baixado" na fila', v_na_fila;
  END IF;

  RAISE NOTICE 'OK: o vinculo manual tira da fila o que ja foi baixado pelo outro caminho.';
END;
$conf$;
