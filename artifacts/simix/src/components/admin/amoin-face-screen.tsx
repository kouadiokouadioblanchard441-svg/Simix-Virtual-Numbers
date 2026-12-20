import { cn } from "@/lib/utils";

type AmoinFaceScreenProps = {
  enabled: boolean | null;
  saving?: boolean;
};

export function AmoinFaceScreen({ enabled, saving = false }: AmoinFaceScreenProps) {
  const active = enabled === true;

  return (
    <div className="flex min-w-0 items-center gap-3 rounded-2xl border border-violet-400/20 bg-gradient-to-r from-violet-500/10 via-zinc-900/80 to-zinc-950/70 p-3 shadow-inner shadow-violet-500/5 sm:min-w-[250px]">
      <div className="relative h-14 w-14 shrink-0 rounded-2xl border border-violet-300/20 bg-[#171329] p-1 shadow-lg shadow-violet-950/40">
        <svg
          viewBox="0 0 72 72"
          className="h-full w-full rounded-xl"
          role="img"
          aria-label="Portrait illustré d’Amoin"
        >
          <defs>
            <linearGradient id="amoin-face-bg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#8b5cf6" />
              <stop offset="100%" stopColor="#312e81" />
            </linearGradient>
            <linearGradient id="amoin-face-skin" x1="0" y1="0" x2="0.8" y2="1">
              <stop offset="0%" stopColor="#e9b99d" />
              <stop offset="100%" stopColor="#c88369" />
            </linearGradient>
          </defs>
          <rect width="72" height="72" rx="14" fill="url(#amoin-face-bg)" />
          <circle cx="56" cy="15" r="11" fill="#c4b5fd" opacity=".18" />
          <path d="M9 72c2-15 12-22 27-22s25 7 27 22" fill="#27204c" />
          <path d="M25 52h22l7 20H18z" fill="#f2edf9" />
          <path d="M31 45h10v12H31z" fill="#bd795f" />
          <path d="M18 29c0-13 8-21 19-21 13 0 20 9 19 24l-3 18c-2 7-8 12-16 12-9 0-15-5-17-13z" fill="#241b2c" />
          <path d="M24 30c0-10 5-16 13-16 9 0 14 7 14 17v10c0 9-6 16-14 16s-13-7-13-16z" fill="url(#amoin-face-skin)" />
          <path d="M22 29c1-12 7-20 17-20 8 0 15 5 17 15-5-1-9-4-11-8-4 5-11 8-23 8z" fill="#211728" />
          <path d="M27 35c2-2 5-2 7 0M40 35c2-2 5-2 7 0" fill="none" stroke="#4b2b2a" strokeWidth="1.8" strokeLinecap="round" />
          <ellipse cx="31" cy="39" rx="1.6" ry="1.9" fill="#2b1d27" />
          <ellipse cx="43" cy="39" rx="1.6" ry="1.9" fill="#2b1d27" />
          <path d="M36 40l-1 6 3 1" fill="none" stroke="#a85f51" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M31 50c3 3 8 3 11 0" fill="none" stroke="#8d3f45" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="22" cy="44" r="2" fill="#f4c45e" />
          <circle cx="50" cy="44" r="2" fill="#f4c45e" />
        </svg>
        <span
          className={cn(
            "absolute -right-1 -top-1 h-3.5 w-3.5 rounded-full border-2 border-zinc-950",
            enabled === null ? "bg-zinc-500" : active ? "bg-emerald-400" : "bg-zinc-500",
            active && "motion-safe:animate-pulse",
          )}
          aria-label={enabled === null ? "État en chargement" : active ? "Amoin activée" : "Amoin en pause"}
        />
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="truncate text-sm font-semibold text-white">Amoin</p>
          <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-violet-300/80">IA</span>
        </div>
        <p
          className={cn(
            "mt-0.5 truncate text-[11px] font-medium",
            enabled === null ? "text-zinc-400" : active ? "text-emerald-300" : "text-zinc-400",
          )}
          aria-live="polite"
        >
          {saving
            ? "Mise à jour de l’état…"
            : enabled === null
              ? "Chargement de l’état…"
              : active
                ? "Activée pour Plesk"
                : "En pause"}
        </p>
        <p className="mt-1 truncate text-[10px] text-zinc-500">Relances et campagnes e-mail</p>
      </div>

      <div className="hidden shrink-0 items-end gap-1 self-stretch pb-1 sm:flex" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((bar, index) => (
          <span
            key={bar}
            className={cn(
              "w-1 rounded-full transition-[height,background-color] duration-500",
              active ? "bg-violet-400/80" : "bg-zinc-700",
              active && "motion-safe:animate-pulse",
            )}
            style={{ height: `${8 + ((index * 7) % 13)}px`, animationDelay: `${index * 110}ms` }}
          />
        ))}
      </div>
    </div>
  );
}
