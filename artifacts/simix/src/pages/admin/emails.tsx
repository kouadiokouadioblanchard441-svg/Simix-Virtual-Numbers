import { useState, useEffect, useRef } from "react";
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AdminGuard } from "@/components/admin-guard";
import { AdminLayout } from "@/components/admin-layout";
import { adminApi } from "@/lib/admin-api";
import { useToast } from "@/hooks/use-toast";
import { motion, AnimatePresence } from "framer-motion";
import {
  Mail, Send, Users, Globe, Loader2, BarChart3, CheckCircle2,
  XCircle, Eye, EyeOff, ChevronDown, ChevronRight, AlertCircle,
  Shield, Gift, Star, Megaphone, Info, Zap, Clock, Settings,
  Search, X, UserCheck, UserX, FlaskConical, RefreshCw,
} from "lucide-react";
import { cn } from "@/lib/utils";

const TEMPLATE_TYPES = [
  { value: "amoin_monthly", label: "Amoin", icon: Megaphone, color: "text-violet-400", accent: "#8b5cf6" },
  { value: "info",         label: "Information", icon: Info,      color: "text-violet-400", accent: "#7c3aed" },
  { value: "security",     label: "Sécurité",    icon: Shield,    color: "text-red-400",    accent: "#ef4444" },
  { value: "bonus",        label: "Bonus",       icon: Gift,      color: "text-green-400",  accent: "#22c55e" },
  { value: "promotion",    label: "Promotion",   icon: Star,      color: "text-yellow-400", accent: "#f59e0b" },
  { value: "system",       label: "Système",     icon: Zap,       color: "text-blue-400",   accent: "#3b82f6" },
  { value: "announcement", label: "Annonce",     icon: Megaphone, color: "text-purple-400", accent: "#a855f7" },
];

const EMAIL_TEMPLATES = [
  {
    type: "announcement",
    subject: "🚀 Grande nouveauté sur Simix !",
    body: "Bonjour,\n\nNous sommes ravis de vous annoncer une nouvelle fonctionnalité exclusive sur Simix.\n\nDécouvrez dès maintenant toutes nos dernières mises à jour et profitez d'une expérience encore plus fluide et sécurisée.\n\nMerci de votre confiance.\n\nL'équipe Simix",
  },
  {
    type: "promotion",
    subject: "🎁 Offre exclusive — 48h seulement",
    body: "Bonjour,\n\nPendant les prochaines 48h, bénéficiez d'une offre exceptionnelle sur la plateforme Simix.\n\nConnectez-vous maintenant pour en profiter avant que l'offre expire !\n\nBonne journée,\nL'équipe Simix",
  },
  {
    type: "security",
    subject: "🔐 Alerte sécurité — Action requise",
    body: "Bonjour,\n\nNous avons détecté une activité inhabituelle sur votre compte Simix.\n\nPour votre sécurité, nous vous recommandons de :\n1. Changer votre mot de passe immédiatement\n2. Activer la double authentification\n3. Vérifier vos transactions récentes\n\nSi vous n'êtes pas à l'origine de cette activité, contactez-nous immédiatement.\n\nL'équipe Sécurité Simix",
  },
  {
    type: "bonus",
    subject: "💰 Bonus crédité sur votre compte !",
    body: "Bonjour,\n\nBonne nouvelle ! Un bonus vient d'être crédité sur votre compte Simix.\n\nConnectez-vous pour voir le montant et commencer à en profiter dès maintenant !\n\nMerci pour votre fidélité,\nL'équipe Simix",
  },
];

type Recipient = { id: string; fullName: string; email: string; phone?: string; status: string };

function timeAgo(d: string) {
  const diff = Date.now() - new Date(d).getTime();
  if (diff < 60000) return "À l'instant";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}min`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h`;
  return new Date(d).toLocaleDateString("fr-FR");
}

function statusBadge(status: string) {
  switch (status) {
    case "sent": return <span className="flex items-center gap-1 text-green-400 text-[10px] font-semibold"><CheckCircle2 className="w-3 h-3" />Envoyé</span>;
    case "sending": return <span className="flex items-center gap-1 text-emerald-400 text-[10px] font-semibold"><Loader2 className="w-3 h-3 animate-spin" />En cours</span>;
    case "failed": return <span className="flex items-center gap-1 text-red-400 text-[10px] font-semibold"><XCircle className="w-3 h-3" />Échec</span>;
    default: return <span className="flex items-center gap-1 text-zinc-400 text-[10px] font-semibold"><Clock className="w-3 h-3" />En attente</span>;
  }
}

/* ── Stats ─────────────────────────────────────────────── */
function StatsSection() {
  const { data } = useQuery({
    queryKey: ["email-stats"],
    queryFn: () => adminApi.getEmailStats(),
    refetchInterval: 30000,
  });

  return (
    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
      {[
        { label: "Campagnes", value: data?.totalCampaigns ?? 0, icon: Mail, color: "text-white", bg: "bg-violet-500/10 border-violet-500/20" },
        { label: "Emails envoyés", value: data?.totalSent ?? 0, icon: CheckCircle2, color: "text-white", bg: "bg-green-500/10 border-green-500/20" },
        { label: "En attente automatique", value: data?.totalPending ?? 0, icon: Clock, color: "text-amber-400", bg: "bg-amber-500/10 border-amber-500/20" },
        { label: "Échecs", value: data?.totalFailed ?? 0, icon: XCircle, color: "text-red-400", bg: "bg-red-500/10 border-red-500/20" },
        {
          label: "Fournisseur email",
          value: data?.emailConfigured ? "✓ Actif" : "⚠ Absent",
          icon: Settings,
          color: data?.emailConfigured ? "text-green-400" : "text-yellow-400",
          bg: data?.emailConfigured ? "bg-green-500/10 border-green-500/20" : "bg-yellow-500/10 border-yellow-500/20",
        },
      ].map(c => (
        <div key={c.label} className={cn("rounded-2xl border p-4 flex flex-col gap-1.5", c.bg)}>
          <c.icon className={cn("w-4 h-4", c.color)} />
          <div className={cn("text-xl font-bold", c.color)}>
            {typeof c.value === "number" ? c.value.toLocaleString() : c.value}
          </div>
          <div className="text-xs text-zinc-400">{c.label}</div>
        </div>
      ))}
    </div>
  );
}

