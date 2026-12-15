-- Corrige uma parcela cujo saldo recebeu o valor da parcela de OUTRO carne da
-- mesma cliente, baixada no mesmo instante.
--
-- Contexto: a cliente mantem dois carnes ao mesmo tempo (um de 10 x 126,00 e
-- outro de 6 x 45,00) e paga os dois juntos. Na baixa de 12/12/2026 13:08 as
-- duas parcelas foram quitadas no mesmo segundo. A parcela de 45,00 recebeu o
-- pagamento certo de 45,00, mas o seu amount foi sobrescrito com 126,00 (o
-- valor da parcela do outro carne) e ela continuou como 'vencido'.
--
-- Conferencia dos dois carnes depois da correcao:
--   carne A: 10 x 126,00 = 1.260,00 -> 9 pagas (1.134,00) + 1 aberta (126,00)
--   carne B:  6 x  45,00 =   270,00 -> 5 pagas (  225,00) + 1 aberta ( 45,00)
-- Saldo correto da cliente: 171,00 (a tela mostrava 297,00).
--
-- O UPDATE e condicionado ao estado errado, entao reaplicar nao altera nada.

UPDATE public.accounts_receivable ar
   SET amount  = 45.00,
       status  = 'pago',
       paid_at = COALESCE(
                   ar.paid_at,
                   (SELECT max(rp.created_at)
                      FROM public.receivable_payments rp
                     WHERE rp.receivable_id = ar.id)
                 )
 WHERE ar.id     = 'c009c757-fbef-44b1-a1e4-abbf7e7298ae'::uuid
   AND ar.amount = 126.00
   AND ar.status = 'vencido';

-- Confere o resultado.
DO $$
DECLARE
  v_amount  numeric;
  v_status  text;
  v_paid_at timestamptz;
BEGIN
  SELECT amount, status::text, paid_at
    INTO v_amount, v_status, v_paid_at
    FROM public.accounts_receivable
   WHERE id = 'c009c757-fbef-44b1-a1e4-abbf7e7298ae'::uuid;

  IF v_amount IS DISTINCT FROM 45.00 OR v_status IS DISTINCT FROM 'pago' THEN
    RAISE EXCEPTION 'parcela nao ficou como esperado: amount=% status=%', v_amount, v_status;
  END IF;

  IF v_paid_at IS NULL THEN
    RAISE EXCEPTION 'parcela ficou sem data de pagamento';
  END IF;

  RAISE NOTICE 'parcela corrigida: 45.00 / pago / %', v_paid_at;
END $$;
