/**
 * Small flat previews on the side panel's start page (owner, 2026-12-12: colour allowed, no depth).
 * Drawn in currentColor; each tile sets the colour from its content kind.
 */
export function SidePanelStartArt({ kind }: { kind: "side" | "slides" | "board" | "note" }) {
  if (kind === "side") return <svg viewBox="0 0 72 44" aria-hidden="true">
    <rect x="10" y="9" width="34" height="13" rx="6.5" fill="currentColor" opacity=".28"/>
    <rect x="16" y="13" width="18" height="2.4" rx="1.2" fill="currentColor" opacity=".75"/>
    <rect x="16" y="17" width="11" height="2" rx="1" fill="currentColor" opacity=".5"/>
    <rect x="30" y="25" width="32" height="12" rx="6" fill="var(--bg, #fff)" stroke="currentColor" strokeOpacity=".55"/>
    <rect x="36" y="30" width="19" height="2.2" rx="1.1" fill="currentColor" opacity=".7"/>
  </svg>;
  if (kind === "slides") return <svg viewBox="0 0 72 44" aria-hidden="true">
    <rect x="9" y="8" width="54" height="40" rx="3" fill="var(--bg, #fff)" stroke="currentColor" strokeOpacity=".45"/>
    <rect x="15" y="14" width="19" height="3" rx="1.5" fill="currentColor"/>
    <rect x="15" y="21" width="15" height="2" rx="1" fill="currentColor" opacity=".35"/>
    <rect x="15" y="26" width="12" height="2" rx="1" fill="currentColor" opacity=".35"/>
    <rect x="38" y="14" width="19" height="19" rx="2" fill="currentColor" opacity=".16"/>
    <path d="M40 31l5-6 3.5 3.5 3-3 4.5 5.5z" fill="currentColor" opacity=".55"/>
  </svg>;
  if (kind === "board") return <svg viewBox="0 0 72 44" aria-hidden="true">
    <g fill="currentColor" opacity=".4">{Array.from({ length: 8 }, (_, row) => Array.from({ length: 12 }, (_, column) =>
      <circle key={`${row}-${column}`} cx={1.5 + column * 6} cy={1.5 + row * 6} r=".75"/>))}</g>
    <rect x="8" y="8" width="21" height="14" rx="3" fill="currentColor" fillOpacity=".25" stroke="currentColor" strokeOpacity=".6" strokeWidth=".8"/>
    <rect x="43" y="22" width="21" height="14" rx="3" fill="var(--bg, #fff)" stroke="currentColor"/>
    <path d="M29 15c9 0 7 14 13.5 14" fill="none" stroke="currentColor" strokeWidth="1.1"/>
    <path d="M40.2 26.8 42.6 29l-2.4 2.2" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round"/>
    <circle cx="18" cy="33" r="4.5" fill="var(--bg, #fff)" stroke="currentColor" strokeOpacity=".6" strokeWidth=".8"/>
  </svg>;
  return <svg viewBox="0 0 72 44" aria-hidden="true">
    <rect x="17" y="7" width="38" height="42" rx="3" fill="var(--bg, #fff)" stroke="currentColor" strokeOpacity=".45"/>
    <rect x="23" y="13" width="17" height="3" rx="1.5" fill="currentColor"/>
    <rect x="23" y="20" width="26" height="2" rx="1" fill="currentColor" opacity=".35"/>
    <rect x="23" y="25" width="21" height="2" rx="1" fill="currentColor" opacity=".35"/>
    <rect x="23" y="30.5" width="4" height="4" rx="1" fill="none" stroke="currentColor" strokeWidth=".9"/>
    <rect x="30" y="31.5" width="15" height="2" rx="1" fill="currentColor" opacity=".35"/>
    <rect x="23" y="37.5" width="4" height="4" rx="1" fill="currentColor"/>
    <path d="m23.9 39.5 1 1 1.4-1.6" fill="none" stroke="var(--bg, #fff)" strokeWidth=".8" strokeLinecap="round"/>
    <rect x="30" y="38.5" width="11" height="2" rx="1" fill="currentColor" opacity=".35"/>
  </svg>;
}
