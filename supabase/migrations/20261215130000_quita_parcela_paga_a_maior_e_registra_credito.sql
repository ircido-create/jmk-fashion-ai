-- Quita uma parcela que recebeu MAIS do que o seu saldo e mesmo assim ficou
-- como 'vencido', e registra no cadastro da cliente o valor pago a maior.
--
-- Contexto: tres titulos da mesma cliente foram baixados no mesmo instante
-- (16/07/2026 23:53), somando 300,00 para uma divida de 290,00:
--   pedido 6421, parcela de  90,00 -> recebeu  90,00 -> quitada (ok)
--   pedido 6482, parcela de 110,00 -> recebeu 110,00 -> quitada (ok)
--   pedido 6482, parcela de  90,00 -> recebeu 100,00 -> ficou 'vencido' (erro)
-- O pedido 6482 foi de 200,00 (110,00 + 90,00), confirmado pelo dono da loja.
-- A terceira parcela esta paga e os 10,00 restantes sao credito da cliente.
--
-- O credito fica como observacao no cadastro, e NAO como abatimento em parcela,
-- para que os carnes em aberto continuem fechando com o total das vendas.
--
-- Os UPDATEs sao condicionados ao estado errado, entao reaplicar nao altera nada.

UPDATE public.accounts_receivable ar
   SET status  = 'pago',
       paid_at = COALESCE(
                   ar.paid_at,
                   (SELECT max(rp.created_at)
                      FROM public.receivable_payments rp
                     WHERE rp.receivable_id = ar.id)
                 )
 WHERE ar.id     = '1b83b94f-ed58-4698-a47f-ad50cf4019ea'::uuid
   AND ar.amount = 90.00
   AND ar.status = 'vencido';

UPDATE public.customers c
   SET notes = 'Credito de R$ 10,00 a favor da cliente: em 16/07/2026 pagou R$ 300,00 para uma divida de R$ 290,00 (pedidos 6421 e 6482). Abater em um proximo pagamento.'
 WHERE c.id = '0ef4c730-a705-4a15-a369-af6d08f365fc'::uuid
   AND coalesce(c.notes, '') = '';

-- Confere o resultado.
DO $$
DECLARE
  v_status  text;
  v_paid_at timestamptz;
  v_notes   text;
BEGIN
  SELECT status::text, paid_at
    INTO v_status, v_paid_at
    FROM public.accounts_receivable
   WHERE id = '1b83b94f-ed58-4698-a47f-ad50cf4019ea'::uuid;

  SELECT coalesce(notes, '') INTO v_notes
    FROM public.customers
   WHERE id = '0ef4c730-a705-4a15-a369-af6d08f365fc'::uuid;

  IF v_status IS DISTINCT FROM 'pago' THEN
    RAISE EXCEPTION 'parcela nao ficou quitada: status=%', v_status;
  END IF;

  IF v_paid_at IS NULL THEN
    RAISE EXCEPTION 'parcela ficou sem data de pagamento';
  END IF;

  IF position('Credito de R$ 10,00' in v_notes) = 0 THEN
    RAISE EXCEPTION 'credito nao foi registrado no cadastro';
  END IF;

  RAISE NOTICE 'parcela quitada em % e credito registrado', v_paid_at;
END $$;
