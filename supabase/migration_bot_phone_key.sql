-- Bot: UNIFICA conversas do mesmo cliente que chegam com e sem o 9º dígito do
-- celular. O JID do WhatsApp varia por região/contato (às vezes 8 dígitos, às
-- vezes 9), criando DUAS linhas em bot_conversations para a mesma pessoa — e aí
-- uma pausa/atendimento humano marcado num formato não valia no outro.
--
-- Chave canônica (phone_key) = DDD + 8 dígitos: remove o DDI 55 e o 9 do
-- celular. "5567999952256", "67999952256" e "6799952256" convergem.
--
-- Rodar UMA vez no SQL editor do Supabase. Idempotente (pode rodar de novo).

-- 1) Função canônica (espelha phoneMatchKey do app).
CREATE OR REPLACE FUNCTION public.br_phone_key(raw text)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d text;
BEGIN
  d := regexp_replace(coalesce(raw, ''), '\D', '', 'g');
  IF length(d) >= 12 AND left(d, 2) = '55' THEN d := substr(d, 3); END IF;  -- tira DDI
  IF length(d) = 11 THEN d := substr(d, 1, 2) || substr(d, 4); END IF;      -- tira o 9º dígito
  RETURN d;
END; $$;

-- 2) Colunas novas: chave canônica + buffer de ids de mensagens já processadas
--    (anti-replay/duplicata de entrega).
ALTER TABLE public.bot_conversations
  ADD COLUMN IF NOT EXISTS phone_key text,
  ADD COLUMN IF NOT EXISTS last_in_msg_ids text[] NOT NULL DEFAULT '{}';

-- 3) Backfill da chave canônica.
UPDATE public.bot_conversations
   SET phone_key = public.br_phone_key(phone)
 WHERE phone_key IS DISTINCT FROM public.br_phone_key(phone);

-- 4) Dedup: por (profile_id, phone_key) mantém a MELHOR linha — atendimento
--    humano primeiro (preserva uma pausa ativa), depois a mais recente.
DELETE FROM public.bot_conversations c
USING (
  SELECT id, row_number() OVER (
    PARTITION BY profile_id, phone_key
    ORDER BY (state = 'human') DESC, last_message_at DESC NULLS LAST, id
  ) AS rn
  FROM public.bot_conversations
) r
WHERE c.id = r.id AND r.rn > 1;

-- 5) Índice único canônico. Mantém o UNIQUE(profile_id, phone) antigo — os dois
--    coexistem sem conflito, então o código ATUAL (que ainda usa phone) segue
--    funcionando durante o deploy do código novo.
CREATE UNIQUE INDEX IF NOT EXISTS bot_conversations_profile_phonekey_uidx
  ON public.bot_conversations(profile_id, phone_key);

-- 6) bump_bot_fallback passa a casar por phone_key (MESMA assinatura — código
--    atual e novo funcionam; ambos passam o telefone do JID, que é canonizado
--    aqui dentro).
CREATE OR REPLACE FUNCTION bump_bot_fallback(p_profile_id uuid, p_phone text, p_max int)
RETURNS TABLE(old_count int, new_count int) LANGUAGE plpgsql AS $$
DECLARE v_old int; v_new int; v_key text;
BEGIN
  v_key := public.br_phone_key(p_phone);
  SELECT fallback_count INTO v_old FROM bot_conversations
   WHERE profile_id = p_profile_id AND phone_key = v_key FOR UPDATE;
  IF NOT FOUND THEN
    v_old := 0;
    INSERT INTO bot_conversations (profile_id, phone, phone_key, fallback_count, last_message_at)
    VALUES (p_profile_id, p_phone, v_key, 0, now())
    ON CONFLICT (profile_id, phone_key) DO NOTHING;
  END IF;
  v_new := LEAST(v_old + 1, p_max);
  UPDATE bot_conversations SET fallback_count = v_new, last_message_at = now()
   WHERE profile_id = p_profile_id AND phone_key = v_key;
  RETURN QUERY SELECT v_old, v_new;
END; $$;
