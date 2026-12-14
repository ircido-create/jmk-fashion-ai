-- Corrige o saldo de duas parcelas cujo valor nao foi recalculado apos o estorno
-- de um comprovante lancado na conta errada (pagamento feito por terceiro).
--
-- Contexto: accounts_receivable.amount guarda o SALDO que ainda falta, nao o valor
-- original da parcela. A funcao de estorno devolve o status da parcela para
-- 'vencido'/'pendente', mas nao reconstroi o amount quando a parcela ja tinha
-- recebido pagamentos parciais de outras origens. As duas parcelas abaixo
-- pertencem a um acordo de 8 parcelas de R$ 332,50 e ficaram com saldo trocado:
--   * 05/11/2026 -> mostrava 245,50; ja recebeu 245,50, logo faltam 87,00
--   * 05/12/2026 -> mostrava  38,50; ja recebeu  85,50, logo faltam 247,00
-- Conferencia do acordo: 8 x 332,50 = 2.660,00; pago ate agora 1.915,00;
-- saldo correto 745,00 = 87,00 + 247,00 + 78,50 + 332,50.
--
-- Os UPDATEs sao condicionados ao valor errado, entao reaplicar a migracao
-- nao altera nada.

UPDATE public.accounts_receivable
   SET amount = 87.00
 WHERE id = 'b1974bcc-c1d2-4ed4-a12a-275f2bf32f1a'::uuid
   AND amount = 245.50;

UPDATE public.accounts_receivable
   SET amount = 247.00
 WHERE id = '15ebabb7-8d41-4ed4-8025-fdb64590b2ad'::uuid
   AND amount = 38.50;

-- Confere o resultado: as duas parcelas tem que terminar com o saldo correto.
DO $$
DECLARE
  v_a numeric;
  v_b numeric;
BEGIN
  SELECT amount INTO v_a FROM public.accounts_receivable
   WHERE id = 'b1974bcc-c1d2-4ed4-a12a-275f2bf32f1a'::uuid;
  SELECT amount INTO v_b FROM public.accounts_receivable
   WHERE id = '15ebabb7-8d41-4ed4-8025-fdb64590b2ad'::uuid;

  IF v_a IS DISTINCT FROM 87.00 OR v_b IS DISTINCT FROM 247.00 THEN
    RAISE EXCEPTION 'saldo nao ficou como esperado: % e %', v_a, v_b;
  END IF;

  RAISE NOTICE 'saldos corrigidos: 87.00 e 247.00';
END $$;
