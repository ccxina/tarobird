import { Monitor } from "lucide-react";
import { useId } from "react";
import type { HostPlatform } from "./connection.js";
import { t } from "./i18n.js";
import "./host-source-badge.css";

const platformLabels = { darwin: "macOS", win32: "Windows", linux: "Linux" } as const;

function LinuxScreen({ size }: { size: number }) {
  const id = useId();
  return <svg aria-hidden="true" className="host-os-icon" width={size} height={size} viewBox="0 0 24 24" fill="none">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor="var(--host-screen-top)"/>
        <stop offset="1" stopColor="var(--host-screen-bottom)"/>
      </linearGradient>
    </defs>
    <path d="M10 17h4l.8 3.8h1.9V22H7.3v-1.2h1.9z" fill="#9ea7b3"/>
    <rect x=".5" y="2.2" width="23" height="16.7" rx="2.8" fill="#99a3af"/>
    <rect x=".5" y="2.2" width="23" height="14.7" rx="2.75" fill="var(--host-screen-bottom)"/>
    <rect x="1.65" y="3.28" width="20.7" height="12.45" rx="1.6" fill={`url(#${id})`}/>
    <path d="M6.5 6.6 9.7 9.55 6.5 12.5m5.4 0h5.1" stroke="white" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function HostPlatformIcon({ platform, size = 12 }: { platform?: HostPlatform; size?: number }) {
  if (platform === "linux") return <LinuxScreen size={size}/>;
  if (platform === "darwin" || platform === "win32") {
    return <svg aria-hidden="true" className="host-os-icon" width={size} height={size} viewBox="0 0 24 24">
      {platform === "darwin"
        ? <path fill="var(--host-mac)" d="M13.1 5.52c-.41-2.07 1.42-4.44 4.12-4.91.2 1.91-1.35 4.71-4.12 4.91ZM20.1 7.98c-3.51 2.52-3.23 7.1.93 8.88-.61 1.89-2.99 6.08-5.09 6.08-1.47 0-2.28-.98-3.97-.98-1.68 0-2.53.98-3.94.98-2.04 0-5.51-5.08-5.51-10.2 0-4.31 2.74-6.97 5.73-6.97 1.45 0 3.08 1.05 4.04 1.05 1 0 2.58-1.06 4.22-1.06 1.59 0 2.87.7 3.59 2.22Z"/>
        : <path fill="var(--host-windows)" d="M2 2h9v9H2zm11 0h9v9h-9zM2 13h9v9H2zm11 0h9v9h-9z"/>}
    </svg>;
  }
  return <Monitor size={size} aria-hidden="true"/>;
}

/** A location hint, not a host switch: row actions stay bound to their owner. */
export function HostSourceBadge({ name, platform, header = false }: { name: string; platform?: HostPlatform; header?: boolean }) {
  const label = t("运行于 {0}", name);
  const system = platform && platformLabels[platform];
  return <span className={`host-source-badge${header ? " runtime-host-label header-host-source" : ""}`} title={system ? `${label} · ${system}` : label} aria-label={label} aria-description={system}>
    <HostPlatformIcon platform={platform}/><span>{header && <span className="host-source-prefix">{label.slice(0, label.indexOf(name))}</span>}{name}{header && <span className="host-source-prefix">{label.slice(label.indexOf(name) + name.length)}</span>}</span>
  </span>;
}
