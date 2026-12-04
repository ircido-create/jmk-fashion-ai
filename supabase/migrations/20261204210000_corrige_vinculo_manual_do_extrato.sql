-- Corrige o vínculo manual de um lançamento do extrato
--
-- O QUE QUEBROU
--
-- Ao dizer de quem era um lançamento, a tela devolvia:
--
--   "there is no unique or exclusion constraint matching the ON CONFLICT
--    specification"
--
-- Os dois índices que garantem um vínculo por pagador são PARCIAIS:
--
--   CREATE UNIQUE INDEX bank_payer_links_doc_uq
--     ON bank_payer_links (payer_doc) WHERE payer_doc IS NOT NULL;
--
-- Num índice parcial o Postgres só casa o ON CONFLICT quando a mesma condição
-- do índice aparece no comando. "ON CONFLICT (payer_doc)" sozinho não basta:
-- é preciso "ON CONFLICT (payer_doc) WHERE payer_doc IS NOT NULL". Sem isso o
-- banco não reconhece o índice e recusa o comando inteiro.
--
-- Como link_bank_entry é uma função, tudo roda numa transação só: o erro no
-- aprendizado do pagador derrubava junto a baixa que já tinha sido feita acima.
-- Ou seja, nada era gravado pela metade — mas nada era gravado, ponto.
--
-- A função abaixo é a mesma de 20261204093000, com os dois ON CONFLICT
-- completados. Nenhum outro comportamento muda.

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
  -- O "WHERE ... IS NOT NULL" repete a condição do índice parcial; sem ele o
  -- Postgres não acha o índice e recusa o comando (era o defeito original).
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
    'status', CASE WHEN v_status = 'auto' THEN 'conciliado' ELSE 'pendente' END,
    'nota',   v_nota,
    'proof_id', v_proof
  );
END;
$$;

REVOKE ALL ON FUNCTION public.link_bank_entry(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.link_bank_entry(uuid, uuid, boolean) TO authenticated;

-- Conferência: a correção precisa estar no corpo que acabou de ser gravado.
DO $conf$
DECLARE
  v_corpo text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_corpo
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'link_bank_entry';

  IF v_corpo IS NULL THEN
    RAISE EXCEPTION 'A função link_bank_entry não existe.';
  END IF;
  IF v_corpo NOT LIKE '%ON CONFLICT (payer_doc) WHERE payer_doc IS NOT NULL%' THEN
    RAISE EXCEPTION 'O ON CONFLICT do documento continua sem a condição do índice parcial.';
  END IF;
  IF v_corpo NOT LIKE '%ON CONFLICT (payer_key) WHERE payer_key IS NOT NULL%' THEN
    RAISE EXCEPTION 'O ON CONFLICT do nome continua sem a condição do índice parcial.';
  END IF;

  RAISE NOTICE 'OK: link_bank_entry corrigida (os dois ON CONFLICT casam com os índices parciais).';
END;
$conf$;
