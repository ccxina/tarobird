export function TeamworkFlowGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg
      className="teamwork-flow-glyph"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="5" r="2.5" />
      <circle cx="5" cy="18.5" r="2.5" />
      <circle cx="19" cy="18.5" r="2.5" />
      <path d="M12 7.5V12M5 16v-1.8C5 13 6 12 7.2 12h9.6C18 12 19 13 19 14.2V16" />
    </svg>
  );
}

/** Compact "Flow · TW" pill contents for the sidebar brand-row Team work entry. */
export function TeamworkEntryBadge() {
  return (
    <>
      <TeamworkFlowGlyph size={14} />
      <span className="teamwork-entry-divider" aria-hidden="true" />
      <span className="teamwork-entry-label" aria-hidden="true">TW</span>
    </>
  );
}
