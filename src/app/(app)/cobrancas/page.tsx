"use client";

import { useEffect, useState, useCallback } from "react";
import { createClient } from "@/lib/supabase-browser";
import { formatBRL, parseToCents, getTodayBR } from "@/lib/format";
import { generatePixBRCode, normalizePixKey, type PixKeyType } from "@/lib/pix";
import { PixDisplay } from "@/components/PixDisplay";
import { msgLembrete, formatTemplate, DEFAULT_MSG_COBRANCA_VENCIDA } from "@/lib/whatsapp";
import { ModalPortal } from "@/components/ModalPortal";

// -- ALTER TABLE public.charges
// --   ADD COLUMN IF NOT EXISTS send_history text[],
// --   ADD COLUMN IF NOT EXISTS recurrence_remaining int;

type Charge = {
  id: string;
  client_name: string | null;
  client_phone: string | null;
  description: string | null;
  amount_cents: number;
  status: "pendente" | "pago" | "atrasado";
  pix_payload: string | null;
  due_date: string | null;
  paid_at: string | null;
  reminders_sent: number;
  recurrence: "none" | "weekly" | "biweekly" | "monthly";
  next_due_date: string | null;
  booking_id: string | null;
  scheduled_reminder_at: string | null;
  auto_reminder: boolean;
  last_auto_reminder_at: string | null;
  send_history: string[] | null;
  recurrence_remaining: number | null;
};

type Profile = {
  id: string;
  pix_key: string | null;
  pix_key_type: string | null;
  pix_merchant_name: string | null;
  pix_merchant_city: string | null;
  payment_link: string | null;
  msg_lembrete: string | null;
  msg_pix: string | null;
  msg_cobranca_vencida: string | null;
  whatsapp_instance_id: string | null;
};

type ClientOption = {
  id: string;
  name: string;
  phone: string | null;
};

const STATUS_BADGE: Record<string, string> = {
  pendente: "bg-amber-100 text-amber-700",
  pago:     "bg-brand-light text-brand-dark",
  atrasado: "bg-red-100 text-red-600",
};

const RECURRENCE_LABELS: Record<string, string> = {
  none: "Sem recorrência",
  weekly: "Semanal",
  biweekly: "Quinzenal",
  monthly: "Mensal",
};

const WEEKDAY_NAMES = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];

function getRecurrenceInfo(dueDate: string, recurrence: string): { label: string; nextDates: string[] } | null {
  if (recurrence === "none" || !dueDate) return null;
  const base = new Date(dueDate + "T00:00:00");
  const day = base.getDate();
  const weekdayName = WEEKDAY_NAMES[base.getDay()];
  const fmt = (d: Date) => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;

  const nextDates: string[] = [];
  let cur = new Date(base);
  for (let i = 0; i < 4; i++) {
    if (recurrence === "monthly") cur.setMonth(cur.getMonth() + 1);
    else if (recurrence === "weekly") cur.setDate(cur.getDate() + 7);
    else if (recurrence === "biweekly") cur.setDate(cur.getDate() + 14);
    nextDates.push(fmt(new Date(cur)));
  }

  const label =
    recurrence === "monthly"
      ? `Todo mês no dia ${day}`
      : recurrence === "weekly"
      ? `Toda ${weekdayName}`
      : `A cada 14 dias`;

  return { label, nextDates };
}

function nextDate(from: string, rec: string): string {
  const d = new Date(from + "T00:00:00");
  if (rec === "weekly") d.setDate(d.getDate() + 7);
  else if (rec === "biweekly") d.setDate(d.getDate() + 14);
  else if (rec === "monthly") d.setMonth(d.getMonth() + 1);
  return d.toISOString().slice(0, 10);
}

