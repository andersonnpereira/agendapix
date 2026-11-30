import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase-server";
import { createAdminClient } from "@/lib/supabase-admin";
import { phoneMatchKey } from "@/lib/whatsapp";

// Converte um ISO (UTC) para "DD/MM HH:MM" no horário de Brasília (UTC-3).
function brt(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(new Date(iso).getTime() - 3 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// GET /api/bot-debug — diagnóstico do bot (requer login).
// GET /api/bot-debug?phone=5511...  — além disso, audita um número: cobranças
// (com histórico de envios convertido p/ horário de Brasília) e a conversa do
// bot. Serve para rastrear de ONDE veio uma mensagem (cron, manual ou bot).
export async function GET(req: NextRequest) {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado" }, { status: 401 });

  const admin = createAdminClient();

  // ── Auditoria de um número específico ──────────────────────────────────────
  const phoneQ = req.nextUrl.searchParams.get("phone");
  let phoneAudit: unknown = null;
  if (phoneQ) {
    const key = phoneMatchKey(phoneQ);
    const { data: allCharges } = await admin
      .from("charges")
      .select("id, client_name, client_phone, description, status, due_date, auto_reminder, scheduled_reminder_at, last_auto_reminder_at, reminders_sent, send_history, created_at")
      .eq("profile_id", user.id)
      .order("created_at", { ascending: false })
      .limit(2000);
    const charges = (allCharges || []).filter((c) => phoneMatchKey(c.client_phone as string) === key);
    const { data: allConvs } = await admin
      .from("bot_conversations")
      .select("phone, state, last_message_at, last_outbound_at, human_owner_engaged, fallback_count, current_flow, last_outbound_texts")
      .eq("profile_id", user.id)
      .limit(5000);
    const convs = (allConvs || []).filter((c) => phoneMatchKey(c.phone as string) === key);
    phoneAudit = {
      match_key: key,
      charges: charges.map((c) => ({
        client_name: c.client_name,
        description: c.description,
        status: c.status,
        due_date: c.due_date,
        auto_reminder: c.auto_reminder,
        scheduled_reminder_at_BRT: brt(c.scheduled_reminder_at as string | null),
        last_auto_reminder_at_BRT: brt(c.last_auto_reminder_at as string | null),
        reminders_sent: c.reminders_sent,
        send_history_BRT: ((c.send_history as string[] | null) || []).map(brt),
      })),
      bot_conversation: convs.map((c) => ({
        phone: c.phone,
        state: c.state,
        last_message_at_BRT: brt(c.last_message_at as string | null),
        last_outbound_at_BRT: brt(c.last_outbound_at as string | null),
        human_owner_engaged: c.human_owner_engaged,
        fallback_count: c.fallback_count,
        current_flow: c.current_flow,
      })),
    };
  }
  const { data: _raw, error: profileErr } = await admin
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .single();

  if (profileErr || !_raw) {
    return NextResponse.json({ error: "Perfil não encontrado", detail: profileErr?.message });
  }

  const p = _raw as Record<string, unknown>;

  const baseUrl = (process.env.EVOLUTION_API_URL || "").replace(/\/$/, "");
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "";
  const apiKey = (p.whatsapp_token as string) || process.env.EVOLUTION_API_KEY || "";
  const instanceName = (p.whatsapp_instance_id as string) || "";
  const webhookUrl = `${siteUrl}/api/whatsapp-incoming/${user.id}`;

  // Verifica webhook na Evolution API
  let webhookStatus: unknown = null;
  let webhookError: string | null = null;
  if (baseUrl && instanceName && apiKey) {
    try {
      const res = await fetch(`${baseUrl}/webhook/find/${instanceName}`, {
        headers: { apikey: apiKey },
      });
      webhookStatus = await res.json().catch(() => ({ httpStatus: res.status }));
    } catch (e) {
      webhookError = String(e);
    }
  }

  // Verifica conversas ativas
  const { data: convs, error: convErr } = await admin
    .from("bot_conversations")
    .select("phone, state, last_message_at, current_flow, fallback_count")
    .eq("profile_id", user.id)
    .order("last_message_at", { ascending: false })
    .limit(5);

  // Resumo de flows configurados
  const flows = Array.isArray(p.bot_flows) ? p.bot_flows : [];

  return NextResponse.json({
    ok: true,
    bot: {
      enabled: p.bot_enabled,
      trigger_mode: p.bot_trigger_mode || "keywords (padrão)",
      trigger_keywords: p.bot_trigger_keywords || "padrão",
      business_hours_enabled: p.bot_business_hours_enabled ?? false,
      business_hours: `${p.bot_hours_start ?? 8}h–${p.bot_hours_end ?? 18}h`,
      human_timeout_hours: p.bot_human_timeout_hours ?? 24,
      flows_count: (flows as unknown[]).length,
      flows_ids: (flows as Array<{ id: string }>).map((f) => f.id),
    },
    phone_audit: phoneAudit,
    whatsapp: {
      provider: p.whatsapp_provider || "evolution",
      instance_id: instanceName || "(não configurado)",
      has_token: !!apiKey,
    },
    webhook: {
      expected_url: webhookUrl,
      site_url_env: siteUrl || "(NEXT_PUBLIC_SITE_URL não definida!)",
      evolution_api_url: baseUrl || "(EVOLUTION_API_URL não definida!)",
      evolution_webhook_config: webhookStatus,
      evolution_webhook_error: webhookError,
    },
    recent_conversations: convErr ? `Erro: ${convErr.message}` : (convs || []),
    diagnostics: {
      bot_enabled: !!p.bot_enabled,
      has_instance: !!instanceName,
      has_site_url: !!siteUrl,
      has_evolution_url: !!baseUrl,
      has_flows: (flows as unknown[]).length > 0,
      bot_conversations_table_ok: !convErr,
    },
  });
}
