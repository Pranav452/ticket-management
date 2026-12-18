import { BRAND } from "@/lib/brand";

// NEEV mark: N, orange arch, V, on a stepped plinth (copied from neev-site/src/components/brand.tsx).
function NeevMark({ base, accent, className }: { base: string; accent: string; className?: string }) {
  return (
    <svg viewBox="0 0 1200 874" className={className} fill="none" aria-hidden="true">
      <path d="M130 612V218L462 612V218" stroke={base} strokeWidth="84" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M716 218L880 612L1048 218" stroke={base} strokeWidth="84" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M256 140C310 30 620 10 620 230V620" stroke={accent} strokeWidth="76" strokeLinecap="round" />
      <rect x="80" y="724" width="1040" height="52" rx="14" fill={accent} />
      <rect x="16" y="800" width="1168" height="50" rx="10" fill={base} />
    </svg>
  );
}

/**
 * "Powered by NEEV" mark. `tone` picks colours for light or dark backgrounds.
 * Uses BRAND.logoPath as an image when set, otherwise the SVG mark + wordmark.
 */
export function PoweredByNeev({
  tone = "light",
  className = "",
}: {
  tone?: "light" | "dark";
  className?: string;
}) {
  const base = tone === "dark" ? "#ffffff" : "#111111";
  const muted = tone === "dark" ? "rgba(255,255,255,0.6)" : "rgba(0,0,0,0.55)";
  const accent = "#D9640B";

  return (
    <div className={`flex items-center gap-2 ${className}`} aria-label={`Powered by ${BRAND.productName}`}>
      <span className="text-[11px] font-medium uppercase tracking-wider" style={{ color: muted }}>
        Powered by
      </span>
      {BRAND.logoPath ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={BRAND.logoPath} alt={BRAND.productName} className="h-5 w-auto" />
      ) : (
        <span className="inline-flex items-center gap-1.5">
          <NeevMark base={base} accent={accent} className="h-5 w-auto" />
          <span className="text-[15px] font-extrabold tracking-tight leading-none" style={{ color: base }}>
            {BRAND.productName}
          </span>
        </span>
      )}
    </div>
  );
}
