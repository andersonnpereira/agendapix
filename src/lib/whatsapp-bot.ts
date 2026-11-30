import { createAdminClient } from "@/lib/supabase-admin";
import { sendWhatsApp, sendWhatsAppImage, normalizeWhatsAppPhone, phoneMatchKey } from "@/lib/whatsapp";

export type BotState = "idle" | "menu" | "cobranca_lookup" | "human" | "faq_menu";
export type BotSpecialAction = "schedule" | "charges" | "human" | "faq";
export type BotTriggerMode = "always" | "keywords" | "new_session" | "keywords_or_new";

// Um item dentro de um fluxo
export interface BotFlowItem {
  emoji: string;
  title: string;
  value?: string;              // texto livre enviado ao cliente
  imageUrl?: string;           // imagem opcional enviada junto (texto vira legenda)
  nextFlow?: string;           // ID do próximo fluxo (sub-menu)
  keywords?: string[];         // sinônimos p/ o cliente escolher digitando (ex: "assinar","plano")
  action?: BotSpecialAction | "custom" | "link" | "message"; // legado ou ação especial
}

// Resposta automática por palavra-chave (FAQ) — responde dúvidas repetidas
// na hora, sem o cliente precisar passar pelo menu.
export interface BotFaq {
  keywords: string[];   // gatilhos (ex: ["travando","buffer","travando"])
  answer: string;       // resposta enviada
  imageUrl?: string;    // imagem opcional
  title?: string;       // rótulo exibido na opção "Dúvidas frequentes" do menu
}

// Um fluxo (pode ser o menu principal ou um sub-menu)
export interface BotFlow {
  id: string;         // slug único, ex: "main", "suporte", "como_funciona"
  name: string;       // nome exibido no editor
  message: string;    // mensagem enviada ao entrar nesse fluxo (antes de listar as opções)
  imageUrl?: string;  // imagem opcional enviada com a mensagem de entrada (vira legenda)
  items: BotFlowItem[];
}

// Legado — mantido para leitura de dados antigos
export interface BotMenuItem {
  emoji: string;
  title: string;
  value?: string;
  action?: BotSpecialAction | "custom" | "link" | "message";
}

export const BOT_DEFAULTS = {
  fallback: "Não entendi 😕 Digite o *número* da opção desejada ou *menu* para recomeçar.",
  human: "Sua mensagem foi encaminhada! 🙏 Em breve nossa equipe entrará em contato.",
  away: "Olá! 👋 No momento estamos fora do horário de atendimento.\n\nRetornaremos em breve! 🕒",
  fallbackMaxTries: 2,
  typingDelayMs: 1200,
  sessionTimeoutMin: 30,
  humanTimeoutHours: 24,
  triggerMode: "keywords" as BotTriggerMode,
  triggerKeywords: ["oi","olá","ola","hi","hello","menu","início","inicio","start","ajuda","help","info","informações"],
  triggerNewConvHours: 24,
};

export const DEFAULT_FLOWS: BotFlow[] = [
  {
    id: "main",
    name: "Menu Principal",
    message: "Olá! 👋 Bem-vindo(a) a *{negocio}*!\n\nComo posso ajudar? Escolha uma opção:",
    items: [
      { emoji: "💳", title: "Consultar cobrança", action: "charges" },
      { emoji: "👤", title: "Falar com atendente",action: "human" },
    ],
  },
];

// Janela em que os textos recentes do bot ainda são relevantes para detectar
// eco. Fora dela, qualquer fromMe é tratado como resposta manual.
const OUTBOUND_ECHO_WINDOW_MS = 5 * 60_000;

// Normaliza um texto para comparar eco × resposta manual (ignora espaços e
// corta no tamanho — o WhatsApp não altera o texto, então a igualdade basta).
function normalizeSnippet(text: string): string {
  return (text || "").replace(/\s+/g, " ").trim().slice(0, 200);
}

const MENU_NUMBERS = [
  "1️⃣","2️⃣","3️⃣","4️⃣","5️⃣","6️⃣","7️⃣","8️⃣","9️⃣",
  "🔟","1️⃣1️⃣","1️⃣2️⃣","1️⃣3️⃣","1️⃣4️⃣","1️⃣5️⃣",
];
const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "";
// Cumprimentos soltos que não devem contar como tentativa inválida quando o
// cliente já está no meio de um menu — muito comum mandar "oi"/"boa tarde"
// numa mensagem e a pergunta de verdade só na próxima.
const PLEASANTRIES = ["oi","olá","ola","oi!","olá!","hi","hello","opa","eae","e ai","e aí","bom dia","boa tarde","boa noite","tudo bem","tudo bom","td bem"];

function fmtBRL(cents: number): string {
  return "R$ " + (cents / 100).toFixed(2).replace(".", ",");
}

