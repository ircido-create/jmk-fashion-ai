-- Desfaz uma baixa em duplicidade: o Pix de entrada de um acordo foi conciliado
-- pelo extrato e lancado DE NOVO como pagamento da 1a parcela desse acordo.
--
-- Contexto: no acordo, a divida anterior (1.740,00) foi somada a uma compra
-- nova de 660,00, dando 2.400,00. A cliente pagou 360,00 por Pix no ato e os
-- 300,00 restantes da compra entraram no carne. O parcelamento ficou entao em
-- 1.740,00 + 300,00 = 2.040,00, em 5 x 408,00 — ou seja, o Pix de 360,00 JA
-- estava descontado. Tres dias depois a conciliacao do extrato pegou o mesmo
-- Pix e baixou 360,00 na parcela 1/5, derrubando o saldo dela de 408,00 para
-- 48,00. So existe um Pix de 360,00 dessa cliente no extrato.
--
-- A entrada do extrato NAO e apagada: ela passa a 'ja_baixado', que e o estado
-- proprio para lancamento real que nao deve gerar baixa, para que a conciliacao
-- nao volte a oferecer esse Pix.

-- 1. remove a baixa duplicada
DELETE FROM public.receivable_payments
 WHERE id = '8eabc5b8-2971-48a1-aa72-3d2db219ff7e'::uuid
   AND amount_paid = 360.00;

-- 2. devolve o saldo da parcela
UPDATE public.accounts_receivable
   SET amount = 408.00
 WHERE id = '28977a03-91f3-40bf-ae28-c8ad7749db0c'::uuid
   AND amount = 48.00;

-- 3. marca o lancamento do extrato como ja contabilizado
UPDATE public.bank_statement_entries
   SET status   = 'ja_baixado',
       proof_id = NULL,
       note     = 'Entrada do acordo de 01/12/2026, ja descontada no parcelamento. Nao gerar baixa.'
 WHERE id = 'fd9513b6-4595-4161-906c-8277037ecec6'::uuid;

-- 4. remove o comprovante que so existia para essa baixa
DELETE FROM public.payment_proofs
 WHERE id = 'e3ce8bd1-7e11-4a48-a389-f2c9afd08941'::uuid
   AND NOT EXISTS (SELECT 1 FROM public.receivable_payments rp
                    WHERE rp.proof_id = 'e3ce8bd1-7e11-4a48-a389-f2c9afd08941'::uuid);

-- Confere o resultado.
DO $$
DECLARE
  v_amount numeric;
  v_baixas int;
  v_status text;
  v_proof  int;
BEGIN
  SELECT amount INTO v_amount FROM public.accounts_receivable
   WHERE id = '28977a03-91f3-40bf-ae28-c8ad7749db0c'::uuid;

  SELECT count(*) INTO v_baixas FROM public.receivable_payments
   WHERE receivable_id = '28977a03-91f3-40bf-ae28-c8ad7749db0c'::uuid;

  SELECT status INTO v_status FROM public.bank_statement_entries
   WHERE id = 'fd9513b6-4595-4161-906c-8277037ecec6'::uuid;

  SELECT count(*) INTO v_proof FROM public.payment_proofs
   WHERE id = 'e3ce8bd1-7e11-4a48-a389-f2c9afd08941'::uuid;

  IF v_amount IS DISTINCT FROM 408.00 THEN
    RAISE EXCEPTION 'saldo da parcela nao voltou para 408,00: %', v_amount;
  END IF;
  IF v_baixas <> 0 THEN
    RAISE EXCEPTION 'a parcela ainda tem % baixa(s)', v_baixas;
  END IF;
  IF v_status IS DISTINCT FROM 'ja_baixado' THEN
    RAISE EXCEPTION 'lancamento do extrato ficou como %', v_status;
  END IF;
  IF v_proof <> 0 THEN
    RAISE EXCEPTION 'o comprovante duplicado nao foi removido';
  END IF;

  RAISE NOTICE 'baixa duplicada desfeita; parcela de volta a 408,00';
END $$;
