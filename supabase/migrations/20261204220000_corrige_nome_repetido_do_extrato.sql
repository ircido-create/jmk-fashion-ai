-- Corrige o nome do pagador já gravado com o primeiro nome repetido
--
-- O QUE ACONTECEU
--
-- O extrato do Itaú escreve o nome duas vezes: abreviado num campo de ~7
-- caracteres grudado na data, e depois por extenso, seguido do CPF:
--
--   PIX RECEBIDO MARIA I02/12 MARIA INEIDE DE SOUSA BARROS 000.000.000-00
--
-- Até o commit 6f9661e a leitura do arquivo juntava os dois pedaços, e o nome
-- foi gravado como "MARIA MARIA INEIDE DE SOUSA BARROS" (a inicial solta era
-- descartada). A leitura já foi corrigida, mas o que foi importado antes
-- continua errado no banco, e reimportar o extrato não adianta: o lançamento
-- é reconhecido como repetido e pulado.
--
-- O QUE ESTA MIGRAÇÃO FAZ
--
-- Recalcula o nome a partir da descrição original (memo), pegando só o que
-- vem depois da data, sem CPF e sem números. E só troca quando o nome gravado
-- TERMINA com o nome recalculado, isto é, quando o defeito foi exatamente
-- "pedaço abreviado + nome de verdade". Qualquer outro caso fica como está.
--
--   1. payment_proofs ligados: ai_payer_name, ai_summary e settlement_note
--      (é dessa nota que sai o aviso "Pagador não identificado no extrato");
--   2. bank_payer_links: vínculo aprendido pela chave do nome errado passa
--      para a chave do nome certo (o vínculo pelo CPF não depende do nome);
--   3. bank_statement_entries: payer_name e a nota.
--
-- O lançamento é atualizado por último porque os passos 1 e 2 precisam do
-- nome antigo para achar o que trocar.
--
-- Não dá baixa em nada e não mexe em parcela. Lançamento pendente continua
-- pendente: com o nome certo, a cliente aparece na busca da tela e é um clique.
--
-- Pode rodar mais de uma vez: na segunda não sobra nada para corrigir.

-- ---------------------------------------------------------------------------
-- Mesma regra de src/lib/bankStatement.ts (nomeDepoisDaData + limpeza).
-- Devolve o nome certo SÓ quando o gravado é "abreviação + esse nome";
-- em qualquer outro caso devolve NULL e nada muda.
CREATE OR REPLACE FUNCTION public.jmk_extrato_nome_corrigido(p_memo text, p_nome_gravado text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  WITH n AS (
    SELECT NULLIF(
      upper(btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
        COALESCE(substring(p_memo FROM '\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?(.*)$'), ''),
        '[\d*]{2,3}[.\s][\d*]{3}[.\s][\d*]{3}[-\s]?[\d*]{2}', ' ', 'g'),  -- CPF
        '\d+', ' ', 'g'),                                                 -- números
        '[^[:alpha:] ]', ' ', 'g'),                                       -- pontuação
        '\s+', ' ', 'g'))),
      '') AS novo
  )
  SELECT CASE
           WHEN n.novo IS NULL THEN NULL
           WHEN length(replace(n.novo, ' ', '')) < 3 THEN NULL
           WHEN p_nome_gravado IS NULL OR p_nome_gravado = n.novo THEN NULL
           WHEN p_nome_gravado LIKE '% ' || n.novo THEN n.novo
           ELSE NULL
         END
    FROM n;
$$;

-- ---------------------------------------------------------------------------
-- 1. O comprovante que o lançamento gerou.
UPDATE public.payment_proofs pp
   SET ai_payer_name   = x.novo,
       ai_summary      = replace(pp.ai_summary, x.velho, x.novo),
       settlement_note = replace(pp.settlement_note, x.velho, x.novo)
  FROM (
    SELECT b.proof_id,
           b.payer_name AS velho,
           public.jmk_extrato_nome_corrigido(b.memo, b.payer_name) AS novo
      FROM public.bank_statement_entries b
     WHERE b.proof_id IS NOT NULL
  ) x
 WHERE pp.id = x.proof_id
   AND x.novo IS NOT NULL
   AND pp.ai_payer_name = x.velho;