// Remove acentos p/ casar texto sem depender de o cliente acentuar certo.
function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// Casa a mensagem do cliente com uma opção do menu POR PALAVRA (além do
// número): "suporte" → "Suporte técnico", "assinar" → "Quero assinar" etc.
// Procura nas palavras do título e nas keywords (sinônimos) do item, sem
// acento. Só retorna quando há UM único casamento — se ficar ambíguo
// (casa 0 ou 2+), devolve -1 e o fluxo segue pro fallback (não chuta).
function matchMenuByText(rawText: string, items: BotFlowItem[]): number {
  const q = stripAccents(rawText.trim().toLowerCase());
  if (q.length < 3) return -1;
  const hits: number[] = [];
  items.forEach((item, i) => {
    const title = stripAccents((item.title || "").toLowerCase());
    const titleTokens = title.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
    const kw = (item.keywords || []).map((k) => stripAccents((k || "").toLowerCase().trim())).filter(Boolean);
    if (
      titleTokens.includes(q) ||
      (q.length >= 4 && title.includes(q)) ||
      kw.some((k) => k === q || (q.length >= 4 && (q.includes(k) || k.includes(q))))
    ) {
      hits.push(i);
    }
  });
  return hits.length === 1 ? hits[0] : -1;
}

// Casa a mensagem com uma FAQ: se qualquer palavra-chave (sem acento, mín. 3
// letras) aparecer na mensagem, devolve a FAQ. Ordem do array = prioridade.
function matchFaq(rawText: string, faqs: BotFaq[]): BotFaq | null {
  const q = stripAccents(rawText.toLowerCase());
  if (q.length < 3) return null;
  for (const f of faqs) {
    const kws = (f.keywords || []).map((k) => stripAccents((k || "").toLowerCase().trim())).filter((k) => k.length >= 3);
    if (kws.some((k) => q.includes(k))) return f;
  }
  return null;
}

