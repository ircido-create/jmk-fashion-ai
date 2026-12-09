-- EXTRATO: RECONHECER O NOME QUE O BANCO CORTOU
--
-- POR QUE. O Santander entrega o nome do pagador cortado em 25 caracteres.
-- "ALGUEM DE SOUSA BRITO TOMAZ" chega como "ALGUEM DE SOUSA BRITO TOMA", sem a
-- última letra. Nenhuma das comparações de resolve_bank_payer casa com isso: a
-- chave de nome exige os mesmos tokens, e o token cortado não é o mesmo token.
-- O lançamento cai na fila pedindo vínculo manual, mesmo quando a cliente está
-- cadastrada com o nome inteiro.
--
-- O QUE MUDA. Entra um último critério, depois de todos os outros: se o nome
-- que veio do extrato for o COMEÇO EXATO do nome de uma cliente — e de uma só —
-- o lançamento é dela.
--
-- POR QUE ISSO É SEGURO. O critério só roda depois que os anteriores não
-- decidiram, e tem três travas:
--
--   1. pelo menos 3 palavras no nome do extrato. "ALGUEM SILVA" é começo do
--      nome de meia loja;
--   2. pelo menos 18 caracteres. Um nome curto nunca é cortado pelo banco, e
--      casar por começo num nome curto é coincidência, não truncamento;
--   3. uma cliente só. Se o começo serve para duas, não escolhe nenhuma — vai
--      para a fila, como já ia antes.
--
-- Continua valendo o que esta máquina sempre fez: na dúvida, não dá baixa.

-- ---------------------------------------------------------------------------
-- 1. O NOME NA ORDEM EM QUE FOI ESCRITO
--
-- jmk_nome_chave ordena os tokens em ordem alfabética de propósito, para que
-- "ALGUEM SILVA BOENO" e "ALGUEM BOENO SILVA" virem a mesma chave. Para
-- comparar começo de nome isso não serve: começo depende da ordem.
--
-- Esta função faz a mesma limpeza (acento, pontuação, preposição, inicial
-- solta) mas preserva a ordem original. WITH ORDINALITY + ORDER BY garante
-- isso de forma explícita, sem depender do acaso da execução.
CREATE OR REPLACE FUNCTION public.jmk_nome_corrido(p_nome text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT NULLIF(
    array_to_string(
      ARRAY(
        SELECT u.t
          FROM unnest(string_to_array(
                 regexp_replace(
                   upper(translate(COALESCE(p_nome, ''),
                     'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäéèêëíìîïóòôõöúùûüçñ',
                     'AAAAAEEEEIIIIOOOOOUUUUCNAAAAAEEEEIIIIOOOOOUUUUCN')),
                   '[^A-Z ]', ' ', 'g'),
                 ' ')) WITH ORDINALITY AS u(t, ord)
         WHERE length(u.t) > 1
           AND u.t NOT IN ('DA','DE','DO','DAS','DOS','E','DI','DU')
         ORDER BY u.ord
      ), ' '), '');
$$;

COMMENT ON FUNCTION public.jmk_nome_corrido(text) IS
  'Nome limpo (sem acento, pontuação, preposição ou inicial solta) na ordem em que foi escrito. Serve para comparar começo de nome; para comparar identidade use jmk_nome_chave.';

-- ---------------------------------------------------------------------------
-- 2. DE QUEM É ESTE PIX — agora com o nome cortado
--
-- Igual à versão de 20261204093000, com o critério (f) no fim. A ordem dos
-- critérios é a ordem da confiança: documento, vínculo já confirmado, nome
-- completo, extremos do nome, e só então começo de nome.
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
  v_cor  text := public.jmk_nome_corrido(p_payer_name);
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
  --     ("ALGUEM S"), e o primeiro nome sozinho nao identifica cliente nenhuma.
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

  -- (f) Nome cortado pelo banco: o que veio no extrato é o começo exato do
  --     nome de uma cliente, e de uma só.
  --
  --     v_cor só contém letras A-Z e espaço (a limpeza tira o resto), então
  --     não existe '%' nem '_' para o LIKE interpretar como curinga.
  IF v_cor IS NOT NULL
     AND length(v_cor) >= 18
     AND coalesce(array_length(string_to_array(v_cor, ' '), 1), 0) >= 3 THEN
    SELECT count(*), (array_agg(c.id))[1] INTO v_qtd, v_id
      FROM public.customers c
     WHERE public.jmk_nome_corrido(c.name) LIKE v_cor || '%'
        OR public.jmk_nome_corrido(c.nickname) LIKE v_cor || '%';
    IF v_qtd = 1 THEN RETURN v_id; END IF;
  END IF;

  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. CONFERÊNCIA
--
-- Roda junto com a migração e derruba tudo se algo não estiver de pé. Os nomes
-- abaixo são inventados: este repositório é público e nome de cliente não entra
-- nele.
DO $conf$
DECLARE
  v_cortado text;
  v_inteiro text;
  v_corpo   text;
BEGIN
  -- A ordem das palavras é preservada.
  IF public.jmk_nome_corrido('Fulana de Tal Oliveira') <> 'FULANA TAL OLIVEIRA' THEN
    RAISE EXCEPTION 'jmk_nome_corrido nao preservou a ordem: %',
      public.jmk_nome_corrido('Fulana de Tal Oliveira');
  END IF;

  -- Acento e pontuação saem; a chave alfabética continua diferente dela.
  IF public.jmk_nome_corrido('Antônia  Céu-da Silva') <> 'ANTONIA CEU SILVA' THEN
    RAISE EXCEPTION 'jmk_nome_corrido errou a limpeza: %',
      public.jmk_nome_corrido('Antônia  Céu-da Silva');
  END IF;

  -- O caso que motivou a migração: o nome cortado é começo do nome inteiro.
  v_cortado := public.jmk_nome_corrido('FULANA DE TAL OLIVEIR');
  v_inteiro := public.jmk_nome_corrido('Fulana de Tal Oliveira');
  IF v_inteiro NOT LIKE v_cortado || '%' THEN
    RAISE EXCEPTION 'nome cortado (%) deixou de ser comeco do inteiro (%)', v_cortado, v_inteiro;
  END IF;

  -- As travas: nome curto e nome de duas palavras não podem passar.
  IF length(public.jmk_nome_corrido('Ana Lima Sa')) >= 18 THEN
    RAISE EXCEPTION 'nome curto passaria na trava de 18 caracteres';
  END IF;
  IF array_length(string_to_array(public.jmk_nome_corrido('Fulana Oliveira Albuquerque Silva Sousa'), ' '), 1) < 3 THEN
    RAISE EXCEPTION 'contagem de palavras do nome corrido esta errada';
  END IF;

  -- O critério novo está mesmo no corpo gravado de resolve_bank_payer.
  SELECT pg_get_functiondef(p.oid) INTO v_corpo
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'resolve_bank_payer';
  IF v_corpo IS NULL OR v_corpo NOT LIKE '%jmk_nome_corrido(c.name) LIKE%' THEN
    RAISE EXCEPTION 'resolve_bank_payer foi gravada sem o criterio do nome cortado';
  END IF;

  RAISE NOTICE 'OK: extrato passa a reconhecer nome cortado pelo banco';
END
$conf$;