function formatSendDate(isoStr: string): string {
  const d = new Date(isoStr);
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const hour = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${day}/${month} às ${hour}:${min}`;
}

export default function CobrancasPage() {
  const supabase = createClient();
  const [charges, setCharges] = useState<Charge[]>([]);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [clientOptions, setClientOptions] = useState<ClientOption[]>([]);
  const [showClientSuggestions, setShowClientSuggestions] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filterStatus, setFilterStatus] = useState<"todos" | "em_aberto" | "pendente" | "atrasado" | "pago">("todos");
  const [sortBy, setSortBy] = useState<"created_at" | "due_date">("created_at");
  const [showModal, setShowModal] = useState(false);
  const [openPix, setOpenPix] = useState<string | null>(null);
  const [toast, setToast] = useState("");
  const [actionId, setActionId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<string | null>(null);

  // Modais de ação
  const [reminderModal, setReminderModal] = useState<Charge | null>(null);
  const [reminderText, setReminderText] = useState("");
  const [reminderSendMode, setReminderSendMode] = useState<"now" | "schedule">("now");
  const [reminderScheduledAt, setReminderScheduledAt] = useState("");
  const [paidConfirm, setPaidConfirm] = useState<Charge | null>(null);
  const [paidConfirmText, setPaidConfirmText] = useState("");
  const [pixModal, setPixModal] = useState<Charge | null>(null);
  const [pixOptKey, setPixOptKey] = useState(true);
  const [pixOptLink, setPixOptLink] = useState(false);
  const [flashSent, setFlashSent] = useState<string | null>(null);
  const [bulkSending, setBulkSending] = useState(false);

  // Form nova cobrança
  const [fClientName, setFClientName] = useState("");
  const [fClientPhone, setFClientPhone] = useState("");
  const [fDescription, setFDescription] = useState("");
  const [fAmount, setFAmount] = useState("");
  const [fDueDate, setFDueDate] = useState(getTodayBR);
  const [fRecurrence, setFRecurrence] = useState("none");
  const [fRecurrenceMode, setFRecurrenceMode] = useState<"fixa" | "times">("fixa");
  const [fRecurrenceTimes, setFRecurrenceTimes] = useState("1");
  const [fAutoReminder, setFAutoReminder] = useState(false);
  const [fScheduledAt, setFScheduledAt] = useState("");
  const [fSaving, setFSaving] = useState(false);
  const [fError, setFError] = useState("");

  // Form editar cobrança
  const [editModal, setEditModal] = useState<Charge | null>(null);
  const [eClientName, setEClientName] = useState("");
  const [eClientPhone, setEClientPhone] = useState("");
  const [eDescription, setEDescription] = useState("");
  const [eAmount, setEAmount] = useState("");
  const [eDueDate, setEDueDate] = useState("");
  const [eSaving, setESaving] = useState(false);
  const [eError, setEError] = useState("");

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3500);
  };

  const load = useCallback(async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    const [{ data: p }, { data: cls }] = await Promise.all([
      supabase.from("profiles").select("id, pix_key, pix_key_type, pix_merchant_name, pix_merchant_city, payment_link, msg_lembrete, msg_pix, msg_cobranca_vencida, whatsapp_instance_id").eq("id", user.id).single(),
      supabase.from("clients").select("id, name, phone").eq("profile_id", user.id).eq("status", "ativo").order("name"),
    ]);
    setProfile(p);
    setClientOptions((cls as ClientOption[]) || []);

    let q = supabase
      .from("charges")
      .select("*")
      .eq("profile_id", user.id)
      .order("created_at", { ascending: false });

    if (filterStatus === "pago") {
      q = q.eq("status", "pago");
    } else {
      q = q.neq("status", "pago");
    }

    const { data } = await q;
    setCharges((data as Charge[]) || []);
    setLoading(false);
  }, [supabase, filterStatus]);

  useEffect(() => { load(); }, [load]);

  const today = getTodayBR();
  const dueToday = charges.filter(
    (c) => c.recurrence !== "none" && c.status === "pendente" && c.next_due_date && c.next_due_date <= today
  );

  const formatDate = (d: string | null) => {
    if (!d) return "";
    const [y, m, day] = d.split("-");
    return `${day}/${m}/${y}`;
  };

  // ─── Pix modal ────────────────────────────────────────────────────────────
  function buildPixMessage(charge: Charge): string {
    const lines: string[] = [
      `Olá, ${charge.client_name || "Cliente"}! 💳`,
      ``,
    ];
    // Só menciona o serviço quando a cobrança tem descrição preenchida.
    if (charge.description?.trim()) lines.push(`Pagamento referente a: *${charge.description.trim()}*`);
    lines.push(`💰 Valor: *${formatBRL(charge.amount_cents)}*`);
    if (charge.due_date) lines.push(`📅 Vencimento: ${formatDate(charge.due_date)}`);
    if (pixOptKey && profile?.pix_key) {
      lines.push(``, `🔑 Chave Pix:`, profile.pix_key);
    }
    if (pixOptLink && profile?.payment_link) {
      lines.push(``, `🔗 Link de pagamento:`, profile.payment_link);
    }
    lines.push(``, `Obrigado! 🙏`);
    return lines.join("\n");
  }

  function openPixModal(charge: Charge) {
    setPixModal(charge);
    setPixOptKey(!!profile?.pix_key);
    setPixOptLink(!!profile?.payment_link);
  }

  function isOverdue(charge: Charge): boolean {
    return charge.status === "atrasado" || (charge.status === "pendente" && !!charge.due_date && charge.due_date < today);
  }

  function buildRecoveryMessage(charge: Charge): string {
    const tpl = profile?.msg_cobranca_vencida || DEFAULT_MSG_COBRANCA_VENCIDA;
    return formatTemplate(tpl, {
      nome:    charge.client_name || "Cliente",
      servico: charge.description?.trim() || "",
      valor:   formatBRL(charge.amount_cents),
      pix:     profile?.pix_key || "",
      data:    formatDate(charge.due_date),
    });
  }

  function openReminderModal(charge: Charge, forceRecovery = false) {
    const overdue = forceRecovery || isOverdue(charge);
    const text = overdue
      ? buildRecoveryMessage(charge)
      : msgLembrete(
          charge.client_name || "Cliente",
          charge.description?.trim() || "",
          formatBRL(charge.amount_cents),
          profile?.pix_key || "",
          profile?.msg_lembrete || null,
          formatDate(charge.due_date)
        );
    setReminderModal(charge);
    setReminderText(text);
    // Se já tem lembrete agendado, abre direto na aba "Agendar" com a data pré-preenchida
    if (charge.auto_reminder && charge.scheduled_reminder_at) {
      setReminderSendMode("schedule");
      const d = new Date(charge.scheduled_reminder_at);
      const localISO = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      setReminderScheduledAt(localISO);
    } else {
      setReminderSendMode("now");
      setReminderScheduledAt("");
    }
  }

  async function cancelAutoReminder(charge: Charge) {
    setActionId(charge.id + "-cancel-reminder");
    await supabase.from("charges").update({
      auto_reminder: false,
      scheduled_reminder_at: null,
      last_auto_reminder_at: null,
    }).eq("id", charge.id);
    setCharges((prev) =>
      prev.map((c) =>
        c.id === charge.id
          ? { ...c, auto_reminder: false, scheduled_reminder_at: null, last_auto_reminder_at: null }
          : c
      )
    );
    showToast("🔕 Lembrete automático cancelado.");
    setReminderModal(null);
    setActionId(null);
  }

  async function scheduleReminder(charge: Charge) {
    if (!reminderScheduledAt) return;
    // Bloqueia horário de madrugada — evita agendar sem querer um lembrete
    // que acordaria o cliente (o cron também tem esse piso como reforço).
    const scheduledHour = parseInt(reminderScheduledAt.slice(11, 13), 10);
    if (scheduledHour < 6) {
      showToast("⏰ Escolha um horário a partir das 06:00 — mensagens não são enviadas de madrugada.");
      return;
    }
    setActionId(charge.id + "-lembrete");
    try {
      const { error } = await supabase
        .from("charges")
        .update({
          auto_reminder: true,
          scheduled_reminder_at: new Date(reminderScheduledAt).toISOString(),
          last_auto_reminder_at: null,
        })
        .eq("id", charge.id);
      if (!error) {
        setCharges((prev) =>
          prev.map((c) =>
            c.id === charge.id
              ? { ...c, auto_reminder: true, scheduled_reminder_at: reminderScheduledAt }
              : c
          )
        );
        showToast("⏰ Lembrete agendado!");
        setReminderModal(null);
      } else {
        showToast("Erro ao agendar lembrete.");
      }
    } finally {
      setActionId(null);
    }
  }

  async function doSend(charge: Charge, message: string, type: "pix" | "lembrete", successMsg?: string) {
    setActionId(charge.id + (type === "pix" ? "-wa" : "-lembrete"));
    try {
      const res = await fetch("/api/whatsapp-charge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ charge_id: charge.id, type, message }),
      });
      if (res.ok) {
        // O endpoint já gravou reminders_sent + send_history (fonte única).
        // Aqui apenas refletimos no estado visual.
        const nowIso = new Date().toISOString();
        setCharges((prev) =>
          prev.map((c) =>
            c.id === charge.id
              ? {
                  ...c,
                  reminders_sent: c.reminders_sent + 1,
                  send_history: [...(c.send_history || []), nowIso],
                }
              : c
          )
        );
        setFlashSent(charge.id);
        setTimeout(() => setFlashSent(null), 5000);
        showToast(successMsg || (type === "pix" ? "✅ Cobrança enviada pelo WhatsApp!" : "✅ Lembrete enviado!"));
        setPixModal(null);
        setReminderModal(null);
        setPaidConfirm(null);
      } else {
        const body = await res.json().catch(() => ({}));
        showToast(`Erro: ${body.error || "Falha ao enviar"}`);
      }
    } catch {
      showToast("Erro de conexão.");
    } finally {
      setActionId(null);
    }
  }

  // ─── Cobrar todos os atrasados ───────────────────────────────────────────
  async function cobrarTodosAtrasados() {
    const targets = charges.filter((c) => isOverdue(c) && c.client_phone);
    if (targets.length === 0) {
      showToast("Nenhuma cobrança atrasada com telefone cadastrado.");
      return;
    }
    setBulkSending(true);
    let sent = 0;
    let failed = 0;
    for (const charge of targets) {
      const message = buildRecoveryMessage(charge);
      try {
        const res = await fetch("/api/whatsapp-charge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ charge_id: charge.id, type: "lembrete", message }),
        });
        if (res.ok) {
          // O endpoint já grava reminders_sent + send_history.
          sent++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }
    setBulkSending(false);
    showToast(
      `✅ ${sent} enviado${sent !== 1 ? "s" : ""}` +
        (failed > 0 ? ` · ${failed} falha${failed !== 1 ? "s" : ""}` : "")
    );
    load();
  }

  // ─── Duplicar cobrança ────────────────────────────────────────────────────
  async function duplicarCobranca(charge: Charge) {
    setActionId(charge.id + "-dup");
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        showToast("Sessão expirada.");
        return;
      }

      let pix_payload: string | null = null;
      if (profile?.pix_key) {
        try {
          pix_payload = generatePixBRCode({
            pixKey: normalizePixKey(profile.pix_key, (profile.pix_key_type as PixKeyType) || "celular"),
            amount: charge.amount_cents / 100,
            merchantName: profile.pix_merchant_name || "PROFISSIONAL",
            merchantCity: profile.pix_merchant_city || "BR",
            txid: ("DUP" + Date.now()).slice(0, 25),
          });
        } catch { /* segue sem QR */ }
      }

      const { error } = await supabase.from("charges").insert({
        profile_id: user.id,
        client_name: charge.client_name,
        client_phone: charge.client_phone,
        description: charge.description,
        amount_cents: charge.amount_cents,
        pix_payload,
        due_date: today,
        status: "pendente",
        recurrence: "none",
        auto_reminder: false,
        next_due_date: null,
        scheduled_reminder_at: null,
        last_auto_reminder_at: null,
        send_history: null,
      });

      if (!error) {
        showToast("📋 Cobrança duplicada!");
        load();
      } else {
        console.error("[cobrancas] duplicar:", error.message);
        showToast("Erro ao duplicar a cobrança. Tente novamente.");
      }
    } finally {
      setActionId(null);
    }
  }

  // ─── Pago ────────────────────────────────────────────────────────────────
  async function marcarPago(charge: Charge) {
    if (charge.status === "pago") return; // guarda local contra clique duplo
    setActionId(charge.id + "-pago");

    // UPDATE condicional: só marca como pago se ainda NÃO estava pago.
    // .select() confirma se esta chamada foi a que efetivamente mudou o status —
    // evita gerar a próxima recorrência em dobro (2 abas / clique duplo / corrida).
    const { data: flipped, error: flipErr } = await supabase
      .from("charges")
      .update({ status: "pago", paid_at: new Date().toISOString() })
      .eq("id", charge.id)
      .neq("status", "pago")
      .select("id");

    if (flipErr) {
      setActionId(null);
      showToast("Erro ao marcar como pago. Tente novamente.");
      return;
    }
    if (!flipped || flipped.length === 0) {
      // Outra aba/dispositivo já marcou — não duplica a recorrência.
      setActionId(null);
      load();
      return;
    }

    const canRecur = charge.recurrence !== "none" && profile?.pix_key &&
      (charge.recurrence_remaining === null || charge.recurrence_remaining === undefined || charge.recurrence_remaining > 0);
    if (canRecur) {
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        // Se a cobrança venceu e só foi paga depois (em atraso), a próxima data
        // conta a partir do DIA DO RECEBIMENTO (hoje), não do vencimento antigo.
        // Ex.: venceu 25/11, recebido 30/11 → próximo vence 30/12 (não 25/12).
        // Em dia (ou adiantado): segue o vencimento normalmente. O lembrete
        // automático acompanha a nova data (X dias antes — ver abaixo).
        const recurBase = (charge.due_date && charge.due_date >= today) ? charge.due_date : today;
        const nextDue = nextDate(recurBase, charge.recurrence);
        const nextRemaining = (charge.recurrence_remaining === null || charge.recurrence_remaining === undefined)
          ? null
          : charge.recurrence_remaining - 1;
        let pix_payload: string | null = null;
        try {
          pix_payload = generatePixBRCode({
            pixKey: normalizePixKey(profile.pix_key!, (profile.pix_key_type as PixKeyType) || "celular"),
            amount: charge.amount_cents / 100,
            merchantName: profile.pix_merchant_name || "PROFISSIONAL",
            merchantCity: profile.pix_merchant_city || "BR",
            txid: ("REC" + Date.now()).slice(0, 25),
          });
        } catch { /* gera sem payload */ }

        // Propaga lembrete automático: recalcula a data do lembrete pelos dias
        // de antecedência originais. Se não for possível recomputar (lembrete
        // era no mesmo dia/depois do vencimento), DESLIGA o auto_reminder na
        // próxima cobrança — evita registro com auto_reminder=true e
        // scheduled_reminder_at=null, que o cron nunca pegaria (lembrete sumiria).
        let new_scheduled_reminder_at: string | null = null;
        let new_auto_reminder = false;
        if (charge.auto_reminder && charge.scheduled_reminder_at && charge.due_date) {
          const origDue = new Date(charge.due_date + "T00:00:00").getTime();
          const origReminder = new Date(charge.scheduled_reminder_at).getTime();
          const advanceMs = origDue - origReminder;
          if (advanceMs > 0) {
            const newDueMs = new Date(nextDue + "T00:00:00").getTime();
            new_scheduled_reminder_at = new Date(newDueMs - advanceMs).toISOString();
            new_auto_reminder = true;
          }
        }

        await supabase.from("charges").insert({
          profile_id: user.id,
          client_name: charge.client_name,
          client_phone: charge.client_phone,
          description: charge.description,
          amount_cents: charge.amount_cents,
          pix_payload,
          due_date: nextDue,
          recurrence: charge.recurrence,
          next_due_date: nextDate(nextDue, charge.recurrence),
          recurrence_remaining: nextRemaining,
          auto_reminder: new_auto_reminder,
          scheduled_reminder_at: new_scheduled_reminder_at,
          last_auto_reminder_at: null,
        });
      }
    }

    setActionId(null);
    load();
    // Pergunta se quer avisar o cliente que o pagamento foi recebido e a
    // renovação feita. Só oferece quando dá para enviar (tem telefone e o
    // WhatsApp está conectado); caso contrário, só o toast de confirmação.
    if (charge.client_phone && profile?.whatsapp_instance_id) {
      const nome = (charge.client_name || "").trim().split(" ")[0] || "tudo bem";
      setPaidConfirmText(
        `Olá, ${nome}! ✅\n\nRecebemos o seu pagamento e sua renovação já está *ativa*. 🙌\n\nQualquer dúvida, é só chamar. Obrigado! 🙏`
      );
      setPaidConfirm(charge);
    } else {
      showToast("✅ Cobrança marcada como paga!");
    }
  }

  function openEditModal(charge: Charge) {
    setEClientName(charge.client_name || "");
    setEClientPhone(charge.client_phone || "");
    // "Serviço" era o preenchimento automático antigo — trata como vazio para
    // não aparecer pré-preenchido no campo (o usuário pode deixar em branco).
    setEDescription(charge.description === "Serviço" ? "" : (charge.description || ""));
    setEAmount((charge.amount_cents / 100).toFixed(2).replace(".", ","));
    setEDueDate(charge.due_date || "");
    setEError("");
    setEditModal(charge);
  }

  async function salvarEdicao() {
    if (!editModal) return;
    setEError("");
    if (!eClientName.trim()) { setEError("Informe o nome do cliente."); return; }
    const amount_cents = parseToCents(eAmount);
    if (amount_cents <= 0) { setEError("Informe um valor maior que R$ 0,00."); return; }

    setESaving(true);
    try {
      // Regenera Pix payload se o valor mudou
      let pix_payload = editModal.pix_payload;
      if (amount_cents !== editModal.amount_cents && profile?.pix_key) {
        try {
          pix_payload = generatePixBRCode({
            pixKey: normalizePixKey(profile.pix_key, (profile.pix_key_type as PixKeyType) || "celular"),
            amount: amount_cents / 100,
            merchantName: profile.pix_merchant_name || "PROFISSIONAL",
            merchantCity: profile.pix_merchant_city || "BR",
            txid: ("EDT" + Date.now()).slice(0, 25),
          });
        } catch { /* mantém o anterior */ }
      }

      const { error } = await supabase
        .from("charges")
        .update({
          client_name: eClientName.trim(),
          client_phone: eClientPhone.trim() || null,
          description: eDescription.trim() || null,
          amount_cents,
          pix_payload,
          due_date: eDueDate || null,
        })
        .eq("id", editModal.id);

      if (error) {
        console.error("[cobrancas] salvar edição:", error.message);
        setEError("Erro ao salvar. Tente novamente.");
      } else {
        setEditModal(null);
        load();
        showToast("✅ Cobrança atualizada!");
      }
    } finally {
      setESaving(false);
    }
  }

  async function excluirCobranca(id: string) {
    setActionId(id + "-del");
    await supabase.from("charges").delete().eq("id", id);
    setActionId(null);
    setConfirmDelete(null);
    load();
    showToast("Cobrança excluída.");
  }

  async function criarCobranca() {
    setFError("");

    if (!fClientName.trim()) {
      setFError("Informe o nome do cliente.");
      return;
    }
    if (!fAmount.trim()) {
      setFError("Informe o valor da cobrança.");
      return;
    }
    if (fAutoReminder && fScheduledAt) {
      const scheduledHour = parseInt(fScheduledAt.slice(11, 13), 10);
      if (scheduledHour < 6) {
        setFError("Escolha um horário de lembrete a partir das 06:00 — mensagens não são enviadas de madrugada.");
        return;
      }
    }

    setFSaving(true);

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        setFError("Sessão expirada. Recarregue a página e faça login novamente.");
        return;
      }

      const amount_cents = parseToCents(fAmount);
      if (amount_cents <= 0) {
        setFError("Informe um valor maior que R$ 0,00.");
        return;
      }

      let pix_payload: string | null = null;
      if (profile?.pix_key) {
        try {
          pix_payload = generatePixBRCode({
            pixKey: normalizePixKey(profile.pix_key, (profile.pix_key_type as PixKeyType) || "celular"),
            amount: amount_cents / 100,
            merchantName: profile.pix_merchant_name || "PROFISSIONAL",
            merchantCity: profile.pix_merchant_city || "BR",
            txid: ("MAN" + Date.now()).slice(0, 25),
          });
        } catch { /* segue sem QR */ }
      }

      const recurrenceRemaining =
        fRecurrence !== "none" && fRecurrenceMode === "times"
          ? Math.max(0, (parseInt(fRecurrenceTimes) || 1) - 1)
          : null;

      const { error: insertError } = await supabase.from("charges").insert({
        profile_id: user.id,
        client_name: fClientName.trim(),
        client_phone: fClientPhone.trim(),
        description: fDescription.trim() || null,
        amount_cents,
        pix_payload,
        due_date: fDueDate,
        recurrence: fRecurrence,
        next_due_date: fRecurrence !== "none" ? nextDate(fDueDate, fRecurrence) : null,
        recurrence_remaining: recurrenceRemaining,
        auto_reminder: fAutoReminder,
        scheduled_reminder_at: fAutoReminder && fScheduledAt ? new Date(fScheduledAt).toISOString() : null,
      });

      if (insertError) {
        console.error("[criarCobranca] insert error:", insertError);
        setFError("Erro ao salvar: " + insertError.message);
        return;
      }

      setFClientName(""); setFClientPhone(""); setFDescription(""); setFAmount("");
      setFDueDate(getTodayBR()); setFRecurrence("none");
      setFRecurrenceMode("fixa"); setFRecurrenceTimes("1");
      setFAutoReminder(false); setFScheduledAt(""); setFError("");
      setShowModal(false);
      load();
      showToast("✅ Cobrança criada!");
    } catch (err) {
      console.error("[criarCobranca] unexpected error:", err);
      setFError("Erro inesperado: " + String(err));
    } finally {
      setFSaving(false);
    }
  }

  const tabCounts = filterStatus !== "pago" ? {
    todos: charges.length,
    em_aberto: charges.filter((c) => !isOverdue(c) && c.reminders_sent === 0).length,
    pendente: charges.filter((c) => !isOverdue(c) && c.reminders_sent > 0).length,
    atrasado: charges.filter((c) => isOverdue(c)).length,
  } : null;

  const filtered = (() => {
    let base: Charge[];
    if (filterStatus === "pago") {
      base = charges;
    } else if (filterStatus === "atrasado") {
      base = charges.filter((c) => isOverdue(c));
    } else if (filterStatus === "pendente") {
      base = charges.filter((c) => !isOverdue(c) && c.reminders_sent > 0);
    } else if (filterStatus === "em_aberto") {
      base = charges.filter((c) => !isOverdue(c) && c.reminders_sent === 0);
    } else {
      base = charges;
    }

    if (search.trim()) {
      const s = search.toLowerCase();
      base = base.filter((c) =>
        (c.client_name || "").toLowerCase().includes(s) ||
        (c.description || "").toLowerCase().includes(s)
      );
    }

    if (sortBy === "due_date") {
      return [...base].sort((a, b) => {
        if (!a.due_date) return 1;
        if (!b.due_date) return -1;
        return a.due_date.localeCompare(b.due_date);
      });
    }
    return base;
  })();

  const clientSuggestions = fClientName.trim().length > 0
    ? clientOptions.filter((c) =>
        c.name.toLowerCase().includes(fClientName.toLowerCase()) ||
        (c.phone || "").includes(fClientName)
      ).slice(0, 6)
    : [];

  return (
    <div className="space-y-5 pb-4">
      {toast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[9999] bg-slate-800 text-white text-sm px-4 py-2.5 rounded-xl shadow-lg">
          {toast}
        </div>
      )}

      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-slate-900">Cobranças</h1>
        <button className="btn-primary text-sm px-4 py-2" onClick={() => setShowModal(true)}>
          + Nova
        </button>
      </div>

      {dueToday.length > 0 && (
        <div className="card bg-amber-50 border-amber-200 py-3 px-4">
          <p className="text-sm font-semibold text-amber-700">
            🔁 {dueToday.length} cobrança{dueToday.length > 1 ? "s" : ""} recorrente{dueToday.length > 1 ? "s" : ""} vence{dueToday.length > 1 ? "m" : ""} hoje
          </p>
          <p className="text-xs text-amber-600 mt-0.5">Envie a cobrança pelo WhatsApp para seus clientes.</p>
        </div>
      )}

      <input
        className="input text-sm"
        placeholder="Buscar por cliente ou descrição..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <div className="flex flex-wrap items-center gap-2">
        {([
          { key: "todos", label: "Todos" },
          { key: "em_aberto", label: "Em aberto" },
          { key: "pendente", label: "Pendente" },
          { key: "atrasado", label: "Atrasado" },
          { key: "pago", label: "Pago" },
        ] as const).map(({ key, label }) => {
          const count = tabCounts && key !== "pago" ? tabCounts[key as keyof typeof tabCounts] : undefined;
          return (
            <button
              key={key}
              onClick={() => setFilterStatus(key)}
              className={`px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                filterStatus === key
                  ? key === "atrasado" ? "bg-red-500 text-white" : "bg-brand text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
            >
              {label}
              {count !== undefined && count > 0 && (
                <span className="ml-1.5 text-[10px] bg-white/30 rounded-full px-1.5 py-0.5">{count}</span>
              )}
            </button>
          );
        })}
        <button
          onClick={() => setSortBy(sortBy === "created_at" ? "due_date" : "created_at")}
          className="ml-auto px-3 py-1.5 rounded-full text-xs font-medium border border-slate-200 bg-white text-slate-500 hover:bg-slate-50 flex items-center gap-1"
        >
          {sortBy === "due_date" ? "📅 Por vencimento" : "🕐 Mais recentes"}
        </button>
      </div>

      {(tabCounts?.atrasado ?? 0) > 0 && (
        <div className="flex items-center justify-between gap-3 p-3 rounded-xl border border-red-200 bg-red-50">
          <p className="text-sm text-red-700">
            <span className="font-semibold">{tabCounts!.atrasado}</span> cobrança{tabCounts!.atrasado > 1 ? "s" : ""} atrasada{tabCounts!.atrasado > 1 ? "s" : ""}
          </p>
          <button
            onClick={cobrarTodosAtrasados}
            disabled={bulkSending}
            className="shrink-0 text-sm font-semibold px-3 py-1.5 rounded-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-colors"
          >
            {bulkSending ? "📤 Enviando..." : "📤 Cobrar todos"}
          </button>
        </div>
      )}

      {loading ? (
        <p className="text-slate-400 text-sm">Carregando...</p>
      ) : filtered.length === 0 ? (
        <div className="card text-center text-slate-500 text-sm py-10">
          <p className="text-3xl mb-3">💰</p>
          <p>Nenhuma cobrança {filterStatus !== "todos" ? `com status "${filterStatus}"` : "registrada"}.</p>
          <p className="mt-1 text-xs">Conclua um atendimento na Agenda ou crie uma cobrança manual.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((c) => (
            <div
              key={c.id}
              className={`card py-4 space-y-3 transition-all duration-300 ${
                flashSent === c.id ? "ring-2 ring-green-400" : ""
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-slate-900">{c.client_name || "—"}</p>
                  <p className="text-sm text-slate-500">{c.description || "Serviço"}</p>
                  {c.due_date && (
                    <p className="text-xs text-slate-400">
                      Vencimento: {formatDate(c.due_date)}
                      {c.recurrence !== "none" && ` · ${RECURRENCE_LABELS[c.recurrence]}`}
                    </p>
                  )}

                  {/* Badge de envio */}
                  {flashSent === c.id ? (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 bg-green-100 px-2 py-0.5 rounded-full mt-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-ping inline-block" />
                      Enviado agora!
                    </span>
                  ) : c.reminders_sent > 0 ? (
                    <div className="mt-1 space-y-1">
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-xs text-brand hover:underline"
                        onClick={() => setExpandedHistory(expandedHistory === c.id ? null : c.id)}
                      >
                        ✓ {c.reminders_sent} envio{c.reminders_sent > 1 ? "s" : ""} realizado{c.reminders_sent > 1 ? "s" : ""}
                        <span className="text-slate-400">{expandedHistory === c.id ? "▲" : "▼"}</span>
                      </button>

                      {/* Último envio automático */}
                      {c.last_auto_reminder_at && (
                        <p className="text-xs text-slate-400">
                          Último envio automático: {formatSendDate(c.last_auto_reminder_at)}
                        </p>
                      )}

                      {/* Histórico expandido */}
                      {expandedHistory === c.id && (
                        <div className="mt-1.5 bg-slate-50 border border-slate-100 rounded-xl px-3 py-2 space-y-1">
                          <p className="text-xs font-semibold text-slate-500 mb-1">Histórico de envios</p>
                          {c.send_history && c.send_history.length > 0 ? (
                            [...c.send_history].reverse().slice(0, 3).map((ts, i) => (
                              <div key={i} className="flex items-center gap-2 text-xs text-slate-600">
                                <span className="w-1.5 h-1.5 rounded-full bg-brand shrink-0" />
                                {formatSendDate(ts)}
                              </div>
                            ))
                          ) : (
                            <p className="text-xs text-slate-400">Nenhum envio registrado ainda.</p>
                          )}
                          {c.send_history && c.send_history.length > 3 && (
                            <p className="text-xs text-slate-400 pt-0.5">
                              + {c.send_history.length - 3} envio{c.send_history.length - 3 > 1 ? "s" : ""} anterior{c.send_history.length - 3 > 1 ? "es" : ""}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  ) : null}

                  {c.auto_reminder && c.scheduled_reminder_at && !c.last_auto_reminder_at && (
                    <p className="text-xs text-amber-600 font-medium mt-0.5">
                      ⏰ Lembrete automático em {new Date(c.scheduled_reminder_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                    </p>
                  )}
                  {c.auto_reminder && c.last_auto_reminder_at && (
                    <p className="text-xs text-brand mt-0.5">✅ Lembrete automático enviado</p>
                  )}
                </div>
                <div className="flex flex-col items-end gap-1.5 shrink-0">
                  <span className="text-lg font-bold text-slate-900">{formatBRL(c.amount_cents)}</span>
                  <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${STATUS_BADGE[c.status]}`}>
                    {c.status.charAt(0).toUpperCase() + c.status.slice(1)}
                  </span>
                </div>
              </div>

              {openPix === c.id && c.pix_payload && (
                <div className="pt-2 border-t border-slate-100">
                  <PixDisplay payload={c.pix_payload} amountLabel={formatBRL(c.amount_cents)} />
                </div>
              )}

              <div className="flex flex-wrap gap-2 pt-1 border-t border-slate-100">
                {c.pix_payload && (
                  <button
                    className="btn text-xs px-3 py-1.5 border border-slate-200 hover:bg-slate-50"
                    onClick={() => setOpenPix(openPix === c.id ? null : c.id)}
                  >
                    {openPix === c.id ? "Fechar QR" : "Ver QR / Pix"}
                  </button>
                )}
                {c.status !== "pago" && (
                  <>
                    {isOverdue(c) ? (
                      /* ── Vencido: botão de recuperação em destaque ── */
                      <button
                        className="btn text-xs px-3 py-1.5 bg-red-500 text-white hover:bg-red-600 font-semibold"
                        onClick={() => openReminderModal(c, true)}
                        disabled={actionId === c.id + "-lembrete"}
                      >
                        {actionId === c.id + "-lembrete" ? "Enviando..." : "💸 Cobrar vencido"}
                      </button>
                    ) : (
                      <>
                        <button
                          className="btn-primary text-xs px-3 py-1.5"
                          onClick={() => openPixModal(c)}
                          disabled={actionId === c.id + "-wa"}
                        >
                          {actionId === c.id + "-wa" ? "Enviando..." : "📲 Enviar cobrança"}
                        </button>
                        <button
                          className="btn text-xs px-3 py-1.5 border border-slate-200 hover:bg-slate-50"
                          onClick={() => openReminderModal(c)}
                          disabled={actionId === c.id + "-lembrete"}
                        >
                          {actionId === c.id + "-lembrete" ? "Enviando..." : "🔔 Lembrete"}
                        </button>
                      </>
                    )}
                    <button
                      className="btn text-xs px-3 py-1.5 border border-brand text-brand hover:bg-brand-light"
                      onClick={() => marcarPago(c)}
                      disabled={actionId === c.id + "-pago"}
                    >
                      {actionId === c.id + "-pago" ? "..." : "✓ Recebi o pagamento"}
                    </button>
                  </>
                )}
                {c.status === "pago" && c.paid_at && (
                  <p className="text-xs text-slate-400">Pago em {formatDate(c.paid_at.slice(0, 10))}</p>
                )}
                {/* Botão Duplicar */}
                <button
                  className="btn text-xs px-3 py-1.5 border border-slate-200 hover:bg-slate-50"
                  onClick={() => duplicarCobranca(c)}
                  disabled={actionId === c.id + "-dup"}
                >
                  {actionId === c.id + "-dup" ? "..." : "📋 Duplicar"}
                </button>
                <button
                  className="btn text-xs px-3 py-1.5 border border-slate-200 hover:bg-slate-50"
                  onClick={() => openEditModal(c)}
                >
                  ✏️ Editar
                </button>
                <button
                  className="btn text-xs px-3 py-1.5 border border-red-200 text-red-500 hover:bg-red-50 ml-auto"
                  onClick={() => setConfirmDelete(c.id)}
                >
                  Excluir
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── Modal: editar cobrança ─────────────────────────────────── */}
      {editModal && (
        <ModalPortal>
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">✏️ Editar cobrança</h3>
              <button onClick={() => setEditModal(null)} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
            </div>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Nome do cliente</label>
                  <input className="input" value={eClientName} onChange={(e) => setEClientName(e.target.value)} placeholder="Ana Souza" />
                </div>
                <div>
                  <label className="label">WhatsApp</label>
                  <input className="input" type="tel" value={eClientPhone} onChange={(e) => setEClientPhone(e.target.value)} placeholder="(11) 99999-9999" />
                  <p className="text-xs text-slate-400 mt-1">Internacional: <span className="font-mono">+DDI número</span></p>
                </div>
              </div>
              <div>
                <label className="label">Descrição</label>
                <input className="input" value={eDescription} onChange={(e) => setEDescription(e.target.value)} placeholder="Serviço realizado" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Valor (R$)</label>
                  <input className="input" value={eAmount} onChange={(e) => setEAmount(e.target.value)} placeholder="0,00" inputMode="decimal" />
                </div>
                <div>
                  <label className="label">Vencimento</label>
                  <input className="input" type="date" value={eDueDate} onChange={(e) => setEDueDate(e.target.value)} />
                </div>
              </div>
            </div>
            {eError && <p className="text-sm text-red-500">{eError}</p>}
            <div className="flex gap-3 pt-1">
              <button className="flex-1 btn border border-slate-200" onClick={() => setEditModal(null)}>Cancelar</button>
              <button className="flex-1 btn-primary" onClick={salvarEdicao} disabled={eSaving}>
                {eSaving ? "Salvando..." : "Salvar alterações"}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* ── Modal: excluir ─────────────────────────────────────────── */}
      {confirmDelete && (
        <ModalPortal>
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-sm p-5 space-y-4 text-center">
            <p className="text-2xl">🗑️</p>
            <h3 className="font-bold text-slate-900">Excluir cobrança?</h3>
            <p className="text-sm text-slate-500">Essa ação não pode ser desfeita.</p>
            <div className="flex gap-3">
              <button className="flex-1 btn border border-slate-200" onClick={() => setConfirmDelete(null)}>Cancelar</button>
              <button
                className="flex-1 btn bg-red-500 text-white hover:bg-red-600"
                disabled={actionId === confirmDelete + "-del"}
                onClick={() => excluirCobranca(confirmDelete)}
              >
                {actionId === confirmDelete + "-del" ? "..." : "Excluir"}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Avisar o cliente que o pagamento foi recebido e a renovação feita */}
      {paidConfirm && (
        <ModalPortal>
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4">
            <div>
              <h3 className="font-bold text-slate-900 text-lg">Pagamento recebido ✅</h3>
              <p className="text-sm text-slate-500 mt-0.5">
                Avisar <span className="font-medium text-slate-700">{paidConfirm.client_name || "o cliente"}</span> que o pagamento foi recebido e a renovação está feita?
              </p>
            </div>
            <div>
              <label className="label">Mensagem (pode editar)</label>
              <textarea
                className="input resize-none text-sm"
                rows={5}
                value={paidConfirmText}
                onChange={(e) => setPaidConfirmText(e.target.value)}
              />
              <p className="text-xs text-slate-400 mt-1">Enviada pelo seu WhatsApp para {paidConfirm.client_phone}.</p>
            </div>
            <div className="flex gap-3">
              <button
                className="flex-1 btn border border-slate-200"
                onClick={() => { setPaidConfirm(null); showToast("✅ Cobrança marcada como paga!"); }}
              >
                Agora não
              </button>
              <button
                className="flex-1 btn-primary"
                disabled={!paidConfirmText.trim() || actionId === paidConfirm.id + "-lembrete"}
                onClick={() => doSend(paidConfirm, paidConfirmText, "lembrete", "✅ Cliente avisado do pagamento!")}
              >
                {actionId === paidConfirm.id + "-lembrete" ? "Enviando..." : "Enviar confirmação"}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* ── Modal: lembrete ────────────────────────────────────────── */}
      {reminderModal && (
        <ModalPortal>
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">
                {isOverdue(reminderModal) ? "💸 Cobrar vencido" : "🔔 Enviar lembrete"}
              </h3>
              <button onClick={() => setReminderModal(null)} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
            </div>
            {isOverdue(reminderModal) && (
              <div className="bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-xs text-red-700 font-medium">
                ⚠️ Esta cobrança está vencida. A mensagem foi adaptada para recuperação do pagamento.
              </div>
            )}
            {reminderModal.auto_reminder && reminderModal.scheduled_reminder_at && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-xs text-amber-700 flex items-center justify-between gap-3">
                <span>
                  ⏰ Agendado para{" "}
                  {new Date(reminderModal.scheduled_reminder_at).toLocaleString("pt-BR", {
                    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => cancelAutoReminder(reminderModal)}
                  className="text-red-500 underline whitespace-nowrap shrink-0"
                  disabled={actionId === reminderModal.id + "-cancel-reminder"}
                >
                  {actionId === reminderModal.id + "-cancel-reminder" ? "..." : "Cancelar"}
                </button>
              </div>
            )}
            <div className="bg-slate-50 rounded-xl p-3 text-sm space-y-0.5">
              <p className="font-medium text-slate-900">{reminderModal.client_name}</p>
              <p className="text-slate-500">{reminderModal.description} · <strong>{formatBRL(reminderModal.amount_cents)}</strong></p>
              {reminderModal.due_date && (
                <p className={`text-xs ${isOverdue(reminderModal) ? "text-red-500 font-medium" : "text-slate-400"}`}>
                  {isOverdue(reminderModal) ? "⚠️ Venceu em" : "Vence em"} {formatDate(reminderModal.due_date)}
                </p>
              )}
            </div>
            {/* Quando enviar */}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setReminderSendMode("now")}
                className={`flex-1 py-2 rounded-xl text-sm font-medium border transition-colors ${
                  reminderSendMode === "now"
                    ? "bg-brand text-white border-brand"
                    : "border-slate-200 text-slate-600 hover:border-brand"
                }`}
              >
                📲 Enviar agora
              </button>
              <button
                type="button"
                onClick={() => setReminderSendMode("schedule")}
                className={`flex-1 py-2 rounded-xl text-sm font-medium border transition-colors ${
                  reminderSendMode === "schedule"
                    ? "bg-brand text-white border-brand"
                    : "border-slate-200 text-slate-600 hover:border-brand"
                }`}
              >
                ⏰ Agendar envio
              </button>
            </div>

            {reminderSendMode === "schedule" && (
              <div>
                <label className="label text-sm">Data e hora do envio</label>
                <input
                  type="datetime-local"
                  className="input"
                  value={reminderScheduledAt}
                  onChange={(e) => setReminderScheduledAt(e.target.value)}
                  min={new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)}
                />
                <p className="text-xs text-slate-400 mt-1">
                  O lembrete será enviado automaticamente no horário escolhido (±1 hora).
                </p>
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="label mb-0 text-sm">Mensagem</label>
                <button
                  type="button"
                  className="text-xs text-brand underline"
                  onClick={() =>
                    setReminderText(
                      isOverdue(reminderModal)
                        ? buildRecoveryMessage(reminderModal)
                        : msgLembrete(
                            reminderModal.client_name || "Cliente",
                            reminderModal.description?.trim() || "",
                            formatBRL(reminderModal.amount_cents),
                            profile?.pix_key || "",
                            profile?.msg_lembrete || null,
                            formatDate(reminderModal.due_date)
                          )
                    )
                  }
                >
                  Restaurar padrão
                </button>
              </div>
              <textarea
                className="input resize-none text-sm font-mono leading-relaxed"
                rows={7}
                value={reminderText}
                onChange={(e) => setReminderText(e.target.value)}
              />
              <p className="text-xs text-slate-400 mt-1">O que você vê aqui é exatamente o que o cliente receberá.</p>
            </div>
            <div className="flex gap-3">
              <button className="flex-1 btn border border-slate-200" onClick={() => setReminderModal(null)}>Cancelar</button>
              {reminderSendMode === "now" ? (
                <button
                  className="flex-1 btn-primary"
                  disabled={!reminderText.trim() || actionId === reminderModal.id + "-lembrete"}
                  onClick={() => doSend(reminderModal, reminderText, "lembrete")}
                >
                  {actionId === reminderModal.id + "-lembrete" ? "Enviando..." : "📲 Enviar agora"}
                </button>
              ) : (
                <button
                  className="flex-1 btn-primary"
                  disabled={!reminderScheduledAt || actionId === reminderModal.id + "-lembrete"}
                  onClick={() => scheduleReminder(reminderModal)}
                >
                  {actionId === reminderModal.id + "-lembrete" ? "Salvando..." : "⏰ Agendar"}
                </button>
              )}
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* ── Modal: enviar cobrança ──────────────────────────────────── */}
      {pixModal && (
        <ModalPortal>
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">📲 Enviar cobrança</h3>
              <button onClick={() => setPixModal(null)} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
            </div>
            <div className="bg-slate-50 rounded-xl p-3 text-sm space-y-0.5">
              <p className="font-medium text-slate-900">{pixModal.client_name}</p>
              <p className="text-slate-500">{pixModal.description} · <strong>{formatBRL(pixModal.amount_cents)}</strong></p>
              {pixModal.due_date && <p className="text-xs text-slate-400">Vence em {formatDate(pixModal.due_date)}</p>}
            </div>

            <div className="space-y-3">
              <p className="text-sm font-semibold text-slate-700">O que incluir na mensagem?</p>

              <label className={`flex items-start gap-3 cursor-pointer rounded-xl border p-3 transition-colors ${pixOptKey ? "border-brand bg-brand-light/30" : "border-slate-200"} ${!profile?.pix_key ? "opacity-50 cursor-not-allowed" : ""}`}>
                <input
                  type="checkbox"
                  checked={pixOptKey}
                  onChange={(e) => setPixOptKey(e.target.checked)}
                  className="w-4 h-4 mt-0.5 accent-brand"
                  disabled={!profile?.pix_key}
                />
                <span className="text-sm flex-1">
                  <span className="font-medium block">🔑 Chave Pix</span>
                  {profile?.pix_key
                    ? <span className="text-xs text-slate-500 font-mono mt-0.5 block break-all">{profile.pix_key}</span>
                    : <span className="text-xs text-red-400 mt-0.5 block">Não cadastrada — configure nas Configurações</span>
                  }
                </span>
              </label>

              <label className={`flex items-start gap-3 cursor-pointer rounded-xl border p-3 transition-colors ${pixOptLink ? "border-brand bg-brand-light/30" : "border-slate-200"} ${!profile?.payment_link ? "opacity-50 cursor-not-allowed" : ""}`}>
                <input
                  type="checkbox"
                  checked={pixOptLink}
                  onChange={(e) => setPixOptLink(e.target.checked)}
                  className="w-4 h-4 mt-0.5 accent-brand"
                  disabled={!profile?.payment_link}
                />
                <span className="text-sm flex-1">
                  <span className="font-medium block">🔗 Link de pagamento</span>
                  {profile?.payment_link
                    ? <span className="text-xs text-slate-500 mt-0.5 block truncate">{profile.payment_link}</span>
                    : <span className="text-xs text-slate-400 mt-0.5 block">Configure nas Configurações</span>
                  }
                </span>
              </label>
            </div>

            {/* Prévia */}
            <div>
              <p className="text-xs font-semibold text-slate-500 mb-1.5">Prévia:</p>
              <pre className="text-xs bg-green-50 border border-green-200 rounded-xl p-3 whitespace-pre-wrap font-sans leading-relaxed text-slate-700 max-h-44 overflow-y-auto">
                {buildPixMessage(pixModal)}
              </pre>
            </div>

            <div className="flex gap-3">
              <button className="flex-1 btn border border-slate-200" onClick={() => setPixModal(null)}>Cancelar</button>
              <button
                className="flex-1 btn-primary"
                disabled={(!pixOptKey && !pixOptLink) || actionId === pixModal.id + "-wa"}
                onClick={() => doSend(pixModal, buildPixMessage(pixModal), "pix")}
              >
                {actionId === pixModal.id + "-wa" ? "Enviando..." : "📲 Enviar pelo WhatsApp"}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* ── Modal: nova cobrança ──────────────────────────────────── */}
      {showModal && (
        <ModalPortal>
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md flex flex-col max-h-[92vh]">
            {/* Header fixo */}
            <div className="flex items-center justify-between px-5 pt-5 pb-3 border-b border-slate-100 shrink-0">
              <h3 className="font-bold text-slate-900 text-lg">Nova cobrança</h3>
              <button onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-600 text-xl">✕</button>
            </div>
            {/* Conteúdo rolável */}
            <div className="overflow-y-auto px-5 py-4 flex-1">
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2 relative">
                <label className="label">Nome do cliente</label>
                <input
                  className="input"
                  value={fClientName}
                  onChange={(e) => { setFClientName(e.target.value); setShowClientSuggestions(true); }}
                  onFocus={() => setShowClientSuggestions(true)}
                  onBlur={() => setTimeout(() => setShowClientSuggestions(false), 150)}
                  placeholder="Digite o nome ou busque um cliente cadastrado"
                  autoComplete="off"
                />
                {showClientSuggestions && clientSuggestions.length > 0 && (
                  <div className="absolute top-full left-0 right-0 z-20 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg overflow-hidden">
                    {clientSuggestions.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="w-full text-left px-3 py-2.5 hover:bg-slate-50 flex items-center justify-between gap-3 border-b border-slate-100 last:border-0"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setFClientName(c.name);
                          setFClientPhone(c.phone || "");
                          setShowClientSuggestions(false);
                        }}
                      >
                        <span className="text-sm font-medium text-slate-900">{c.name}</span>
                        {c.phone && <span className="text-xs text-slate-400 shrink-0">{c.phone}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="col-span-2">
                <label className="label">WhatsApp do cliente</label>
                <input className="input" value={fClientPhone} onChange={(e) => setFClientPhone(e.target.value)} placeholder="(11) 99999-8888" inputMode="tel" autoComplete="tel" />
                <p className="text-xs text-slate-400 mt-1">Internacional: use <span className="font-mono font-medium">+DDI número</span> (ex: <span className="font-mono">+1 212 5550100</span>)</p>
              </div>
              <div className="col-span-2">
                <label className="label">Descrição</label>
                <input className="input" value={fDescription} onChange={(e) => setFDescription(e.target.value)} placeholder="Corte + escova" />
              </div>
              <div>
                <label className="label">Valor (R$)</label>
                <input className="input" value={fAmount} onChange={(e) => setFAmount(e.target.value)} placeholder="80,00" inputMode="decimal" />
              </div>
              <div>
                <label className="label">Vencimento</label>
                <input className="input" type="date" value={fDueDate} onChange={(e) => setFDueDate(e.target.value)} />
              </div>
              <div className="col-span-2">
                <label className="label">Recorrência</label>
                <select className="input" value={fRecurrence} onChange={(e) => { setFRecurrence(e.target.value); setFRecurrenceMode("fixa"); setFRecurrenceTimes("1"); }}>
                  {Object.entries(RECURRENCE_LABELS).map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                </select>

                {fRecurrence !== "none" && (
                  <div className="mt-3 space-y-3">
                    {/* Fixa vs N vezes */}
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setFRecurrenceMode("fixa")}
                        className={`flex-1 py-2 rounded-xl text-sm font-medium border transition-colors ${
                          fRecurrenceMode === "fixa" ? "bg-brand text-white border-brand" : "border-slate-200 text-slate-600 hover:border-brand"
                        }`}
                      >
                        🔄 Fixa
                      </button>
                      <button
                        type="button"
                        onClick={() => setFRecurrenceMode("times")}
                        className={`flex-1 py-2 rounded-xl text-sm font-medium border transition-colors ${
                          fRecurrenceMode === "times" ? "bg-brand text-white border-brand" : "border-slate-200 text-slate-600 hover:border-brand"
                        }`}
                      >
                        🔢 Nº de vezes
                      </button>
                    </div>

                    {fRecurrenceMode === "times" && (
                      <div>
                        <label className="label">Total de cobranças (incluindo esta)</label>
                        <input
                          type="number"
                          min="1"
                          max="120"
                          className="input"
                          value={fRecurrenceTimes}
                          onChange={(e) => setFRecurrenceTimes(e.target.value)}
                          placeholder="Ex: 6"
                        />
                        <p className="text-xs text-slate-400 mt-1">Ex: 6 = esta + 5 próximas cobranças geradas automaticamente.</p>
                      </div>
                    )}

                    {(() => {
                      const info = getRecurrenceInfo(fDueDate, fRecurrence);
                      if (!info) return null;
                      const limit = fRecurrenceMode === "times" ? parseInt(fRecurrenceTimes) || 1 : null;
                      const previewDates = limit ? info.nextDates.slice(0, limit - 1) : info.nextDates;
                      return (
                        <div className="bg-brand-light border border-brand/20 rounded-xl p-3 space-y-2">
                          <p className="text-sm font-medium text-brand-dark">
                            🔁 {info.label}{limit ? ` · ${limit}x no total` : " (indefinida)"}
                          </p>
                          {previewDates.length > 0 && (
                            <div className="space-y-1">
                              <p className="text-xs text-slate-500 font-medium">Próximas cobranças geradas:</p>
                              <div className="flex flex-wrap gap-1.5">
                                {previewDates.map((d, i) => (
                                  <span key={i} className="text-xs bg-white border border-brand/30 text-brand-dark px-2 py-0.5 rounded-full font-mono">
                                    {d}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                          <p className="text-xs text-slate-400">Gerada automaticamente ao marcar cada pagamento como pago.</p>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
              <div className="col-span-2 border-t border-slate-100 pt-3">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input type="checkbox" checked={fAutoReminder} onChange={(e) => setFAutoReminder(e.target.checked)} className="w-4 h-4 accent-brand" />
                  <span className="text-sm font-medium text-slate-700">🔔 Agendar lembrete automático</span>
                </label>
                {fAutoReminder && (
                  <div className="mt-3">
                    <label className="label">Data e hora do envio</label>
                    <input className="input" type="datetime-local" value={fScheduledAt} onChange={(e) => setFScheduledAt(e.target.value)} />
                    <p className="text-xs text-slate-400 mt-1">O sistema enviará o lembrete via WhatsApp automaticamente nesse horário.</p>
                  </div>
                )}
              </div>
            </div>{/* fim grid */}
            </div>{/* fim scroll */}
            {/* Rodapé fixo com botão */}
            <div className="px-5 pb-5 pt-3 border-t border-slate-100 shrink-0 space-y-3">
              {fError && (
                <div className="bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-xs text-red-700 font-medium">
                  ❌ {fError}
                </div>
              )}
              <button className="btn-primary w-full" onClick={criarCobranca} disabled={fSaving}>
                {fSaving ? "Criando..." : "Criar cobrança"}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