// Normaliza um telefone para comparação: só dígitos, remove DDI 55 e o
// nono dígito do celular, retornando DDD + 8 dígitos finais. Assim
// "5511999998888", "11999998888" e "1199998888" convergem, sem colidir
// com clientes de DDDs diferentes (o DDD é preservado).
function normalizePhoneForMatch(raw: string | null | undefined): string {
  let d = (raw || "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2); // remove DDI
  if (d.length === 11) d = d.slice(0, 2) + d.slice(3);      // remove 9º dígito
  return d; // esperado: 10 dígitos (DDD + 8)
}
function fmtDate(d: string | null): string {
  if (!d) return "";
  const [, m, day] = d.split("-");
  return `${day}/${m}`;
}

function isWithinBusinessHours(date: Date, startHour: number, endHour: number, days: string[]): boolean {
  const brt = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  const hour = brt.getUTCHours();
  const dayMap: Record<number, string> = { 0:"dom",1:"seg",2:"ter",3:"qua",4:"qui",5:"sex",6:"sab" };
  return days.includes(dayMap[brt.getUTCDay()]) && hour >= startHour && hour < endHour;
}

async function simulateTyping(instanceName: string, apiKey: string, phone: string, delayMs: number): Promise<void> {
  if (!delayMs || !instanceName) return;
  const baseUrl = (process.env.EVOLUTION_API_URL || "").replace(/\/$/, "");
  if (!baseUrl) return;
  try {
    await fetch(`${baseUrl}/chat/sendPresence/${instanceName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: apiKey },
      body: JSON.stringify({ number: phone, options: { presence: "composing", delay: delayMs } }),
    });
    await new Promise((r) => setTimeout(r, delayMs));
  } catch { /* non-critical */ }
}

async function replyCharges(
  charges: Array<{ client_name: string | null; description: string | null; amount_cents: number; status: string; due_date: string | null }>,
  clientName: string, pixKey: string | null, reply: (msg: string) => Promise<void>
) {
  const statusLabel: Record<string, string> = { pendente: "⏳ Pendente", atrasado: "🔴 Vencida" };
  const lines = charges.slice(0, 5).map((c) =>
    `• *${c.description || "Cobrança"}* — ${fmtBRL(c.amount_cents)}\n  ${statusLabel[c.status] || c.status}${c.due_date ? ` · Vence ${fmtDate(c.due_date)}` : ""}`
  );
  const pixLine = pixKey ? `\n\n🔑 *Chave Pix:*\n${pixKey}` : "";
  await reply(
    `Olá, *${clientName}*! 👋\n\n` +
    `Você tem ${charges.length} cobrança${charges.length > 1 ? "s" : ""} em aberto:\n\n` +
    lines.join("\n\n") + pixLine +
    "\n\nQualquer dúvida, estamos à disposição! 😊"
  );
}

function resolveFlows(p: Record<string, unknown>): BotFlow[] {
  // Prioridade 1: bot_flows (novo formato multi-nível)
  if (Array.isArray(p.bot_flows) && (p.bot_flows as BotFlow[]).length > 0) {
    return p.bot_flows as BotFlow[];
  }
  // Prioridade 2: bot_menu_items (legado — migra para fluxo único)
  if (Array.isArray(p.bot_menu_items) && (p.bot_menu_items as BotMenuItem[]).length > 0) {
    const legacyItems = p.bot_menu_items as BotMenuItem[];
    return [{
      id: "main",
      name: "Menu Principal",
      message: (p.bot_welcome_message as string) ||
        `Olá! 👋 Bem-vindo(a) a *{negocio}*!\n\n${p.bot_menu_header as string || "Como posso ajudar? Escolha uma opção:"}`,
      items: legacyItems.map((item) => ({
        emoji: item.emoji,
        title: item.title,
        value: item.value || "",
        action: (item.action === "schedule" || item.action === "charges" || item.action === "human")
          ? item.action
          : undefined,
      })),
    }];
  }
  return DEFAULT_FLOWS;
}

// Rótulo curto de uma FAQ para listar no menu de dúvidas (título ou 1ª palavra-chave).
function faqLabel(f: BotFaq): string {
  const t = (f.title || "").trim();
  if (t) return t;
  const k = (f.keywords || []).find((x) => (x || "").trim());
  return k ? k.charAt(0).toUpperCase() + k.slice(1) : "Dúvida";
}

function buildFaqMenuText(faqs: BotFaq[]): string {
  const items = faqs.slice(0, 15)
    .map((f, i) => `${MENU_NUMBERS[i]} ${faqLabel(f)}`)
    .join("\n");
  return `❓ *Dúvidas frequentes*\n\n${items}\n\n_Digite o número da dúvida, ou *menu* para voltar._`;
}

function buildFlowText(flow: BotFlow, businessName: string): string {
  const items = flow.items.slice(0, 15)
    .map((item, i) => `${MENU_NUMBERS[i]} ${item.emoji} ${item.title}`)
    .join("\n");
  return `${flow.message.replace(/\{negocio\}/g, businessName)}\n\n${items}\n\n_Digite o número da opção._`;
}

// Chamado por TODO envio de WhatsApp ao cliente (bot, lembretes automáticos
// de cron, cobrança manual, confirmação de agendamento) — grava o horário
// para handleOwnerOutbound conseguir distinguir "eco do que acabamos de
// mandar" de "o profissional respondeu manualmente pelo celular dele".
// Falha aqui nunca deve derrubar o envio em si — por isso engole erros.
export async function markOutboundSent(profileId: string, phone: string, text?: string): Promise<void> {
  try {
    const admin = createAdminClient();
    const key = phoneMatchKey(phone);
    const base = { profile_id: profileId, phone, phone_key: key, last_outbound_at: new Date().toISOString() };
    const snippet = text ? normalizeSnippet(text) : "";
    if (snippet) {
      // Mantém os últimos ~12 textos que enviamos, para reconhecer os ecos.
      const { data } = await admin
        .from("bot_conversations")
        .select("last_outbound_texts")
        .eq("profile_id", profileId).eq("phone_key", key).single();
      const prev = (data?.last_outbound_texts as string[] | null) || [];
      const next = [...prev, snippet].slice(-12);
      await admin.from("bot_conversations").upsert({ ...base, last_outbound_texts: next }, { onConflict: "profile_id,phone_key" });
    } else {
      await admin.from("bot_conversations").upsert(base, { onConflict: "profile_id,phone_key" });
    }
  } catch (e) {
    console.error("[whatsapp-bot] markOutboundSent falhou:", e);
  }
}

// Chamado pelo webhook quando chega um evento fromMe=true (mensagem saída do
// próprio número do profissional). Duas origens possíveis:
//   1) Eco de algo que NÓS enviamos há poucos segundos (bot, cron, cobrança) —
//      ignorar, o estado da conversa já reflete isso.
//   2) O profissional respondeu manualmente pelo app do celular — o bot não
//      pode continuar empurrando menu/escalonamento por cima de um
//      atendimento humano que já está em andamento. Pausa em estado "human".
export async function handleOwnerOutbound(profileId: string, phone: string, text?: string): Promise<void> {
  const admin = createAdminClient();
  const key = phoneMatchKey(phone);
  const { data: conv } = await admin
    .from("bot_conversations")
    .select("last_outbound_at, last_outbound_texts, state, human_owner_engaged")
    .eq("profile_id", profileId)
    .eq("phone_key", key)
    .single();

  // Eco do NOSSO próprio envio: o texto bate com algo que o bot mandou há
  // pouco. Comparar por CONTEÚDO (não por tempo) evita confundir uma resposta
  // manual rápida do profissional com o eco de uma mensagem do bot.
  const snippet = normalizeSnippet(text || "");
  if (conv?.last_outbound_at) {
    const sinceMs = Date.now() - new Date(conv.last_outbound_at).getTime();
    const recent = (conv.last_outbound_texts as string[] | null) || [];
    if (snippet && sinceMs >= 0 && sinceMs < OUTBOUND_ECHO_WINDOW_MS && recent.includes(snippet)) {
      return; // é o eco de uma mensagem que o próprio bot enviou
    }
  }
  if (conv?.state === "human" && conv?.human_owner_engaged) return; // já pausado e o profissional já está na conversa

  // human_owner_engaged=true marca que o PRÓPRIO profissional já respondeu
  // manualmente essa conversa — a partir daqui ele já está ciente de tudo,
  // então handleBotMessage para de encaminhar cada mensagem do cliente pra
  // ele (senão vira spam de notificação numa conversa que ele já está vendo).
  await admin.from("bot_conversations").upsert(
    { profile_id: profileId, phone, phone_key: key, state: "human", last_message_at: new Date().toISOString(), fallback_count: 0, human_owner_engaged: true },
    { onConflict: "profile_id,phone_key" }
  );
  console.log("[whatsapp-bot] resposta manual do profissional detectada — bot pausado:", { profileId, phone });
}

// Cliente enviou uma IMAGEM (tipicamente um comprovante de pagamento Pix).
// Regra pedida: o bot NÃO responde NADA ao cliente. Em vez disso:
//   • pausa a conversa (state=human + engaged) — o dono vai conferir e dar baixa
//     manualmente, e o bot para de empurrar menu por cima disso;
//   • avisa o dono no WhatsApp que chegou um comprovante.
export async function handleClientMedia(profileId: string, phone: string, caption?: string): Promise<void> {
  const admin = createAdminClient();
  const { data: _raw } = await admin.from("profiles").select("*").eq("id", profileId).single();
  if (!_raw) { console.warn("[whatsapp-bot] perfil não encontrado (media):", profileId); return; }
  const p = _raw as unknown as Record<string, unknown>;
  if (!p.bot_enabled) { console.log("[whatsapp-bot] bot desativado — ignora media:", profileId); return; }

  // Pausa a conversa para o atendimento humano (sem responder ao cliente).
  await admin.from("bot_conversations").upsert(
    { profile_id: profileId, phone, phone_key: phoneMatchKey(phone), state: "human", human_owner_engaged: true, last_message_at: new Date().toISOString(), fallback_count: 0 },
    { onConflict: "profile_id,phone_key" }
  );

  const notifyPhone = (p.bot_notify_phone as string | null)?.trim();
  if (!notifyPhone) {
    console.warn("[whatsapp-bot] comprovante recebido mas bot_notify_phone não configurado:", { profileId });
    return;
  }
  const provider = ((p.whatsapp_provider as string) || "evolution") as "mock"|"zapi"|"evolution"|"ultramsg";
  const capLine = caption && caption.trim() ? `\n📝 "${caption.trim().slice(0, 200)}"` : "";
  const msg =
    `🤖 *Bot*\n📎 *Comprovante/imagem recebido*\n` +
    `Cliente: *${phone}*${capLine}\n\n` +
    `_Não respondi nada ao cliente. Confira no WhatsApp e dê baixa manualmente se o pagamento confirmar._`;
  // Tenta 2x — um aviso de comprovante não pode se perder por uma falha pontual.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await sendWhatsApp({ to: normalizeWhatsAppPhone(notifyPhone), message: msg, provider, token: (p.whatsapp_token as string) || undefined, instanceId: (p.whatsapp_instance_id as string) || undefined });
    if (r.ok) return;
    console.error(`[whatsapp-bot] aviso de comprovante falhou (${attempt}/2):`, r.error, { profileId });
    if (attempt === 1) await new Promise((r) => setTimeout(r, 1500));
  }
}

export async function handleBotMessage(profileId: string, phone: string, text: string, msgId?: string): Promise<void> {
  const admin = createAdminClient();
  const phoneKey = phoneMatchKey(phone);
  const { data: _raw } = await admin.from("profiles").select("*").eq("id", profileId).single();
  if (!_raw) { console.warn("[whatsapp-bot] perfil não encontrado:", profileId); return; }
  const p = _raw as unknown as Record<string, unknown>;
  if (!p.bot_enabled) { console.log("[whatsapp-bot] bot desativado para perfil:", profileId); return; }

  const provider = ((p.whatsapp_provider as string) || "evolution") as "mock"|"zapi"|"evolution"|"ultramsg";
  const instanceName = (p.whatsapp_instance_id as string) || "";
  const apiKey = (p.whatsapp_token as string) || process.env.EVOLUTION_API_KEY || "";
  const businessName = (p.business_name as string) || "nosso negócio";
  const typingDelay = (p.bot_typing_delay_ms as number | null) ?? BOT_DEFAULTS.typingDelayMs;
  const sessionTimeout = (p.bot_session_timeout_min as number | null) ?? BOT_DEFAULTS.sessionTimeoutMin;
  const fallbackMaxTries = (p.bot_fallback_max_tries as number | null) ?? BOT_DEFAULTS.fallbackMaxTries;

  const flows = resolveFlows(p);
  const botFaqs = (Array.isArray(p.bot_faqs) ? (p.bot_faqs as BotFaq[]) : []).filter((f) => f && (f.answer || "").trim());
  // Se há FAQs cadastradas, adiciona automaticamente uma opção "❓ Dúvidas
  // frequentes" ao final do menu principal (a menos que já exista uma opção
  // com ação "faq" configurada manualmente).
  if (botFaqs.length > 0) {
    const mainIdx = flows.findIndex((f) => f.id === "main");
    const main = flows[mainIdx] ?? flows[0];
    if (main && !main.items.some((it) => it.action === "faq")) {
      const withFaq: BotFlow = { ...main, items: [...main.items, { emoji: "❓", title: "Dúvidas frequentes", action: "faq" }] };
      if (mainIdx >= 0) flows[mainIdx] = withFaq; else flows[0] = withFaq;
    }
  }

  async function reply(message: string, imageUrl?: string) {
    await simulateTyping(instanceName, apiKey, phone, typingDelay);
    const common = { to: phone, provider, token: (p.whatsapp_token as string) || undefined, instanceId: (p.whatsapp_instance_id as string) || undefined };
    const result = imageUrl
      ? await sendWhatsAppImage({ ...common, imageUrl, caption: message })
      : await sendWhatsApp({ ...common, message });
    if (!result.ok) {
      console.error("[whatsapp-bot] falha ao enviar:", result.error, { phone, provider, instanceName, comImagem: !!imageUrl });
      // Fallback: se a imagem falhou, garante que o texto chegue
      if (imageUrl && message) await sendWhatsApp({ ...common, message });
    }
    await markOutboundSent(profileId, phone, message);
  }
  async function notifyOwner(msg: string) {
    const notifyPhone = (p.bot_notify_phone as string | null)?.trim();
    if (!notifyPhone) {
      console.warn("[whatsapp-bot] notifyOwner: bot_notify_phone não configurado — aviso perdido:", { profileId });
      return;
    }
    const normalizedNotify = normalizeWhatsAppPhone(notifyPhone);
    // Tenta 2x: um envio falho (instância instável, limite de taxa) não pode
    // significar que o dono nunca fique sabendo que um cliente precisa dele.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await sendWhatsApp({ to: normalizedNotify, message: `🤖 *Bot*\n${msg}`, provider, token: (p.whatsapp_token as string) || undefined, instanceId: (p.whatsapp_instance_id as string) || undefined });
      if (result.ok) return;
      console.error(`[whatsapp-bot] notifyOwner falhou (tentativa ${attempt}/2):`, result.error, { profileId, notifyPhone });
      if (attempt === 1) await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // Carregar conversa (pela chave canônica — com/sem 9º dígito = mesma conversa)
  const { data: conv } = await admin
    .from("bot_conversations")
    .select("state, last_message_at, last_outbound_at, fallback_count, current_flow, human_owner_engaged, last_in_msg_ids")
    .eq("profile_id", profileId)
    .eq("phone_key", phoneKey)
    .single();

  // Dedup por ID: se já processamos ESTA mensagem (entrega dupla ou replay com
  // o mesmo id), ignora. Blindagem extra além da trava de replay por horário.
  const recentIds = (conv?.last_in_msg_ids as string[] | null) || [];
  if (msgId && recentIds.includes(msgId)) {
    console.log("[whatsapp-bot] ignorado — mensagem já processada (id duplicado)");
    return;
  }
  const nextIds = msgId ? [...recentIds, msgId].slice(-25) : recentIds;

  const now = new Date();
  let state: BotState = "idle";
  let fallbackCount = 0;
  let currentFlowId = "main";
  // "Profissional já está ciente" só vale por um tempo — se o cliente sumir
  // e voltar depois de OWNER_ENGAGED_DECAY_HOURS sem nova interação, trata
  // como uma situação nova de novo e volta a notificar (o profissional pode
  // ter esquecido do caso depois de tanto tempo parado).
  const OWNER_ENGAGED_DECAY_HOURS = 12;
  const hoursSinceLastMsgForDecay = conv ? (now.getTime() - new Date(conv.last_message_at).getTime()) / 3600000 : Infinity;
  const ownerEngaged = (conv?.human_owner_engaged ?? false) && hoursSinceLastMsgForDecay < OWNER_ENGAGED_DECAY_HOURS;

  const humanTimeoutHours = (p.bot_human_timeout_hours as number | null) ?? BOT_DEFAULTS.humanTimeoutHours;

  if (conv) {
    const minutesSince = (now.getTime() - new Date(conv.last_message_at).getTime()) / 60000;
    const hoursSince = minutesSince / 60;
    const convState = conv.state as BotState;
    if (convState === "human") {
      // Modo humano expira após humanTimeoutHours horas de inatividade do cliente.
      // 0 = "nunca expira" pelo config, mas há um teto de segurança absoluto de
      // 30 dias para o cliente nunca ficar preso caso desconheça "menu"/"0".
      const HUMAN_MAX_HOURS = 24 * 30;
      const effectiveTimeout = humanTimeoutHours > 0 ? Math.min(humanTimeoutHours, HUMAN_MAX_HOURS) : HUMAN_MAX_HOURS;
      state = hoursSince > effectiveTimeout ? "idle" : "human";
    } else {
      state = minutesSince > sessionTimeout ? "idle" : convState;
    }
    fallbackCount = (conv.fallback_count as number) ?? 0;
    currentFlowId = (conv.current_flow as string) || "main";
  }

  // Horário de atendimento — fora da janela, envia o aviso de ausência, MAS com
  // três travas (o aviso de madrugada em 3x foi causado pela falta delas):
  //   1) silêncio total se a conversa está em atendimento humano;
  //   2) throttle: no máximo um aviso a cada 4h por conversa — várias mensagens
  //      seguidas do cliente (ou replays) não viram spam;
  //   3) a trava de replay no webhook já descarta mensagens antigas antes daqui.
  if (p.bot_business_hours_enabled as boolean) {
    const startHour = (p.bot_hours_start as number | null) ?? 8;
    const endHour = (p.bot_hours_end as number | null) ?? 18;
    const days = (p.bot_business_days as string[] | null) ?? ["seg","ter","qua","qui","sex"];
    if (!isWithinBusinessHours(new Date(), startHour, endHour, days)) {
      if (state === "human") return; // dono atendendo — não pisa por cima
      const lastOutMs = conv?.last_outbound_at ? new Date(conv.last_outbound_at as string).getTime() : 0;
      const AWAY_THROTTLE_MS = 4 * 60 * 60 * 1000;
      if (Date.now() - lastOutMs < AWAY_THROTTLE_MS) return; // já avisou há pouco → silêncio
      const awayMsg = (p.bot_away_message as string | null) || BOT_DEFAULTS.away;
      await reply(awayMsg.replace(/\{negocio\}/g, businessName)); // reply já atualiza last_outbound_at (próximo throttle)
      return;
    }
  }

  const normalized = text.trim().toLowerCase();
  const firstWord = normalized.split(/[\s!?,.:;]+/)[0] || normalized;

  const RESTART_WORDS = ["menu", "0", "reiniciar", "restart", "inicio", "início"];
  const isExplicitRestart = RESTART_WORDS.includes(normalized) || RESTART_WORDS.includes(firstWord);

  if (state === "human") {
    if (isExplicitRestart) {
      state = "idle";
      fallbackCount = 0;
      currentFlowId = "main";
    }
    // Nenhuma outra mensagem reinicia em modo humano — bot permanece silencioso
  } else if (isExplicitRestart && state !== "idle") {
    // Restart explícito ("menu", "0", etc.) de qualquer estado ativo → volta ao início
    state = "idle";
    fallbackCount = 0;
    currentFlowId = "main";
  }
  // Saudações ("oi", "olá"…) não são restart explícito — se state === "menu",
  // viram entrada inválida → fallback (bot não reinicia no meio da conversa)

  // FAQ: uma dúvida reconhecida (ex: "travando", "qual app") é respondida na
  // hora. Só avalia quando o bot está ativo e não é restart/consulta de nome —
  // em "cobranca_lookup" o texto é o nome do cliente, não pode ser sequestrado.
  const faqHit = (!isExplicitRestart && state !== "human" && state !== "cobranca_lookup")
    ? matchFaq(text, botFaqs)
    : null;

  // Gatilho: só bloqueia ativações frias (state === idle, sem ser restart
  // explícito, não modo humano). "menu"/"0"/etc. sempre reabrem o bot — o
  // resto (saudações, palavras livres) respeita o trigger_mode configurado
  // pelo profissional, para não ativar o bot fora do que ele escolheu.
  if (state === "idle" && !isExplicitRestart) {
    const triggerMode = (p.bot_trigger_mode as BotTriggerMode | null) || BOT_DEFAULTS.triggerMode;
    const triggerKeywords: string[] = (p.bot_trigger_keywords as string[] | null) || BOT_DEFAULTS.triggerKeywords;
    const triggerNewConvHours = (p.bot_trigger_new_conv_hours as number | null) ?? BOT_DEFAULTS.triggerNewConvHours;

    function keywordMatch(): boolean {
      return triggerKeywords.some((kw) => {
        const k = kw.toLowerCase().trim();
        return firstWord === k || normalized === k;
      });
    }
    function isNewSession(): boolean {
      if (!conv) return true;
      const hoursSince = (now.getTime() - new Date(conv.last_message_at).getTime()) / 3600000;
      return hoursSince > triggerNewConvHours;
    }

    let activate = false;
    if (triggerMode === "always") activate = true;
    else if (triggerMode === "keywords") activate = keywordMatch();
    else if (triggerMode === "new_session") activate = isNewSession();
    else if (triggerMode === "keywords_or_new") activate = keywordMatch() || isNewSession();

    // Uma dúvida que casa com uma FAQ também ativa o bot (responde na hora).
    if (faqHit) activate = true;

    if (!activate) {
      console.log("[whatsapp-bot] gatilho não ativado:", { triggerMode, normalized, firstWord });
      return;
    }
  }

  let newState: BotState = state;
  let newFallbackCount = 0;
  let newCurrentFlowId = currentFlowId;
  let newOwnerEngaged = ownerEngaged;

  const fallbackMsg = (p.bot_fallback_message as string | null) || BOT_DEFAULTS.fallback;
  const humanMsg = (p.bot_human_message as string | null) || BOT_DEFAULTS.human;

  // Estado idle → responder FAQ (se houver) e/ou mostrar menu principal
  if (state === "idle") {
    newOwnerEngaged = false; // conversa nova — zera qualquer engajamento de um ciclo anterior
    const mainFlow = flows.find((f) => f.id === "main") || flows[0];
    if (faqHit) await reply(faqHit.answer, faqHit.imageUrl);
    await reply(buildFlowText(mainFlow, businessName), mainFlow.imageUrl);
    newState = "menu";
    newCurrentFlowId = mainFlow.id;

  } else if (state === "menu") {
    const currentFlow = flows.find((f) => f.id === currentFlowId) || flows[0];
    // 1º tenta pelo número; se não for um número válido, tenta casar por
    // palavra (nome da opção ou sinônimo) — assim o cliente pode digitar
    // "suporte"/"assinar" em vez de decorar o número.
    const choice = parseInt(normalized) - 1;
    let item = currentFlow?.items[choice];
    if (!item) {
      const byText = matchMenuByText(normalized, currentFlow?.items || []);
      if (byText >= 0) item = currentFlow.items[byText];
    }
    const isPleasantry = PLEASANTRIES.includes(normalized) || PLEASANTRIES.includes(firstWord);

    if (!item && faqHit) {
      // Dúvida reconhecida no meio do menu — responde na hora e mantém o
      // cliente no menu, sem contar como tentativa inválida.
      await reply(faqHit.answer, faqHit.imageUrl);
      newState = "menu";
      newFallbackCount = fallbackCount;
      newCurrentFlowId = currentFlowId;

    } else if (!item && isPleasantry) {
      // Cumprimento solto no meio do menu ("oi", "boa tarde"…) — muito comum o
      // cliente mandar isso e só na mensagem seguinte a pergunta de verdade.
      // Não conta como tentativa inválida, só relembra as opções.
      await reply(buildFlowText(currentFlow, businessName), currentFlow.imageUrl);
      newState = "menu";
      newFallbackCount = fallbackCount;
      newCurrentFlowId = currentFlowId;

    } else if (!item) {
      // Incremento atômico no banco (SELECT ... FOR UPDATE + UPDATE numa só
      // transação, via bump_bot_fallback) — ler o contador e decidir o que
      // fazer em passos separados no código permitia que duas mensagens
      // diferentes do cliente, a poucos segundos de distância, cada uma
      // "cruzasse o limite" antes da outra terminar de gravar, duplicando o
      // aviso de escalonamento ao cliente (confirmado nos logs do servidor).
      const { data: bump, error: bumpErr } = await admin.rpc("bump_bot_fallback", {
        p_profile_id: profileId, p_phone: phone, p_max: fallbackMaxTries,
      });
      const row = bump?.[0];
      const oldCount = row?.old_count ?? fallbackCount;
      const newCount = row?.new_count ?? Math.min(fallbackCount + 1, fallbackMaxTries);
      if (bumpErr) console.error("[whatsapp-bot] bump_bot_fallback falhou:", bumpErr.message);
      const justCrossed = oldCount < fallbackMaxTries && newCount >= fallbackMaxTries;

      if (justCrossed) {
        // Cruzou o limite agora — avisa uma única vez. SEM sair do estado
        // "menu": se o cliente digitar uma opção válida depois, o bot
        // continua respondendo normalmente; só um atendimento humano de
        // verdade (profissional respondeu manualmente, ou pedido explícito
        // de "falar com atendente") deve silenciar o bot por completo.
        await reply(humanMsg);
        await notifyOwner(`Cliente *${phone}* não conseguiu usar o menu após várias tentativas.`);
      } else if (newCount >= fallbackMaxTries) {
        // Já tinha cruzado antes — não repete o aviso ao cliente, só
        // encaminha em silêncio (e só se o profissional ainda não tiver
        // entrado na conversa manualmente).
        if (!ownerEngaged) await notifyOwner(`💬 *${phone}*:\n"${text.slice(0, 300)}"`);
      } else {
        await reply(fallbackMsg);
      }
      newFallbackCount = newCount;
      newState = "menu";
      newCurrentFlowId = currentFlowId;

    } else {
      newFallbackCount = 0;
      const freeText = (item.value || "").trim()
        .replace(/\{negocio\}/g, businessName)
        .replace(/\{link_agendamento\}/g, p.slug ? `${SITE_URL}/agendar/${p.slug as string}` : "");

      if (item.nextFlow) {
        // Navegar para sub-fluxo
        const nextFlow = flows.find((f) => f.id === item.nextFlow);
        if (nextFlow) {
          if (freeText || item.imageUrl) await reply(freeText, item.imageUrl);
          await reply(buildFlowText(nextFlow, businessName), nextFlow.imageUrl);
          newState = "menu";
          newCurrentFlowId = nextFlow.id;
        } else {
          await reply(freeText || `Obrigado por entrar em contato com *${businessName}*! 😊`, item.imageUrl);
          newState = "idle";
          newCurrentFlowId = "main";
        }

      } else if (item.action === "charges") {
        const target = normalizePhoneForMatch(phone);
        const { data: allCharges } = await admin
          .from("charges")
          .select("id, client_name, client_phone, description, amount_cents, status, due_date")
          .eq("profile_id", profileId).neq("status", "pago").order("due_date").limit(20);
        const byPhone = (allCharges || []).filter(
          (c) => c.client_phone && target.length >= 10 && normalizePhoneForMatch(c.client_phone) === target
        );
        if (freeText || item.imageUrl) await reply(freeText, item.imageUrl);
        if (byPhone.length > 0) {
          await replyCharges(byPhone, byPhone[0].client_name || "Cliente", p.pix_key as string | null, reply);
          newState = "idle";
        } else {
          await reply("Para consultar sua cobrança, *informe seu nome completo*:");
          newState = "cobranca_lookup";
        }
        newCurrentFlowId = "main";

      } else if (item.action === "faq") {
        if (freeText || item.imageUrl) await reply(freeText, item.imageUrl);
        if (botFaqs.length > 0) {
          await reply(buildFaqMenuText(botFaqs));
          newState = "faq_menu";
        } else {
          await reply("Sem dúvidas cadastradas no momento. Envie *menu* para voltar. 🙂");
          newState = "idle";
        }
        newCurrentFlowId = "main";

      } else if (item.action === "human") {
        await reply(freeText || humanMsg, item.imageUrl);
        newState = "human";
        newCurrentFlowId = "main";
        newOwnerEngaged = false; // pedido explícito — ainda ninguém respondeu de verdade
        await notifyOwner(`Cliente *${phone}* solicitou atendimento humano.`);

      } else {
        // Resposta livre pura
        await reply(freeText || `Obrigado por entrar em contato com *${businessName}*! 😊`, item.imageUrl);
        newState = "idle";
        newCurrentFlowId = "main";
      }
    }

  } else if (state === "faq_menu") {
    // Cliente está na lista de dúvidas: escolhe pelo número (ou pelo texto da
    // própria pergunta). Responde a dúvida e mantém a lista aberta p/ outra.
    const idx = parseInt(normalized) - 1;
    let chosen = botFaqs[idx];
    if (!chosen) {
      const hit = matchFaq(text, botFaqs);
      if (hit) chosen = hit;
    }
    if (chosen) {
      await reply(chosen.answer, chosen.imageUrl);
      await reply(buildFaqMenuText(botFaqs));
      newState = "faq_menu";
    } else {
      await reply(`Não encontrei essa dúvida. 🙂\n\n${buildFaqMenuText(botFaqs)}`);
      newState = "faq_menu";
    }
    newCurrentFlowId = "main";

  } else if (state === "cobranca_lookup") {
    // Escapa metacaracteres de LIKE (%, _, \) para evitar wildcard injection
    // e exige um nome plausível (mín. 3 caracteres) antes de consultar.
    const rawName = text.trim();
    const safeName = rawName.replace(/[\\%_]/g, "\\$&");
    const charges = rawName.length < 3 ? [] : (await admin
      .from("charges")
      .select("id, client_name, description, amount_cents, status, due_date")
      .eq("profile_id", profileId).ilike("client_name", `%${safeName}%`).neq("status", "pago").order("due_date").limit(5)).data;
    if (rawName.length < 3) {
      // Nome muito curto — permanece aguardando o nome completo
      await reply("Por favor, informe seu *nome completo* para consultar. 🙂");
      newState = "cobranca_lookup";
      newCurrentFlowId = "main";
    } else {
      if (!charges || charges.length === 0) {
        await reply(`Não encontrei cobranças para "*${rawName}*" ✅\n\nEnvie *menu* para voltar ao início.`);
      } else {
        await replyCharges(charges, charges[0].client_name || rawName, p.pix_key as string | null, reply);
      }
      newState = "idle";
      newCurrentFlowId = "main";
    }

  } else if (state === "human") {
    // Bot desativado — sem responder ao cliente. Só encaminha pro dono se ele
    // ainda não tiver respondido essa conversa manualmente (human_owner_engaged);
    // uma vez que ele já está respondendo pessoalmente, ele já está ciente de
    // tudo e ficar avisando de novo a cada mensagem vira spam de notificação.
    if (!ownerEngaged) {
      await notifyOwner(`💬 *${phone}*:\n"${text.slice(0, 300)}"`);
    }
    newState = "human";
    newCurrentFlowId = currentFlowId;
  }

  await admin.from("bot_conversations").upsert(
    { profile_id: profileId, phone, phone_key: phoneKey, state: newState, last_message_at: now.toISOString(), fallback_count: newFallbackCount, current_flow: newCurrentFlowId, human_owner_engaged: newOwnerEngaged, last_in_msg_ids: nextIds },
    { onConflict: "profile_id,phone_key" }
  );
}