-- 2. O aprendizado pelo nome. Só move o vínculo da MESMA cliente, e só se a
--    chave certa ainda não existir (se existir, ela já manda; a errada fica
--    inofensiva, porque nenhum nome bem lido gera a chave com nome repetido).
UPDATE public.bank_payer_links l
   SET payer_key = c.chave_nova
  FROM (
    SELECT DISTINCT ON (public.jmk_nome_chave(b.payer_name))
           public.jmk_nome_chave(b.payer_name) AS chave_velha,
           public.jmk_nome_chave(public.jmk_extrato_nome_corrigido(b.memo, b.payer_name)) AS chave_nova,
           b.customer_id
      FROM public.bank_statement_entries b
     WHERE b.customer_id IS NOT NULL
       AND public.jmk_extrato_nome_corrigido(b.memo, b.payer_name) IS NOT NULL
  ) c
 WHERE l.payer_key = c.chave_velha
   AND l.customer_id = c.customer_id
   AND c.chave_nova IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM public.bank_payer_links o WHERE o.payer_key = c.chave_nova
   );

-- 3. O lançamento do extrato.
UPDATE public.bank_statement_entries b
   SET payer_name = x.novo,
       note       = replace(b.note, b.payer_name, x.novo)
  FROM (
    SELECT id, public.jmk_extrato_nome_corrigido(memo, payer_name) AS novo
      FROM public.bank_statement_entries
  ) x
 WHERE b.id = x.id
   AND x.novo IS NOT NULL;

-- ---------------------------------------------------------------------------
-- CONFERÊNCIA (nomes fictícios, no formato do banco)
DO $conf$
DECLARE
  v text;
BEGIN
  v := public.jmk_extrato_nome_corrigido(
         'PIX RECEBIDO MARTA I02/12 MARTA IOLANDA DE SOUZA BRITO 111.222.333-44',
         'MARTA MARTA IOLANDA DE SOUZA BRITO');
  IF v IS DISTINCT FROM 'MARTA IOLANDA DE SOUZA BRITO' THEN
    RAISE EXCEPTION 'Inicial abreviada: veio %', v;
  END IF;

  v := public.jmk_extrato_nome_corrigido(
         'PIX RECEBIDO FABRICI02/12 FABRICIANA ROSA DA SILVA 333.444.555-66',
         'FABRICI FABRICIANA ROSA DA SILVA');
  IF v IS DISTINCT FROM 'FABRICIANA ROSA DA SILVA' THEN
    RAISE EXCEPTION 'Nome cortado no meio: veio %', v;
  END IF;

  v := public.jmk_extrato_nome_corrigido(
         'PIX RECEBIDO IVAN NA01/12 IVAN NATANAEL DA SILVA ALVES 444.555.666-77',
         'IVAN NA IVAN NATANAEL DA SILVA ALVES');
  IF v IS DISTINCT FROM 'IVAN NATANAEL DA SILVA ALVES' THEN
    RAISE EXCEPTION 'Duas letras coladas: veio %', v;
  END IF;

  -- Já corrigido: não mexe de novo.
  IF public.jmk_extrato_nome_corrigido(
       'PIX RECEBIDO IVAN NA01/12 IVAN NATANAEL DA SILVA ALVES 444.555.666-77',
       'IVAN NATANAEL DA SILVA ALVES') IS NOT NULL THEN
    RAISE EXCEPTION 'Nome já certo não deveria ser trocado.';
  END IF;

  -- Extrato com a data no fim: não sobra nome depois dela, nada é trocado.
  IF public.jmk_extrato_nome_corrigido(
       'PIX TRANSF AMANDA DA SILVA BOENO 24/11', 'AMANDA DA SILVA BOENO') IS NOT NULL THEN
    RAISE EXCEPTION 'Extrato com data no fim deveria ficar como está.';
  END IF;

  -- Nome gravado que não é "abreviação + nome": não arrisca.
  IF public.jmk_extrato_nome_corrigido(
       'PIX RECEBIDO ANA02/12 ANA PAULA REIS 555.666.777-88', 'JOANA PAULA REIS') IS NOT NULL THEN
    RAISE EXCEPTION 'Trocou um nome que não tinha o defeito.';
  END IF;
END
$conf$;

-- ---------------------------------------------------------------------------
-- A fila de conferência depois da correção, e de quem o sistema acha que é
-- cada lançamento agora (cliente_pelo_sistema vazia = segue para a tela).
SELECT b.posted_at,
       b.amount,
       b.payer_name AS pagador,
       b.note,
       c.name       AS cliente_pelo_sistema
  FROM public.bank_statement_entries b
  LEFT JOIN public.customers c
         ON c.id = COALESCE(b.customer_id, public.resolve_bank_payer(b.payer_name, b.payer_doc))
 WHERE b.status = 'pendente'
 ORDER BY b.posted_at DESC, b.amount DESC;
