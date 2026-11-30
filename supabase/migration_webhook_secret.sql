-- Segredo do webhook do WhatsApp. O endpoint /api/whatsapp-incoming/{id} é
-- público (a Evolution precisa chamá-lo), então sem um segredo qualquer pessoa
-- que descubra o id do perfil poderia injetar eventos falsos e fazer o bot
-- enviar mensagens. Com o segredo, só a SUA Evolution (que o conhece) é aceita.
--
-- Rollout sem downtime: enquanto webhook_secret for NULL, o endpoint continua
-- aceitando tudo (comportamento atual). Ao reativar o Chatbot em Configurações,
-- o bot-webhook-setup gera o segredo, configura a Evolution com ele e SÓ ENTÃO
-- grava aqui — a partir daí o endpoint passa a exigir o segredo.
--
-- Rodar 1x no SQL editor do Supabase. Idempotente.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS webhook_secret text;