/* ── User Selector (specific mode) ─────────────────────── */
function UserSelector({
  selectedIds,
  onToggle,
  onSelectAll,
  onClear,
}: {
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  onSelectAll: (ids: string[]) => void;
  onClear: () => void;
}) {
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const loadingNextPageRef = useRef(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const {
    data,
    isLoading,
    isError,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = useInfiniteQuery({
    queryKey: ["email-recipients", debouncedSearch],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => adminApi.getEmailRecipients({
      search: debouncedSearch || undefined,
      limit: 50,
      offset: pageParam,
    }),
    getNextPageParam: lastPage => {
      const nextOffset = lastPage.offset + lastPage.recipients.length;
      return lastPage.hasMore && lastPage.recipients.length > 0 ? nextOffset : undefined;
    },
    staleTime: 10000,
  });

  const recipientPages = data?.pages ?? [];
  const recipients = recipientPages.flatMap(page => page.recipients);
  const totalRecipients = recipientPages[0]?.total ?? 0;

  const loadNextPage = () => {
    if (!hasNextPage || isFetchingNextPage || loadingNextPageRef.current) return;
    loadingNextPageRef.current = true;
    void fetchNextPage().finally(() => {
      loadingNextPageRef.current = false;
    });
  };

  return (
    <div className="rounded-2xl border border-zinc-700/50 overflow-hidden mt-2">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 bg-zinc-800/60 border-b border-zinc-700/40">
        <div className="min-w-0">
          <span className="text-sm text-white font-semibold flex items-center gap-2">
            <UserCheck className="w-4 h-4 text-violet-400" />
            Sélectionner des destinataires
          </span>
          <p className="text-[10px] text-zinc-500 mt-1" data-testid="text-email-recipient-count">
            {recipients.length.toLocaleString("fr-FR")} / {totalRecipients.toLocaleString("fr-FR")} chargés
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => onSelectAll(recipients.map(r => r.id))}
            disabled={recipients.length === 0}
            data-testid="button-select-email-recipients"
            className="text-xs text-violet-400 hover:text-violet-300 bg-violet-500/10 border border-violet-500/20 px-2.5 py-1 rounded-lg transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {hasNextPage ? "Sélectionner les chargés" : "Tout sélectionner"}
          </button>
          {selectedIds.size > 0 && (
            <button
              onClick={onClear}
              data-testid="button-clear-email-recipients"
              className="text-xs text-zinc-400 hover:text-white bg-zinc-700/40 border border-zinc-600/30 px-2.5 py-1 rounded-lg transition-all"
            >
              Tout désélectionner
            </button>
          )}
        </div>
      </div>

      {/* Search */}
      <div className="px-4 py-3 border-b border-zinc-700/30 bg-zinc-800/30">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-500" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Rechercher par nom, email ou téléphone…"
            data-testid="input-email-recipient-search"
            className="w-full bg-zinc-700/60 text-white text-sm rounded-xl pl-9 pr-4 py-2 outline-none border border-zinc-600/40 focus:border-violet-500/60 placeholder-zinc-500"
          />
          {search && (
            <button onClick={() => setSearch("")} data-testid="button-clear-email-recipient-search" className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white">
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* List */}
      <div
        className="max-h-64 overflow-y-auto"
        onScroll={event => {
          const element = event.currentTarget;
          if (element.scrollHeight - element.scrollTop - element.clientHeight <= 40) loadNextPage();
        }}
      >
        {isLoading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="w-5 h-5 animate-spin text-violet-400" />
          </div>
        ) : isError ? (
          <div className="text-center py-8 text-red-400 text-sm" role="alert" data-testid="error-email-recipients">
            Impossible de charger les utilisateurs. Réessayez dans un instant.
          </div>
        ) : recipients.length === 0 ? (
          <div className="text-center py-8">
            <UserX className="w-8 h-8 text-zinc-600 mx-auto mb-2" />
            <p className="text-zinc-500 text-sm" data-testid="empty-email-recipients">Aucun utilisateur trouvé</p>
            {search && <p className="text-zinc-600 text-xs mt-1">Essayez avec un autre terme</p>}
          </div>
        ) : (
          recipients.map(r => {
            const selected = selectedIds.has(r.id);
            return (
              <button
                key={r.id}
                onClick={() => onToggle(r.id)}
                data-testid={`button-toggle-email-recipient-${r.id}`}
                className={cn(
                  "w-full flex items-center gap-3 px-4 py-2.5 border-b border-zinc-800/50 last:border-0 text-left transition-all",
                  selected ? "bg-violet-500/10" : "hover:bg-zinc-700/30"
                )}
              >
                {/* Checkbox */}
                <div className={cn(
                  "w-4 h-4 rounded-md border flex items-center justify-center flex-shrink-0 transition-all",
                  selected ? "bg-violet-600 border-violet-500" : "border-zinc-600"
                )}>
                  {selected && <CheckCircle2 className="w-3 h-3 text-white" />}
                </div>
                {/* Avatar */}
                <div className="w-7 h-7 rounded-full bg-gradient-to-br from-violet-600 to-indigo-600 flex items-center justify-center flex-shrink-0">
                  <span className="text-white text-xs font-bold">
                    {(r.fullName?.[0] ?? r.email[0]).toUpperCase()}
                  </span>
                </div>
                {/* Info */}
                <div className="flex-1 min-w-0">
                  <p className="text-white text-xs font-semibold truncate">{r.fullName}</p>
                  <p className="text-zinc-500 text-[10px] truncate">{r.email}</p>
                </div>
                {/* Status */}
                <span className={cn(
                  "text-[10px] font-semibold px-2 py-0.5 rounded-full",
                  r.status === "Premium" ? "text-yellow-400 bg-yellow-400/10" : "text-zinc-400 bg-zinc-700/50"
                )}>
                  {r.status}
                </span>
              </button>
            );
          })
        )}
        {isFetchingNextPage && (
          <div className="flex justify-center py-3" aria-label="Chargement d’autres utilisateurs" data-testid="loading-more-email-recipients">
            <Loader2 className="w-4 h-4 animate-spin text-violet-400" />
          </div>
        )}
        {!isLoading && !isError && recipients.length > 0 && !hasNextPage && (
          <p className="text-center text-[10px] text-zinc-600 py-2" data-testid="end-email-recipients">
            Fin de la liste
          </p>
        )}
      </div>

      {/* Footer */}
      {selectedIds.size > 0 && (
        <div className="px-4 py-2.5 bg-violet-500/10 border-t border-violet-500/20">
          <p className="text-violet-300 text-xs font-semibold">
            {selectedIds.size} destinataire{selectedIds.size > 1 ? "s" : ""} sélectionné{selectedIds.size > 1 ? "s" : ""}
          </p>
        </div>
      )}
    </div>
  );
}

/* ── Compose ─────────────────────────────────────────────── */
function ComposeForm() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [templateType, setTemplateType] = useState("info");
  const [recipientsType, setRecipientsType] = useState<"all" | "specific">("all");
  const [showPreview, setShowPreview] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  /* Count eligible users for "all" mode */
  const { data: allRecipientsData } = useQuery({
    queryKey: ["email-recipients-count"],
    queryFn: () => adminApi.getEmailRecipients({ limit: 200 }),
    staleTime: 30000,
  });
  const allCount = allRecipientsData?.total ?? 0;

  const sendMutation = useMutation({
    mutationFn: () => adminApi.sendEmailCampaign({
      subject,
      body,
      templateType,
      recipientsType,
      userIds: recipientsType === "specific" ? Array.from(selectedIds) : undefined,
    }),
    onSuccess: (data) => {
      toast({
        title: "📧 Campagne lancée !",
        description: `Envoi en cours pour ${data.totalRecipients} destinataire(s)…`,
      });
      setSubject(""); setBody(""); setSelectedIds(new Set());
      qc.invalidateQueries({ queryKey: ["email-campaigns"] });
      qc.invalidateQueries({ queryKey: ["email-stats"] });
    },
    onError: (e: Error) => toast({
      title: "Échec de l'envoi",
      description: e.message,
      variant: "destructive",
    }),
  });

  const canSend = !!subject.trim() && !!body.trim() &&
    (recipientsType === "all" ? true : selectedIds.size > 0);

  const applyTemplate = (t: typeof EMAIL_TEMPLATES[0]) => {
    setTemplateType(t.type);
    setSubject(t.subject);
    setBody(t.body);
    setShowTemplates(false);
  };

  const accent = TEMPLATE_TYPES.find(t => t.value === templateType)?.accent ?? "#7c3aed";

  return (
    <div className="bg-zinc-800/40 border border-zinc-700/40 rounded-2xl p-5 space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-white font-semibold flex items-center gap-2">
          <Send className="w-4 h-4 text-violet-400" />
          Nouvelle campagne email
        </h3>
        <div className="flex gap-2">
          <button
            onClick={() => setShowTemplates(v => !v)}
            className="flex items-center gap-1.5 text-xs text-violet-400 hover:text-violet-300 bg-violet-500/10 border border-violet-500/20 px-3 py-1.5 rounded-lg transition-all"
          >
            Templates {showTemplates ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          </button>
          <button
            onClick={() => setShowPreview(v => !v)}
            className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white bg-zinc-700/40 border border-zinc-600/30 px-3 py-1.5 rounded-lg transition-all"
          >
            {showPreview ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
            {showPreview ? "Masquer aperçu" : "Aperçu"}
          </button>
        </div>
      </div>

      {/* Templates */}
      <AnimatePresence>
        {showTemplates && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="grid grid-cols-1 sm:grid-cols-2 gap-2 overflow-hidden"
          >
            {EMAIL_TEMPLATES.map((t, i) => {
              const ti = TEMPLATE_TYPES.find(x => x.value === t.type)!;
              return (
                <button key={i} onClick={() => applyTemplate(t)}
                  className="text-left p-3 rounded-xl bg-zinc-700/40 hover:bg-zinc-700/70 border border-zinc-600/30 hover:border-violet-500/30 transition-all"
                >
                  <div className={cn("text-xs font-semibold mb-0.5 flex items-center gap-1.5", ti.color)}>
                    <ti.icon className="w-3 h-3" /> {t.subject}
                  </div>
                  <div className="text-[11px] text-zinc-500 line-clamp-1">{t.body}</div>
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Template type */}
      <div>
        <label className="text-xs text-zinc-400 mb-2 block font-medium">Type de campagne</label>
        <div className="flex flex-wrap gap-2">
          {TEMPLATE_TYPES.map(t => (
            <button key={t.value} onClick={() => setTemplateType(t.value)}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border transition-all",
                templateType === t.value
                  ? "bg-violet-600/30 text-violet-300 border-violet-500/50"
                  : "border-zinc-700/50 text-zinc-500 hover:text-zinc-300"
              )}
            >
              <t.icon className="w-3.5 h-3.5" /> {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Subject */}
      <div>
        <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Sujet *</label>
        <input
          value={subject}
          onChange={e => setSubject(e.target.value)}
          placeholder="Ex : 🎉 Nouvelle offre exclusive sur Simix !"
          className="w-full bg-zinc-700/60 text-white text-sm rounded-xl px-3 py-2.5 outline-none border border-zinc-600/40 focus:border-violet-500/60"
        />
      </div>

      {/* Body */}
      <div>
        <label className="text-xs text-zinc-400 mb-1.5 block font-medium">Contenu du mail *</label>
        <textarea
          value={body}
          onChange={e => setBody(e.target.value)}
          rows={7}
          placeholder={"Rédigez le contenu de votre email ici…\n\nConseils :\n- Soyez clair et concis\n- Personnalisez votre message\n- Ajoutez un appel à l'action"}
          className="w-full bg-zinc-700/60 text-white text-sm rounded-xl px-3 py-2.5 outline-none border border-zinc-600/40 focus:border-violet-500/60 resize-y"
        />
        <p className="text-[11px] text-zinc-500 mt-1">Le contenu sera mis en page avec le template Simix professionnel</p>
      </div>

      {/* HTML Preview */}
      <AnimatePresence>
        {showPreview && subject && body && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden rounded-xl border border-zinc-600/40"
          >
            <div className="px-3 py-2 bg-zinc-700/40 border-b border-zinc-600/40 flex items-center gap-2">
              <Eye className="w-3.5 h-3.5 text-violet-400" />
              <span className="text-xs text-zinc-400 font-medium">Aperçu de l'email</span>
            </div>
            <div className="max-h-96 overflow-y-auto bg-[#f1f1f1] p-4 font-[Arial,Helvetica,sans-serif]">
              <div className="mx-auto max-w-[600px]">
                <div className="px-1 pb-3 text-left text-sm font-bold text-[#3977c7]">simix</div>
                <div className="overflow-hidden rounded-[18px] bg-white">
                  <div className="px-6 py-8">
                    <h2 className="mb-5 text-[27px] font-bold leading-tight tracking-tight text-[#111111]">{subject}</h2>
                    <p className="whitespace-pre-wrap text-base leading-6 text-[#202124]">{body}</p>
                  </div>
                </div>
                <div className="px-1 pt-4 text-left text-xs text-[#737373]">L'équipe Simix</div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Recipients */}
      <div>
        <label className="text-xs text-zinc-400 mb-2 block font-medium">Destinataires</label>
        <div className="flex gap-2">
          {[
            { value: "all",      label: "Tous les utilisateurs", icon: Globe },
            { value: "specific", label: "Sélection manuelle",    icon: Users },
          ].map(r => (
            <button key={r.value} onClick={() => setRecipientsType(r.value as "all" | "specific")}
              className={cn(
                "flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl text-xs font-medium border transition-all",
                recipientsType === r.value
                  ? "bg-violet-600 border-violet-500 text-white shadow-lg shadow-violet-500/20"
                  : "border-zinc-700/50 text-zinc-500 hover:text-zinc-300"
              )}
            >
              <r.icon className="w-3.5 h-3.5" /> {r.label}
            </button>
          ))}
        </div>

        {recipientsType === "all" && (
          <p className="text-[11px] text-zinc-400 mt-1.5 flex items-center gap-1.5">
            <Users className="w-3 h-3 text-violet-400" />
            {allCount > 0 ? (
              <span><span className="text-violet-300 font-semibold">{allCount}</span> utilisateur{allCount > 1 ? "s" : ""} avec email enregistré (non bloqués)</span>
            ) : (
              <span className="text-yellow-400">Chargement du nombre d'utilisateurs…</span>
            )}
          </p>
        )}

        {recipientsType === "specific" && (
          <UserSelector
            selectedIds={selectedIds}
            onToggle={id => {
              setSelectedIds(prev => {
                const next = new Set(prev);
                if (next.has(id)) next.delete(id); else next.add(id);
                return next;
              });
            }}
            onSelectAll={ids => setSelectedIds(previous => new Set([...previous, ...ids]))}
            onClear={() => setSelectedIds(new Set())}
          />
        )}
      </div>

      {/* Send button */}
      <button
        onClick={() => sendMutation.mutate()}
        disabled={sendMutation.isPending || !canSend}
        className="w-full flex items-center justify-center gap-2 px-5 py-3.5 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white font-bold text-sm transition-all disabled:opacity-40 disabled:cursor-not-allowed shadow-lg shadow-violet-500/20"
      >
        {sendMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
        {recipientsType === "all"
          ? `🚀 Envoyer à tous (${allCount} utilisateurs)`
          : selectedIds.size > 0
            ? `🎯 Envoyer à ${selectedIds.size} sélectionné${selectedIds.size > 1 ? "s" : ""}`
            : "🎯 Sélectionnez des destinataires"}
      </button>
    </div>
  );
}

/* ── Live progress bar for a campaign currently sending ──── */
function LiveProgress({ campaignId, onDone }: { campaignId: string; onDone: () => void }) {
  const doneNotifiedRef = useRef(false);
  const { data } = useQuery({
    queryKey: ["campaign-progress", campaignId],
    queryFn:  () => adminApi.getCampaignProgress(campaignId),
    refetchInterval: 2000,
  });

  useEffect(() => {
    if (data?.isDone && !doneNotifiedRef.current) {
      doneNotifiedRef.current = true;
      onDone();
    } else if (!data?.isDone) {
      doneNotifiedRef.current = false;
    }
  }, [data?.isDone, onDone]);

  const pct       = data?.percentDone ?? 0;
  const sent      = data?.sentCount ?? 0;
  const failed    = data?.failedCount ?? 0;
  const pending   = data?.pendingCount ?? 0;
  const queued    = data?.queuedCount ?? 0;
  const total     = data?.totalRecipients ?? 0;
  const processed = data?.processedCount ?? 0;

  /* Only estimate the initial dispatch; quota retries follow provider reset timing. */
  const remaining = total - processed;
  const etaSec    = data?.status === "sending" && queued === 0 && remaining > 0
    ? Math.ceil(remaining / 8.3)
    : 0;
  const etaLabel  = etaSec > 60
    ? `~${Math.ceil(etaSec / 60)} min`
    : etaSec > 0 ? `~${etaSec}s` : "";
  const nextRetryLabel = data?.nextRetryAt
    ? new Date(data.nextRetryAt).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })
    : null;

  return (
    <div className="mt-2 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
        <span className={data?.status === "pending" ? "text-amber-300 font-semibold" : "text-violet-300 font-semibold"}>
          {data?.status === "pending" ? "En attente de reprise automatique" : "Envoi initial en cours"}
        </span>
        {nextRetryLabel && (
          <span className="text-zinc-500">Prochaine tentative prévue : {nextRetryLabel}</span>
        )}
      </div>
      {/* Animated striped progress bar */}
      <div className="relative h-2 bg-zinc-700 rounded-full overflow-hidden">
        <motion.div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{
            background: "linear-gradient(90deg,#7c3aed,#a78bfa,#7c3aed)",
            backgroundSize: "200% 100%",
          }}
          animate={{ width: `${pct}%`, backgroundPosition: ["0% 0%", "200% 0%"] }}
          transition={{ width: { duration: 0.6, ease: "easeOut" }, backgroundPosition: { repeat: Infinity, duration: 1.5, ease: "linear" } }}
        />
      </div>
      <div className="flex items-center justify-between text-[10px] text-zinc-500">
        <span className="flex items-center gap-2">
          <Loader2 className="w-3 h-3 animate-spin text-violet-400" />
          <span className="text-violet-300 font-semibold">{processed}/{total}</span>
          {sent > 0 && <span className="text-green-400">{sent} envoyés</span>}
          {pending > 0 && <span className="text-amber-400">{pending} en attente</span>}
            {queued > 0 && <span className="text-amber-300">{queued} en file persistante</span>}
          {failed > 0 && <span className="text-red-400">{failed} échecs</span>}
        </span>
        <span className="font-mono font-semibold text-violet-400">{pct}%{etaLabel && ` · ${etaLabel}`}</span>
      </div>
    </div>
  );
}

function CampaignProgressSection({
  campaigns,
  onDone,
}: {
  campaigns: Array<{ id: string; subject: string; status: string; totalRecipients: number }>;
  onDone: (campaignId: string) => void;
}) {
  if (campaigns.length === 0) return null;

  return (
    <section className="mx-4 mt-4 rounded-xl border border-violet-500/20 bg-violet-500/[0.04] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-white">Suivi des campagnes</h4>
          <p className="mt-0.5 text-[11px] text-zinc-500">Progression actualisée automatiquement</p>
        </div>
        <span className="rounded-full border border-violet-500/20 bg-violet-500/10 px-2.5 py-1 text-[10px] font-semibold text-violet-300">
          {campaigns.length} active{campaigns.length > 1 ? "s" : ""}
        </span>
      </div>
      <div className="space-y-3">
        {campaigns.map(campaign => (
          <div key={campaign.id} className="rounded-lg border border-zinc-700/40 bg-zinc-900/50 px-3 py-3">
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 truncate text-xs font-semibold text-white">{campaign.subject}</p>
              <span className="shrink-0 text-[10px] text-zinc-500">{campaign.totalRecipients} destinataires</span>
            </div>
            <LiveProgress
              campaignId={campaign.id}
              onDone={() => onDone(campaign.id)}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

/* ── Campaigns list ──────────────────────────────────────── */
function CampaignsList() {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const { data, isLoading, refetch } = useQuery({
    queryKey: ["email-campaigns"],
    queryFn:  () => adminApi.getEmailCampaigns({ limit: 100 }),
    refetchInterval: 15000,
  });

  const {
    data: logsData,
    isLoading: logsLoading,
    isError: logsError,
    hasNextPage: hasMoreLogs,
    isFetchingNextPage: loadingMoreLogs,
    fetchNextPage: fetchMoreLogs,
    refetch: refetchLogs,
  } = useInfiniteQuery({
    queryKey: ["email-logs", expandedId],
    queryFn: ({ pageParam }) => adminApi.getEmailCampaignLogs(expandedId!, {
      limit: 200,
      offset: pageParam,
    }),
    initialPageParam: 0,
    getNextPageParam: lastPage => lastPage.hasMore
      ? lastPage.offset + lastPage.logs.length
      : undefined,
    enabled: !!expandedId,
  });
  const campaignLogs = logsData?.pages.flatMap(page => page.logs) ?? [];
  const totalCampaignLogs = logsData?.pages[0]?.total ?? 0;

  const handleProgressDone = (campaignId: string) => {
    void queryClient.invalidateQueries({ queryKey: ["campaign-progress", campaignId] });
    void refetch();
  };

  if (isLoading) return <div className="flex justify-center py-8"><Loader2 className="w-5 h-5 animate-spin text-violet-400" /></div>;

  const campaigns = (data?.campaigns ?? []) as Array<{
    id: string; subject: string; templateType: string; status: string;
    sentCount: number; failedCount: number; totalRecipients: number;
    createdAt: string; sentAt?: string;
  }>;

  /* Continue polling while a campaign is being dispatched or waiting for quota reset */
  const hasActiveCampaign = campaigns.some(c => c.status === "sending" || c.status === "pending");
  const activeCampaigns = campaigns
    .filter(c => c.status === "sending" || c.status === "pending")
    .map(c => ({ id: c.id, subject: c.subject, status: c.status, totalRecipients: c.totalRecipients }));

  return (
    <div className="bg-zinc-800/40 border border-zinc-700/40 rounded-2xl overflow-hidden">
      <div className="px-5 py-4 border-b border-zinc-700/40 flex items-center justify-between">
        <h3 className="text-white font-semibold text-sm flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-violet-400" />
          Historique des campagnes
          {hasActiveCampaign && <span className="flex items-center gap-1 text-amber-400 text-xs font-normal ml-1"><Clock className="w-3 h-3" />Reprise automatique active</span>}
        </h3>
        <span className="text-xs text-zinc-500">{data?.total ?? 0} campagne(s)</span>
      </div>

      <CampaignProgressSection
        campaigns={activeCampaigns}
        onDone={handleProgressDone}
      />

      {!campaigns.length ? (
        <div className="text-center py-10">
          <Mail className="w-8 h-8 text-zinc-600 mx-auto mb-2" />
          <p className="text-zinc-500 text-sm">Aucune campagne envoyée</p>
          <p className="text-zinc-600 text-xs mt-1">Composez votre premier email ci-dessus</p>
        </div>
      ) : (
        <div className="divide-y divide-zinc-700/30">
          {campaigns.map(c => {
            const ti         = TEMPLATE_TYPES.find(t => t.value === c.templateType) ?? TEMPLATE_TYPES[0];
            const isExpanded = expandedId === c.id;
            const isSending  = c.status === "sending";
            const pendingCount = Math.max(0, c.totalRecipients - c.sentCount - c.failedCount);
            const successRate = c.totalRecipients > 0 ? Math.round((c.sentCount / c.totalRecipients) * 100) : 0;

            return (
              <div key={c.id}>
                <div
                  className="flex items-start gap-3 p-4 hover:bg-white/2 transition-colors cursor-pointer"
                  onClick={() => setExpandedId(isExpanded ? null : c.id)}
                >
                  <div className="w-9 h-9 rounded-xl bg-violet-500/15 flex items-center justify-center flex-shrink-0 mt-0.5">
                    {isSending
                      ? <Loader2 className="w-4 h-4 text-violet-400 animate-spin" />
                        : c.status === "pending"
                          ? <Clock className="w-4 h-4 text-amber-400" />
                      : <ti.icon className={cn("w-4 h-4", ti.color)} />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <p className="text-white text-sm font-semibold truncate">{c.subject}</p>
                      {statusBadge(c.status)}
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-zinc-500 flex-wrap">
                      <span className="flex items-center gap-1"><Users className="w-3 h-3" />{c.totalRecipients} destinataires</span>
                      {!isSending && <span className="flex items-center gap-1 text-green-400"><CheckCircle2 className="w-3 h-3" />{c.sentCount} envoyés</span>}
                      {!isSending && pendingCount > 0 && <span className="flex items-center gap-1 text-amber-400"><Clock className="w-3 h-3" />{pendingCount} en attente automatique</span>}
                      {!isSending && c.failedCount > 0 && <span className="flex items-center gap-1 text-red-400"><XCircle className="w-3 h-3" />{c.failedCount} échecs</span>}
                      <span>{timeAgo(c.createdAt)}</span>
                    </div>

                    {/* Static success bar once done */}
                    {c.status === "sent" && c.totalRecipients > 0 && (
                      <div className="mt-1.5 flex items-center gap-2">
                        <div className="flex-1 h-1.5 bg-zinc-700 rounded-full overflow-hidden">
                          <div className="h-full bg-green-500 rounded-full transition-all" style={{ width: `${successRate}%` }} />
                        </div>
                        <span className="text-[10px] text-zinc-500">{successRate}%</span>
                      </div>
                    )}
                  </div>
                  <ChevronRight className={cn("w-4 h-4 text-zinc-600 flex-shrink-0 mt-1 transition-transform", isExpanded && "rotate-90")} />
                </div>

                <AnimatePresence>
                  {isExpanded && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: "auto", opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      className="overflow-hidden"
                    >
                      <div className="px-4 pb-4 bg-zinc-900/40">
                        <div className="rounded-xl border border-zinc-700/40 overflow-hidden">
                          <div className="px-3 py-2 bg-zinc-800/60 border-b border-zinc-700/30 text-xs text-zinc-400 font-medium">
                            Détail des envois · {campaignLogs.length} / {totalCampaignLogs}
                          </div>
                          <div className="max-h-48 overflow-y-auto">
                            {logsLoading ? (
                              <div className="flex justify-center py-4">
                                <Loader2 className="w-4 h-4 animate-spin text-violet-400" />
                              </div>
                            ) : logsError ? (
                              <div className="py-4 text-center text-red-400 text-xs">
                                Impossible de charger les destinataires.
                                <button
                                  onClick={() => void refetchLogs()}
                                  className="ml-2 underline hover:text-red-300"
                                >
                                  Réessayer
                                </button>
                              </div>
                            ) : campaignLogs.length === 0 ? (
                              <div className="py-4 text-center text-zinc-500 text-xs">Aucun log disponible</div>
                            ) : (
                              campaignLogs.map(log => (
                                <div key={log.id} className="flex items-center gap-3 px-3 py-2 border-b border-zinc-800/60 last:border-0">
                                  {log.status === "sent"
                                    ? <CheckCircle2 className="w-3.5 h-3.5 text-green-400 flex-shrink-0" />
                                    : log.status === "pending"
                                      ? <Clock className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                                      : <XCircle className="w-3.5 h-3.5 text-red-400 flex-shrink-0" />}
                                  <span className="text-xs text-white flex-1 truncate">{log.fullName ?? log.email}</span>
                                  <span className="text-[10px] text-zinc-500 truncate">{log.email}</span>
                                  {log.error && <span className="text-[10px] text-red-400 truncate max-w-[120px]">{log.error}</span>}
                                </div>
                              ))
                            )}
                          </div>
                          {!logsLoading && !logsError && totalCampaignLogs > 0 && (
                            <div className="flex items-center justify-between gap-3 px-3 py-2 bg-zinc-800/40 border-t border-zinc-700/30">
                              <span className="text-[10px] text-zinc-500">
                                {hasMoreLogs
                                  ? `${campaignLogs.length} sur ${totalCampaignLogs} destinataires affichés`
                                  : `Tous les ${totalCampaignLogs} destinataires sont affichés`}
                              </span>
                              {hasMoreLogs && (
                                <button
                                  onClick={() => void fetchMoreLogs()}
                                  disabled={loadingMoreLogs}
                                  className="text-xs text-violet-300 hover:text-violet-200 disabled:opacity-50"
                                >
                                  {loadingMoreLogs ? "Chargement…" : "Charger les suivants"}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── Resend config warning ─────────────────────────────── */
function EmailProviderWarning() {
  const { data } = useQuery({ queryKey: ["email-stats"], queryFn: () => adminApi.getEmailStats() });
  if (data?.emailConfigured) return null;

  return (
    <div className="flex items-start gap-3 p-4 rounded-2xl bg-yellow-500/10 border border-yellow-500/20">
      <AlertCircle className="w-5 h-5 text-yellow-400 flex-shrink-0 mt-0.5" />
      <div>
        <p className="text-yellow-300 text-sm font-semibold">Aucun fournisseur email actif</p>
        <p className="text-yellow-400/70 text-xs mt-0.5 leading-relaxed">
          Activez au moins un fournisseur dans <strong>Fournisseurs Email</strong>.
          Les campagnes utiliseront automatiquement sa clé chiffrée, sa priorité et les fournisseurs de secours configurés dans le panneau.
        </p>
      </div>
    </div>
  );
}

type AmoinConfig = {
  enabled: boolean;
  paymentFollowupsEnabled: boolean;
  paymentFollowupHours: number;
  monthlyCampaignsEnabled: boolean;
  monthlyDailyLimit: number;
  groqModel: string;
};

function AmoinControlPanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState<AmoinConfig | null>(null);
  const [groqApiKeyDraft, setGroqApiKeyDraft] = useState("");
  const { data, isLoading, isError } = useQuery({
    queryKey: ["amoin-config"],
    queryFn: () => adminApi.getAmoinConfig(),
    refetchInterval: 30000,
  });

  useEffect(() => {
    if (data) setForm(data.config);
  }, [data]);

  const saveMutation = useMutation({
    mutationFn: (input: { config: AmoinConfig; groqApiKey?: string }) => adminApi.updateAmoinConfig({
      ...input.config,
      ...(input.groqApiKey ? { groqApiKey: input.groqApiKey } : {}),
    }),
    onSuccess: (_result, input) => {
      if (input.groqApiKey) setGroqApiKeyDraft("");
      toast({ title: "Configuration d’Amoin enregistrée" });
      void qc.invalidateQueries({ queryKey: ["amoin-config"] });
    },
    onError: (error: Error) => {
      toast({
        title: "Configuration non enregistrée",
        description: error.message,
        variant: "destructive",
      });
      void qc.invalidateQueries({ queryKey: ["amoin-config"] });
    },
  });

  const update = <K extends keyof AmoinConfig>(key: K, value: AmoinConfig[K]) => {
    setForm(current => current ? { ...current, [key]: value } : current);
  };
  const ready = !!data?.readiness.encryptionConfigured
    && !!data?.readiness.groqConfigured
    && !!data?.readiness.emailConfigured
    && !!data.availableGroqModels.some(model => model.id === form?.groqModel);
  const selectedGroqModelAvailable = !!data?.availableGroqModels.some(model => model.id === form?.groqModel);
  const canEnable = !!data?.readiness.encryptionConfigured
    && (!!data?.readiness.groqKeyConfigured || !!groqApiKeyDraft.trim())
    && selectedGroqModelAvailable
    && !!data?.readiness.emailConfigured;
  const monthlyProgress = data?.stats.monthlyProgress;
  const monthlyTarget = monthlyProgress
    ? monthlyProgress.campaignExists ? monthlyProgress.total : monthlyProgress.eligibleAccounts
    : 0;
  const monthlyPercent = monthlyTarget > 0
    ? Math.min(100, Math.round((monthlyProgress!.sent / monthlyTarget) * 100))
    : 0;
  const saveConfig = (config: AmoinConfig, includeDraftKey = true) => {
    saveMutation.mutate({
      config,
      ...(includeDraftKey && groqApiKeyDraft.trim() ? { groqApiKey: groqApiKeyDraft.trim() } : {}),
    });
  };
  const toggleAgent = () => {
    if (!form) return;
    const nextConfig = { ...form, enabled: !form.enabled };
    setForm(nextConfig);
    saveConfig(nextConfig, nextConfig.enabled);
  };

  return (
    <section className="rounded-2xl border border-violet-500/20 bg-gradient-to-br from-violet-950/35 to-zinc-900/70 p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-white font-semibold flex items-center gap-2">
            <Megaphone className="w-4 h-4 text-violet-300" />
            Agent Amoin
          </h2>
          <p className="text-xs text-zinc-400 mt-1">
            Relances de recharge et campagnes professionnelles générées par Groq.
          </p>
        </div>
        <span className={cn(
          "rounded-full border px-2.5 py-1 text-[11px] font-semibold",
          form?.enabled
            ? "border-green-500/30 bg-green-500/10 text-green-300"
            : "border-zinc-600/40 bg-zinc-700/30 text-zinc-400"
        )}>
          {form?.enabled ? "Activé pour Plesk" : "En pause"}
        </span>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-violet-400" /></div>
      ) : isError || !form || !data ? (
        <p className="text-sm text-red-300" role="alert">Impossible de charger les réglages d’Amoin.</p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-zinc-700/40 bg-black/15 p-3">
              <p className="text-[11px] text-zinc-500">Dépôts en attente concernés</p>
              <p className="text-lg font-semibold text-white mt-1">{data.stats.stalePendingDeposits.toLocaleString("fr-FR")}</p>
            </div>
            <div className="rounded-xl border border-zinc-700/40 bg-black/15 p-3">
              <p className="text-[11px] text-zinc-500">Échecs de recharge récents</p>
              <p className="text-lg font-semibold text-white mt-1">{data.stats.failedRecentDeposits.toLocaleString("fr-FR")}</p>
            </div>
            <div className="rounded-xl border border-zinc-700/40 bg-black/15 p-3">
              <p className="text-[11px] text-zinc-500">Campagnes Amoin en cours</p>
              <p className="text-lg font-semibold text-white mt-1">{data.stats.activeCampaigns.toLocaleString("fr-FR")}</p>
            </div>
          </div>

          {monthlyProgress && (
            <div className="rounded-xl border border-violet-500/20 bg-violet-500/5 p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-white">Diffusion mensuelle — {monthlyProgress.month}</p>
                  <p className="mt-1 text-xs text-zinc-400">
                    {monthlyProgress.campaignSubject ?? (monthlyProgress.campaignExists
                      ? "Message de campagne en cours"
                      : "La campagne sera générée à partir du thème enregistré.")}
                  </p>
                </div>
                <p className="text-sm font-semibold text-violet-200">
                  {monthlyProgress.sent.toLocaleString("fr-FR")} / {monthlyTarget.toLocaleString("fr-FR")} envoyés
                </p>
              </div>
              <div
                role="progressbar"
                aria-label="Progression de la diffusion mensuelle d’Amoin"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={monthlyPercent}
                className="h-2 overflow-hidden rounded-full bg-zinc-800"
              >
                <div
                  className="h-full rounded-full bg-violet-500 transition-all"
                  style={{ width: `${monthlyPercent}%` }}
                />
              </div>
              <div className="grid gap-2 text-xs text-zinc-400 sm:grid-cols-4">
                <p>En attente : <strong className="text-white">{monthlyProgress.pending.toLocaleString("fr-FR")}</strong></p>
                <p>Échecs : <strong className="text-white">{monthlyProgress.failed.toLocaleString("fr-FR")}</strong></p>
                <p>Stock en attente : <strong className="text-white">{monthlyProgress.pendingBacklog.toLocaleString("fr-FR")}</strong></p>
                <p>Comptes avec e-mail : <strong className="text-white">{monthlyProgress.eligibleAccounts.toLocaleString("fr-FR")}</strong></p>
              </div>
              <div className={cn(
                "rounded-lg border px-3 py-2 text-xs",
                monthlyProgress.capacitySufficient
                  ? "border-green-500/20 bg-green-500/5 text-green-200"
                  : "border-amber-500/20 bg-amber-500/5 text-amber-200"
              )}>
                {monthlyProgress.capacitySufficient
                  ? `Rythme estimé : ${monthlyProgress.requiredPerDay}/jour. Plafond : ${monthlyProgress.dailyLimit}/jour, sur ${monthlyProgress.daysRemaining} jours restants.`
                  : `Capacité insuffisante estimée : ${monthlyProgress.requiredPerDay}/jour nécessaires, plafond strict de ${monthlyProgress.dailyLimit}/jour. Les campagnes en attente continueront le mois suivant.`}
              </div>
            </div>
          )}

          <div className={cn(
            "rounded-xl border px-3 py-2.5 text-xs",
            ready ? "border-green-500/20 bg-green-500/5 text-green-200" : "border-amber-500/20 bg-amber-500/5 text-amber-200"
          )}>
            {ready
              ? "Clé Groq chiffrée, modèle Groq et fournisseur e-mail actif."
              : `Configuration manquante : ${!data.readiness.encryptionConfigured ? "ENCRYPTION_KEY partagée" : ""}${!data.readiness.encryptionConfigured && !data.readiness.groqConfigured ? ", " : ""}${!data.readiness.groqKeyConfigured ? "token Groq Amoin" : ""}${!data.readiness.groqModelConfigured ? ", modèle Groq d’Amoin" : ""}${!data.readiness.emailConfigured ? ", fournisseur e-mail actif" : ""}.`}
          </div>

          <div className="rounded-xl border border-zinc-700/40 bg-black/15 p-4 space-y-2">
            <label htmlFor="amoin-groq-key" className="block text-sm text-white font-medium">Clé API Groq d’Amoin</label>
            <p className="text-[11px] text-zinc-500">
              {data.readiness.groqApiKeyMasked
                ? `Clé enregistrée : ${data.readiness.groqApiKeyMasked}. Saisissez une nouvelle clé uniquement pour la remplacer.`
                : "La clé sera chiffrée avant son enregistrement et ne sera plus affichée."}
              {" "}Ces identifiants sont propres à Amoin et ne reprennent pas ceux de SIMIA.
            </p>
            <input
              id="amoin-groq-key"
              type="password"
              autoComplete="new-password"
              value={groqApiKeyDraft}
              onChange={event => setGroqApiKeyDraft(event.target.value)}
              placeholder={data.readiness.groqApiKeyMasked ? "Laisser vide pour conserver la clé" : "Clé API Groq"}
              maxLength={500}
              className="block w-full rounded-xl border border-zinc-600/50 bg-zinc-900 px-3 py-2.5 text-sm text-white outline-none focus:border-violet-500/60"
            />
            <label htmlFor="amoin-groq-model" className="block pt-2 text-sm text-white font-medium">Modèle Groq d’Amoin</label>
            <select
              id="amoin-groq-model"
              value={form.groqModel}
              onChange={event => update("groqModel", event.target.value)}
              className="block w-full rounded-xl border border-zinc-600/50 bg-zinc-900 px-3 py-2.5 text-sm text-white outline-none focus:border-violet-500/60"
            >
              {!selectedGroqModelAvailable && (
                <option value={form.groqModel} disabled>
                  Ancien modèle — choisissez un modèle prédéfini
                </option>
              )}
              {data.availableGroqModels.map(model => (
                <option key={model.id} value={model.id}>
                  {model.label} — {model.description}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-zinc-500">
              Choisissez un modèle dans la liste; Llama 3.3 70B est recommandé pour rédiger les campagnes professionnelles.
            </p>
          </div>

          <div className="flex flex-col gap-3 rounded-xl border border-zinc-700/40 bg-black/15 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-sm text-white font-medium">
                {form.enabled ? "Amoin est activée" : "Amoin est désactivée"}
              </p>
              <p className="mt-0.5 text-[11px] text-zinc-500">
                L’état est enregistré immédiatement. Les e-mails déjà transmis au fournisseur ne peuvent pas être rappelés.
              </p>
            </div>
            <button
              type="button"
              aria-pressed={form.enabled}
              onClick={toggleAgent}
              disabled={saveMutation.isPending || (!form.enabled && !canEnable)}
              className={cn(
                "inline-flex shrink-0 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50",
                form.enabled
                  ? "border border-red-500/30 bg-red-500/10 text-red-200 hover:bg-red-500/20"
                  : "bg-violet-600 text-white hover:bg-violet-500"
              )}
            >
              {saveMutation.isPending && saveMutation.variables?.config.enabled === form.enabled
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : null}
              {form.enabled ? "Désactiver Amoin" : "Activer Amoin"}
            </button>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-zinc-700/40 bg-black/15 p-4 space-y-3">
              <label className="flex items-center gap-2 text-sm text-white font-medium">
                <input
                  type="checkbox"
                  checked={form.paymentFollowupsEnabled}
                  disabled={!form.enabled}
                  onChange={event => update("paymentFollowupsEnabled", event.target.checked)}
                  className="h-4 w-4 accent-violet-500"
                />
                Relances de recharge
              </label>
              <p className="text-[11px] leading-relaxed text-zinc-500">Une relance est envoyée après un échec confirmé ou après le délai choisi si le paiement est toujours en attente.</p>
              <label className="block text-xs text-zinc-400">
                Délai avant relance d’un paiement en attente
                <span className="mt-1.5 flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={72}
                    value={form.paymentFollowupHours}
                    disabled={!form.enabled || !form.paymentFollowupsEnabled}
                    onChange={event => update("paymentFollowupHours", Math.max(1, Math.min(72, Number(event.target.value) || 1)))}
                    className="w-24 rounded-lg border border-zinc-600/50 bg-zinc-900 px-3 py-2 text-sm text-white"
                  />
                  <span>heures</span>
                </span>
              </label>
            </div>

            <div className="rounded-xl border border-zinc-700/40 bg-black/15 p-4 space-y-3">
              <label className="flex items-center gap-2 text-sm text-white font-medium">
                <input
                  type="checkbox"
                  checked={form.monthlyCampaignsEnabled}
                  disabled={!form.enabled}
                  onChange={event => update("monthlyCampaignsEnabled", event.target.checked)}
                  className="h-4 w-4 accent-violet-500"
                />
                Campagne promotionnelle mensuelle
              </label>
              <p className="text-[11px] leading-relaxed text-zinc-500">Amoin choisit elle-même une idée de campagne et rédige l’e-mail chaque mois. Elle peut créer un angle promotionnel, mais ne doit pas inventer de prix, de remise ni de conditions commerciales. Les envois se poursuivent 24 h/24; les utilisateurs désabonnés, bloqués ou sans e-mail valide sont exclus.</p>
              <label className="block text-xs text-zinc-400">
                Destinataires maximum par jour
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={form.monthlyDailyLimit}
                  disabled={!form.enabled || !form.monthlyCampaignsEnabled}
                  onChange={event => update("monthlyDailyLimit", Math.max(1, Math.min(500, Number(event.target.value) || 1)))}
                  className="mt-1.5 block w-28 rounded-lg border border-zinc-600/50 bg-zinc-900 px-3 py-2 text-sm text-white"
                />
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-700/40 pt-4">
            <p className="text-[11px] text-zinc-500">
              Dernière campagne : {data.lastCampaignMonth ?? "aucune"}
            </p>
            <button
              type="button"
              onClick={() => saveConfig(form)}
              disabled={saveMutation.isPending}
              className="inline-flex items-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saveMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Settings className="w-4 h-4" />}
              Enregistrer les réglages
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function amoinTestErrorLabel(code: string): string {
  const labels: Record<string, string> = {
    groq_not_configured: "La clé ou le modèle Groq d’Amoin manque.",
    groq_config_unreadable: "La configuration Groq n’a pas pu être déchiffrée.",
    provider_auth_rejected: "Groq a refusé la clé API.",
    provider_rate_limited: "La limite de requêtes Groq est atteinte.",
    provider_request_rejected: "Groq a refusé la requête ou le modèle.",
    provider_model_unavailable: "Ce modèle Groq n’est plus disponible. Choisissez un autre modèle et enregistrez la configuration.",
    provider_model_rejected: "Groq ne reconnaît pas le modèle configuré. Choisissez un modèle disponible et enregistrez la configuration.",
    provider_json_mode_rejected: "Ce modèle Groq ne prend pas en charge le format JSON demandé.",
    provider_messages_rejected: "Groq a refusé le format des messages envoyés.",
    provider_server_error: "Groq rencontre une erreur serveur.",
    provider_timeout: "La requête Groq a dépassé le délai d’attente.",
    provider_network_error: "Plesk n’a pas pu joindre Groq.",
    provider_response_read_failed: "La réponse de Groq n’a pas pu être lue.",
    invalid_provider_response: "Groq a renvoyé une réponse invalide.",
    invalid_draft: "Le brouillon généré n’est pas exploitable.",
    empty_draft: "Groq a renvoyé un brouillon vide.",
    unverified_campaign_price: "Le brouillon contient un prix non vérifié.",
    catalog_examples_unavailable: "Le catalogue Simix n’a pas pu être chargé.",
    sender_unavailable: "L’adresse d’expédition n’est pas configurée.",
    email_waiting_for_retry: "Le message est en file d’attente pour une nouvelle tentative.",
    email_retry_exhausted: "Les nouvelles tentatives d’envoi e-mail sont épuisées.",
    email_delivery_failed: "Aucun fournisseur e-mail n’a accepté le test.",
    email_send_failed: "L’envoi auprès du fournisseur e-mail a échoué.",
    test_internal_error: "Le test a échoué. Consultez les journaux serveur.",
  };
  const httpFailure = /^provider_http_(\d{3})$/.exec(code);
  if (httpFailure) return `Groq a refusé la requête avec le statut HTTP ${httpFailure[1]}.`;
  return labels[code] ?? "Erreur pendant le test Amoin.";
}

function amoinTestStageLabel(stage: string): string {
  switch (stage) {
    case "configuration": return "Configuration";
    case "groq": return "Génération Groq";
    case "catalog": return "Catalogue";
    case "email": return "Envoi e-mail";
    default: return stage;
  }
}

function formatAmoinTestStatus(status: string): { label: string; color: string } {
  switch (status) {
    case "sent": return { label: "Accepté par le fournisseur", color: "text-green-300 border-green-500/20 bg-green-500/10" };
    case "queued": return { label: "En attente de nouvelle tentative", color: "text-amber-200 border-amber-500/20 bg-amber-500/10" };
    case "running": return { label: "En cours", color: "text-violet-200 border-violet-500/20 bg-violet-500/10" };
    default: return { label: "Échec", color: "text-red-300 border-red-500/20 bg-red-500/10" };
  }
}

function AmoinTestPanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [recipientEmail, setRecipientEmail] = useState("");
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["amoin-test-runs"],
    queryFn: () => adminApi.getAmoinTestRuns({ limit: 20 }),
    refetchInterval: 15000,
  });
  const testMutation = useMutation({
    mutationFn: (email: string) => adminApi.runAmoinTest({ recipientEmail: email }),
    onSuccess: ({ run }) => {
      void qc.invalidateQueries({ queryKey: ["amoin-test-runs"] });
      if (run.status === "sent") {
        toast({ title: "Test Amoin accepté par le fournisseur", description: "Vérifiez la boîte de réception et le dossier indésirable." });
      } else if (run.status === "queued") {
        toast({ title: "Test Amoin mis en attente", description: "Consultez le journal pour suivre les nouvelles tentatives." });
      } else {
        toast({
          title: "Le test Amoin a échoué",
          description: run.errorCode ? `${amoinTestErrorLabel(run.errorCode)} (${run.errorCode})` : "Consultez le journal du test.",
          variant: "destructive",
        });
      }
    },
    onError: (error: Error) => {
      toast({ title: "Test Amoin non lancé", description: error.message, variant: "destructive" });
      void qc.invalidateQueries({ queryKey: ["amoin-test-runs"] });
    },
  });

  const submitTest = () => {
    if (!inputRef.current?.reportValidity()) return;
    const email = recipientEmail.trim().toLowerCase();
    if (email) testMutation.mutate(email);
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-700/40 bg-zinc-800/40">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-700/40 px-5 py-4">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
            <FlaskConical className="h-4 w-4 text-violet-400" />
            Tester Amoin
          </h3>
          <p className="mt-1 text-[11px] text-zinc-500">
            Vérifie Groq puis l’envoi e-mail, sans activer Amoin ni contacter les clients.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isLoading}
          className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-700/50 disabled:opacity-50"
          data-testid="button-refresh-amoin-test-logs"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", isLoading && "animate-spin")} />
          Actualiser
        </button>
      </div>

      <div className="grid gap-3 border-b border-zinc-700/30 p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <div>
          <label htmlFor="amoin-test-email" className="mb-1.5 block text-xs font-medium text-white">
            Adresse e-mail de test
          </label>
          <input
            ref={inputRef}
            id="amoin-test-email"
            type="email"
            autoComplete="email"
            required
            maxLength={254}
            value={recipientEmail}
            onChange={event => setRecipientEmail(event.target.value)}
            placeholder="vous@exemple.com"
            className="block w-full rounded-xl border border-zinc-600/50 bg-zinc-900 px-3 py-2.5 text-sm text-white outline-none focus:border-violet-500/60"
            data-testid="input-amoin-test-email"
          />
          <p className="mt-1.5 text-[10px] leading-relaxed text-zinc-500">
            Un seul message de test est envoyé à cette adresse. Nouvelle tentative possible après une minute.
          </p>
        </div>
        <button
          type="button"
          onClick={submitTest}
          disabled={testMutation.isPending || !recipientEmail.trim()}
          className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="button-run-amoin-test"
        >
          {testMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          {testMutation.isPending ? "Test en cours…" : "Lancer un test complet"}
        </button>
      </div>

      <div className="px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h4 className="text-xs font-semibold text-zinc-200">Journal des tests</h4>
          <span className="text-[10px] text-zinc-500">{data?.runs.length ?? 0} récent(s)</span>
        </div>
        {isLoading ? (
          <div className="flex justify-center py-5"><Loader2 className="h-4 w-4 animate-spin text-violet-400" /></div>
        ) : isError ? (
          <p className="py-4 text-center text-xs text-red-300" role="alert">Impossible de charger les journaux de test.</p>
        ) : !data?.runs.length ? (
          <p className="py-4 text-center text-xs text-zinc-500">Aucun test exécuté pour le moment.</p>
        ) : (
          <div className="divide-y divide-zinc-700/30">
            {data.runs.map(run => {
              const status = formatAmoinTestStatus(run.status);
              return (
                <article key={run.id} className="space-y-2 py-3 first:pt-1" data-testid={`amoin-test-run-${run.id}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-white">{run.recipientEmail}</p>
                      <p className="mt-0.5 text-[10px] text-zinc-500">
                        {formatAmoinHistoryDate(run.createdAt)} · {amoinTestStageLabel(run.stage)}
                      </p>
                    </div>
                    <span className={cn("rounded-full border px-2 py-1 text-[10px] font-medium", status.color)}>
                      {status.label}
                    </span>
                  </div>
                  {run.subject && <p className="text-xs text-zinc-300">{run.subject}</p>}
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-zinc-500">
                    {run.model && <span>Modèle : {run.model}</span>}
                    {run.provider && <span>Fournisseur : {run.provider}</span>}
                    {run.latestEmailAttempt && (
                      <span>
                        Tentative e-mail : {run.latestEmailAttempt.status}
                        {run.latestEmailAttempt.latencyMs !== null ? ` · ${run.latestEmailAttempt.latencyMs} ms` : ""}
                      </span>
                    )}
                  </div>
                  {run.errorCode && (
                    <div className="rounded-lg border border-red-500/20 bg-red-500/5 px-3 py-2 text-[11px] text-red-200" role="alert">
                      {amoinTestErrorLabel(run.errorCode)}{" "}
                      <code className="ml-1 text-red-300/80">{run.errorCode}</code>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

function formatAmoinHistoryDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
}

function AmoinFollowupHistory() {
  const {
    data,
    isLoading,
    isError,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: ["amoin-followup-history"],
    queryFn: ({ pageParam }) => adminApi.getAmoinFollowups({ limit: 25, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: lastPage => lastPage.hasMore
      ? lastPage.offset + lastPage.followups.length
      : undefined,
    refetchInterval: 30000,
  });
  const followups = data?.pages.flatMap(page => page.followups) ?? [];
  const total = data?.pages[0]?.total ?? 0;

  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-700/40 bg-zinc-800/40">
      <div className="flex items-center justify-between gap-3 border-b border-zinc-700/40 px-5 py-4">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
            <Clock className="h-4 w-4 text-violet-400" />
            Historique des relances de recharge
          </h3>
          <p className="mt-1 text-[11px] text-zinc-500">
            État des e-mails envoyés, en attente ou en échec, avec le dépôt concerné.
          </p>
        </div>
        <span className="shrink-0 text-xs text-zinc-500">{total.toLocaleString("fr-FR")} relance(s)</span>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="h-5 w-5 animate-spin text-violet-400" />
        </div>
      ) : isError ? (
        <div className="py-8 text-center text-sm text-red-300" role="alert">
          Impossible de charger l’historique des relances.
          <button
            type="button"
            onClick={() => void refetch()}
            className="ml-2 underline hover:text-red-200"
          >
            Réessayer
          </button>
        </div>
      ) : followups.length === 0 ? (
        <div className="py-9 text-center">
          <Mail className="mx-auto mb-2 h-7 w-7 text-zinc-600" />
          <p className="text-sm text-zinc-400">Aucune relance de paiement enregistrée</p>
          <p className="mt-1 text-xs text-zinc-600">Les prochains envois d’Amoin apparaîtront ici.</p>
        </div>
      ) : (
        <>
          <div className="divide-y divide-zinc-700/30">
            {followups.map(item => {
              const status = item.status === "sent"
                ? { label: "Envoyé", icon: CheckCircle2, className: "text-green-300 bg-green-500/10 border-green-500/20" }
                : item.status === "failed"
                  ? { label: "Échec définitif", icon: XCircle, className: "text-red-300 bg-red-500/10 border-red-500/20" }
                  : item.status === "processing"
                    ? { label: "En cours", icon: Loader2, className: "text-violet-300 bg-violet-500/10 border-violet-500/20" }
                    : item.status === "cancelled"
                      ? { label: "Annulé", icon: XCircle, className: "text-zinc-300 bg-zinc-500/10 border-zinc-500/20" }
                      : { label: "En attente", icon: Clock, className: "text-amber-200 bg-amber-500/10 border-amber-500/20" };
              const StatusIcon = status.icon;
              const transactionStatus = item.transactionStatus === "completed"
                ? "confirmé"
                : item.transactionStatus === "failed"
                  ? "échoué"
                  : item.transactionStatus === "pending"
                    ? "en attente"
                    : item.transactionStatus ?? "indisponible";

              return (
                <article key={item.id} className="space-y-2 px-4 py-3 sm:px-5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-white">
                        {item.fullName || item.email}
                      </p>
                      <p className="truncate text-xs text-zinc-500">{item.email}</p>
                    </div>
                    <span className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[10px] font-medium",
                      status.className,
                    )}>
                      <StatusIcon className={cn("h-3 w-3", item.status === "processing" && "animate-spin")} />
                      {status.label}
                    </span>
                  </div>
                  <p className="text-xs text-zinc-300">{item.subject}</p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-zinc-500">
                    <span>
                      Dépôt : {item.transactionId ? item.transactionId.slice(0, 8) : "introuvable"}
                      {" · "}{transactionStatus}
                    </span>
                    {item.transactionAmount !== null && (
                      <span>{item.transactionAmount.toLocaleString("fr-FR")} FCFA</span>
                    )}
                    <span>Mis en file : {formatAmoinHistoryDate(item.createdAt)}</span>
                    {item.sentAt && <span>Envoyé : {formatAmoinHistoryDate(item.sentAt)}</span>}
                    {item.latestAttempt && (
                      <span>
                        Dernier essai : {formatAmoinHistoryDate(item.latestAttempt.attemptedAt)}
                        {" · "}{item.attempts} tentative(s)
                        {item.latestAttempt.status === "failure" ? " · échec" : ""}
                      </span>
                    )}
                    {!item.sentAt && item.nextRetryAt && (
                      <span>Nouvel essai prévu : {formatAmoinHistoryDate(item.nextRetryAt)}</span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-zinc-700/30 bg-zinc-800/30 px-4 py-3 sm:px-5">
            <span className="text-[10px] text-zinc-500">
              {followups.length.toLocaleString("fr-FR")} sur {total.toLocaleString("fr-FR")} affichées
            </span>
            {hasNextPage && (
              <button
                type="button"
                onClick={() => void fetchNextPage()}
                disabled={isFetchingNextPage}
                className="text-xs font-medium text-violet-300 hover:text-violet-200 disabled:opacity-50"
              >
                {isFetchingNextPage ? "Chargement…" : "Charger les suivantes"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export default function AdminEmails() {
  return (
    <AdminGuard>
      <AdminLayout>
        <div className="space-y-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-violet-600 to-indigo-600 flex items-center justify-center shadow-lg shadow-violet-500/25">
              <Mail className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="text-white text-xl font-bold">Campagnes Email</h1>
              <p className="text-zinc-400 text-sm">Envoyez des emails à un utilisateur précis ou à l'ensemble de vos utilisateurs</p>
            </div>
          </div>

          <EmailProviderWarning />
          <AmoinControlPanel />
          <AmoinTestPanel />
          <AmoinFollowupHistory />
          <StatsSection />
          <ComposeForm />
          <CampaignsList />
        </div>
      </AdminLayout>
    </AdminGuard>
  );
}
