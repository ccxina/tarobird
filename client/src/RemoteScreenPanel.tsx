import { screenModifierModeApplies, screenShortcuts, type ScreenModifierMode, type ScreenTargetPlatform } from "../../src/client-protocol/screen-keys.js";
import { SCREEN_SHORTCUT_MOD, ScreenFullscreenShortcutMapper, screenFullscreenShortcutSummary, type ScreenShortcutKeyInput } from "../../src/client-protocol/screen-fullscreen-shortcuts.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { Capacitor } from "@capacitor/core";
import { Activity, Check, CheckCircle2, Hand, Maximize, Maximize2, Minimize, Minimize2, X, Monitor, MoreHorizontal, ChevronDown, ChevronUp, Unplug, Keyboard, Plug, MousePointer2, CornerDownLeft, Volume2, VolumeX, Zap } from "lucide-react";
import type { HubConnection } from "./connection.js";
import type { ScreenStatus } from "../../src/client-protocol/remote-screen.js";
import { estimateServerTimeOffset, tcpRouteFromConnectionRoute, type ScreenPerformanceSnapshot, type ScreenRouteKind } from "../../src/client-protocol/screen-metrics.js";
import { screenInputEventSchema, screenKeyCodeSchema } from "../../src/client-protocol/remote-screen.js";
import { RemoteScreenViewer, supportedScreenCodecs, type ScreenAutoRelease, type ViewerRtcProgress, type ViewerState } from "./remote-screen-viewer.js";
import { screenError } from "./screen-errors.js";
import { t, useLocale, type SupportedLocale } from "./i18n.js";
import "./remote-screen.css";
import { SCREEN_DEFAULT_QUALITY, screenQualityProfile, type ScreenQuality } from "../../src/client-protocol/screen-quality.js";
import { useScreenFullscreen } from "./use-screen-fullscreen.js";
import { isMobileScreenApp, mobileScreenViewerTransport, screenViewerFlight } from "./mobile-screen-viewer-transport.js";
import { isScreenReasonCode } from "./screen-errors.js";
import { useScreenMobileLifecycle } from "./use-screen-mobile-lifecycle.js";
import { ScreenTouch, SCREEN_TOUCH_HOLD_MS, type ScreenTransform } from "./screen-touch.js";
import { invoke, isElectron } from "./desktop-bridge.js";
import {
  lockFullscreenKeyboard,
  readFullscreenShortcutsEnabled,
  readFullscreenShortcutsHintDismissed,
  unlockFullscreenKeyboard,
  writeFullscreenShortcutsEnabled,
  writeFullscreenShortcutsHintDismissed,
  type ViewerShortcutStatus,
} from "./screen-fullscreen-shortcut-prefs.js";
import { readScreenAudioPref, resolveScreenAudioAvailability, screenAudioReasonLabel, writeScreenAudioPref, type ScreenAudioPref } from "./screen-audio-prefs.js";
import {
  canRetryUdpIssue,
  readScreenTransportPreference,
  resolveEffectiveScreenTransport,
  resolveHostUdpAvailability,
  transportCurrentPathSummary,
  transportHeaderPillLabel,
  transportOptionDescriptors,
  transportPreferenceLabel,
  transportStatusBadgeLabel,
  transportSwitchHelpLabel,
  transportUdpNoticeLabel,
  transportUdpUnavailableReasonLabel,
  writeScreenTransportPreference,
  type ScreenTransportPreference,
} from "./screen-transport-preference.js";

// A phone on its side keeps the picture at full height: the heading becomes a
// right-hand rail and the status a small label over the picture. Tablets and
// portrait phones keep the stacked layout.
function typedLineBreak(event: InputEvent): boolean {
  return event.inputType === "insertLineBreak" || event.inputType === "insertParagraph"
    || (event.inputType === "insertText" && event.data === "\n");
}

const LANDSCAPE_PHONE = "(orientation: landscape) and (max-height: 540px)";
const landscapeMedia = () => typeof matchMedia === "function" ? matchMedia(LANDSCAPE_PHONE) : undefined;
const watchLandscape = (listener: () => void) => { const media = landscapeMedia(); media?.addEventListener("change", listener); return () => media?.removeEventListener("change", listener); };
const isLandscape = () => !!landscapeMedia()?.matches;
function useLandscapePhone(enabled: boolean) { const matches = useSyncExternalStore(watchLandscape, isLandscape); return enabled && matches; }
/** Visible rail captions. Each button keeps its full accessible name, which
 * contains the caption; "连接" alone is already the noun "Connection". */
const RAIL_LABELS: Record<SupportedLocale, { connect: string; disconnect: string; control: string; stop: string; wait: string; send: string }> = {
  zh: { connect: "连接", disconnect: "断开", control: "控制", stop: "停止", wait: "等待", send: "发送" },
  en: { connect: "Connect", disconnect: "End", control: "Control", stop: "Stop", wait: "Wait", send: "Send" },
  ja: { connect: "接続", disconnect: "切断", control: "操作", stop: "停止", wait: "待機", send: "送信" },
};
const SCREEN_STATUS_LABEL_MS = 4000;
export const FULLSCREEN_HOVER_DWELL_MS = 400;
/** Only a pointer resting this close to the top edge (within the narrow centered zone) starts the dwell. */
export const FULLSCREEN_HOVER_EDGE_PX = 2;
export const FULLSCREEN_CHROME_AUTOHIDE_MS = 2400;
// DOM buttons uses left/right/middle bit order, unlike the button index.
const POINTER_BUTTON_MASK = [1, 4, 2] as const;
export const FULLSCREEN_TOOLBAR_SHORTCUT_LABEL = "Ctrl+Alt+Shift+T";

export function isFullscreenToolbarShortcut(
  event: Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">,
): boolean {
  if (!event.ctrlKey || !event.altKey || !event.shiftKey || event.metaKey) return false;
  if (event.code) return event.code === "KeyT";
  return event.key.toLowerCase() === "t";
}

function routeDisplayLabel(route: ScreenRouteKind): string {
  switch (route) {
    case "udp_lan_direct": return t("UDP · 局域网直连");
    case "udp_tailscale_direct": return t("UDP · Tailscale 直连");
    case "udp_p2p": return t("UDP · P2P 直连");
    case "udp_vps_relay": return t("UDP · VPS 中转");
    case "udp_direct": return t("UDP · 直连（路径未细分）");
    case "udp_connected": return t("UDP · 已连通");
    case "tcp_lan_direct": return t("TCP · 局域网直连");
    case "tcp_tailscale": return t("TCP · Tailscale");
    case "tcp_vps_relay": return t("TCP · VPS 中转");
    default: return t("TCP（默认）");
  }
}

function udpProgressLabel(progress?: ViewerRtcProgress): string {
  switch (progress) {
    case "not_negotiated": return t("本次会话未协商 UDP");
    case "trying": return t("正在尝试 UDP");
    case "relay_unavailable": return t("VPS 未提供本次会话的 UDP 中继");
    case "signaling": return t("UDP 信令未完成");
    case "ice": return t("UDP 未建立可用的 ICE 链路");
    case "dtls": return t("UDP 的 DTLS 握手未完成");
    case "media": return t("UDP 未持续收到可验证的画面");
    default: return t("已开启 · 等待画面");
  }
}

function formatBitrate(kbps: number): string {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${kbps} kbps`;
}

function resolveScreenRoute(routeName?: "Direct" | "Tailscale" | "VPS" | "Cloudflare", hostRoute?: ScreenRouteKind): ScreenRouteKind {
  if (hostRoute === "tcp_tailscale" || hostRoute === "tcp_lan_direct" || hostRoute === "tcp_vps_relay") return hostRoute;
  return tcpRouteFromConnectionRoute(routeName === "Cloudflare" ? undefined : routeName);
}

function ScreenMetricsOverlay({ metrics, activeRoute, inputTransport, udpStatus, fallbackWidth, fallbackHeight }: {
  metrics?: ScreenPerformanceSnapshot;
  activeRoute: ScreenRouteKind;
  inputTransport?: ScreenPerformanceSnapshot["inputTransport"];
  udpStatus?: string;
  fallbackWidth?: number;
  fallbackHeight?: number;
}) {
  const fps = metrics?.fps ?? 0;
  const latency = metrics?.latencyMs;
  const p95 = metrics?.p95LatencyMs;
  const bitrate = formatBitrate(metrics?.bitrateKbps ?? 0);
  const w = metrics?.width || fallbackWidth || 0;
  const h = metrics?.height || fallbackHeight || 0;
  const codec = metrics?.codec ? metrics.codec.toUpperCase() : "";
  const impl = metrics?.encoderImplementation
    ? (metrics.decoderImplementation ? `${metrics.encoderImplementation} / ${metrics.decoderImplementation}` : metrics.encoderImplementation)
    : metrics?.decoderImplementation ?? "";
  const codecLabel = codec ? (impl ? `${codec} (${impl})` : codec) : impl;
  const inputLabel = inputTransport === "udp_datachannel" ? "UDP DataChannel" : inputTransport === "tcp" ? "TCP" : "";
  const dropped = metrics?.droppedFrames ?? 0;
  const skipped = metrics?.skippedFrames ?? 0;
  const route = metrics?.route ?? activeRoute;
  return <div className="screen-metrics-overlay" role="region" aria-label={t("屏幕性能数据")}>
    <div className="screen-metrics-row"><span>{t("帧率")}</span><strong>{fps} fps</strong></div>
    <div className="screen-metrics-row"><span>{t("端到端延迟")}</span><strong>{latency !== null && latency !== undefined ? `${latency} ms${p95 !== null && p95 !== undefined ? ` (p95 ${p95})` : ""}` : "—"}</strong></div>
    <div className="screen-metrics-row"><span>{t("码率与分辨率")}</span><strong>{bitrate}{w && h ? ` · ${w}×${h}` : ""}{codecLabel ? ` · ${codecLabel}` : ""}</strong></div>
    <div className="screen-metrics-row"><span>{t("丢帧 / 跳帧")}</span><strong>{dropped} / {skipped}</strong></div>
    <div className="screen-metrics-row"><span>{t("当前链路")}</span><strong>{routeDisplayLabel(route)}</strong></div>
    {inputLabel && <div className="screen-metrics-row"><span>{t("输入通道")}</span><strong>{inputLabel}</strong></div>}
    {udpStatus && <div className="screen-metrics-row"><span>UDP</span><strong>{udpStatus}</strong></div>}
  </div>;
}

export function ScreenLastAutoStopNotice({ record, target }: { record: ScreenAutoRelease; target: ScreenTargetPlatform | "unknown" }) {
  const validCode = isScreenReasonCode(record.reason) ? record.reason.slice(0, 120) : undefined;
  return <p className="screen-last-auto-stop" data-screen-auto-stop={validCode}>
    <span>{t("上次自动停止（{0}）：{1}", record.time, screenError(record.reason, target))}</span>
    {validCode && <code className="screen-last-auto-stop-code">{validCode}</code>}
  </p>;
}

export function RemoteScreenPanel({connection,hostName,visible,close,openSettings,standalone=false}:{connection:HubConnection;hostName:string;visible:boolean;close:()=>void;openSettings?:()=>void;standalone?:boolean}) {
  const locale = useLocale(), windows = window.tarobotDesktop?.platform === "win32", linux = window.tarobotDesktop?.platform === "linux", desktopMac = isElectron() && window.tarobotDesktop?.platform === "darwin", mobile = isMobileScreenApp(), landscape = useLandscapePhone(mobile);
  const connState = useSyncExternalStore(notify => typeof connection.subscribe === "function" ? connection.subscribe(notify) : () => {}, () => connection.state);
  const landscapeNow = useRef(landscape); landscapeNow.current = landscape;
  // Windows, Linux and Android hardware keyboards use Ctrl-based shortcuts; iOS keeps Mac keys.
  // Explicit on-screen shortcuts already contain the target's codes.
  const controller = windows || linux || mobile && Capacitor.getPlatform() === "android" ? "windows" : "mac";
  const [fullscreenShortcuts, setFullscreenShortcuts] = useState<boolean>(readFullscreenShortcutsEnabled);
  const [shortcutHintDismissed, setShortcutHintDismissed] = useState<boolean>(readFullscreenShortcutsHintDismissed);
  const [permissionNoticeDismissed, setPermissionNoticeDismissed] = useState(false);
  const [shortcutStatus, setShortcutStatus] = useState<ViewerShortcutStatus>();
  const [shortcutPermissionBusy, setShortcutPermissionBusy] = useState(false);
  const [shortcutPermissionError, setShortcutPermissionError] = useState("");
  const [canvasFocused, setCanvasFocused] = useState(false);
  const [sharpSupported,setSharpSupported]=useState(false),[qhdSupported,setQhdSupported]=useState(false);
  useEffect(()=>{
    let live=true;
    void supportedScreenCodecs("qhd").then(()=>{if(live)setQhdSupported(true);},()=>{});
    void supportedScreenCodecs("sharp").then(()=>{if(live)setSharpSupported(true);},()=>{});
    return()=>{live=false;};
  },[]);
  const [quality,setQuality]=useState<ScreenQuality>(mobile?"smooth":SCREEN_DEFAULT_QUALITY),[legacyQuality,setLegacyQuality]=useState(false);
  // Sessions and barriers belong to one Host. An unreachable previous Host
  // must not block opening the newly selected one, or clean up its sessions.
  const lifecycles=useRef(new WeakMap<HubConnection,{opening:Promise<void>;retiring:Promise<void>;sessions:Set<string>}>());
  const lifecycle=lifecycles.current.get(connection)??{opening:Promise.resolve(),retiring:Promise.resolve(),sessions:new Set<string>()};
  lifecycles.current.set(connection,lifecycle);
  const retire=()=>{const task=lifecycle.retiring.catch(()=>undefined).then(async()=>{for(const id of lifecycle.sessions){await connection.screenStop(id);lifecycle.sessions.delete(id);}});lifecycle.retiring=task;return task;};
  const pressedButtons = useRef(new Map<0|1|2, 1|2|3>());
  const buttonPointer = useRef<number | undefined>(undefined);
  const [modifierMode, setModifierMode] = useState<ScreenModifierMode>("command"), lastClick = useRef<{button:number;x:number;y:number;at:number;count:1|2|3}|undefined>(undefined);
  const knownTarget = useRef<{connection:HubConnection;platform:ScreenTargetPlatform}|undefined>(undefined);
  const tcpHint = useRef<{connection: HubConnection; url?: string; route?: ScreenRouteKind}>(undefined);
  const visibleNow=useRef(visible);visibleNow.current=visible;
  const panel=useRef<HTMLElement>(null),canvas=useRef<HTMLCanvasElement>(null),video=useRef<HTMLVideoElement>(null),audio=useRef<HTMLAudioElement>(null),keyboardButton=useRef<HTMLButtonElement>(null),tray=useRef<HTMLDivElement>(null),viewer=useRef<RemoteScreenViewer>(undefined),attempt=useRef(0);
  const hostAudioKey=connection.identity.hubPublicKey||hostName;
  const [audioPref,setAudioPref]=useState<ScreenAudioPref>(()=>readScreenAudioPref(hostAudioKey));
  const audioPrefRef=useRef(audioPref);audioPrefRef.current=audioPref;
  const [transportPreference,setTransportPreference]=useState<ScreenTransportPreference>(()=>readScreenTransportPreference(hostAudioKey));
  const transportPreferenceRef=useRef(transportPreference);transportPreferenceRef.current=transportPreference;
  const [transportOpen,setTransportOpen]=useState(false);
  const transportTriggerRef=useRef<HTMLButtonElement>(null);
  const transportMenuRef=useRef<HTMLDivElement>(null);
  const audioSyncEpoch=useRef(0);
  const refreshConnectedAudioRef=useRef<()=>void>(()=>{});
  const lastAudioStallRefreshAt=useRef(-Infinity);
  const [status,setStatus]=useState<ScreenStatus>(),[display,setDisplay]=useState(""),[error,setError]=useState(""),[statusError,setStatusError]=useState(""),[notice,setNotice]=useState(""),[state,setState]=useState<ViewerState>({state:"closed",controlling:false,pending:false,fresh:false}),[lastAutoRelease,setLastAutoRelease]=useState<ScreenAutoRelease>();
  // Require pointer/touch clicks on "Start control" to originate on that same
  // mounted Start button: a touch/pointer press begun on "Stop control" before
  // a state swap (lease end + fresh frames) must not activate the newly mounted
  // Start button on release, while keyboard and assistive activation still work.
  const controlPointerOrigin=useRef<{target:"start"|"other";button:HTMLButtonElement|null}|null>(null);
  const syntheticStartMouseDown=useRef(false);
  const clearControlPointerOrigin=()=>{controlPointerOrigin.current=null;syntheticStartMouseDown.current=false;};
  const recordControlPointerStart=(target:EventTarget|null)=>{
    const element=target instanceof Element?target:target instanceof Node?target.parentElement:null;
    const startButton=element?.closest<HTMLButtonElement>('button[data-screen-control="start"]')??null;
    syntheticStartMouseDown.current=false;
    controlPointerOrigin.current=startButton&&!startButton.disabled&&panel.current?.contains(startButton)
      ?{target:"start",button:startButton}
      :{target:"other",button:null};
  };
  useEffect(()=>{
    const onStart=(e:Event)=>recordControlPointerStart(e.target);
    const onCancel=()=>clearControlPointerOrigin();
    window.addEventListener("pointerdown",onStart,true);
    window.addEventListener("touchstart",onStart,true);
    window.addEventListener("pointercancel",onCancel,true);
    window.addEventListener("touchcancel",onCancel,true);
    return()=>{
      window.removeEventListener("pointerdown",onStart,true);
      window.removeEventListener("touchstart",onStart,true);
      window.removeEventListener("pointercancel",onCancel,true);
      window.removeEventListener("touchcancel",onCancel,true);
    };
  },[]);
  useLayoutEffect(()=>{clearControlPointerOrigin();},[connection,state.state,state.controlling,state.pending,state.autoResuming,state.fresh,landscape]);
  const onControlStartMouseDown=(e:React.MouseEvent<HTMLButtonElement>)=>{
    e.preventDefault();
    if(controlPointerOrigin.current?.target!=="start"||controlPointerOrigin.current.button!==e.currentTarget){
      syntheticStartMouseDown.current=true;
    }
  };
  const activateControlStart=(e:React.MouseEvent<HTMLButtonElement>,after?:()=>void)=>{
    const native=e.nativeEvent;
    const pointerType="pointerType" in native?(native as PointerEvent).pointerType:"";
    const pointerDriven=e.detail>0||pointerType!==""||syntheticStartMouseDown.current;
    const origin=controlPointerOrigin.current;
    clearControlPointerOrigin();
    if(pointerDriven&&(!origin||origin.target!=="start"||origin.button!==e.currentTarget))return;
    viewer.current?.control();
    after?.();
  };
  const [wide,setWide]=useState(false),[scale,setScale]=useState("fit"),[text,setText]=useState(""),[showText,setShowText]=useState(false),[bounds,setBounds]=useState<{left:number;top:number;width:number;height:number}>();
  const viewport=useRef<HTMLDivElement>(null),touch=useRef<ScreenTouch>(undefined),touchFrame=useRef(0),holdTimer=useRef<ReturnType<typeof setTimeout>>(undefined),composing=useRef(false);
  const [imeComposing,setImeComposing]=useState(false);
  const [transform,setTransform]=useState<ScreenTransform>({zoom:1,x:0,y:0}),[fitSize,setFitSize]=useState({width:640,height:360});
  const [dragMode,setDragMode]=useState(false);
  const dragModeNow=useRef(false);dragModeNow.current=dragMode;
  const applyDragMode=(next:boolean)=>{dragModeNow.current=next;setDragMode(next);touch.current?.setDragMode(next);};
  const clearTouch=()=>{clearTimeout(holdTimer.current);cancelAnimationFrame(touchFrame.current);touchFrame.current=0;touch.current?.cancel();};
  // Closing the tray removes its text field. If that field held focus (the
  // toggle never takes focus from it), focus would fall to <body> and the
  // viewer's input gate would close, so renewals stop and control lapses.
  // Hand it to the shown picture while the session lives, else to this toggle.
  // Only focus moves: nothing reconnects, resumes control or renews by itself;
  // a real blur, background or a closed session keeps its own outcome.
  const toggleKeyboard=()=>{
    setTools(false);if(!showText){setShowText(true);return;}
    const owned=!!tray.current?.contains(document.activeElement);setShowText(false);
    if(owned&&activeNow.current&&document.hasFocus())(state.state!=="closed"?canvas.current:keyboardButton.current)?.focus({preventScroll:true});
  };
  const silenceAudio=()=>{const el=audio.current;if(!el)return;try{el.pause();}catch{/* ignore */}el.muted=true;try{el.srcObject=null;}catch{/* ignore */}};
  const clearPicture=()=>{clearTouch();silenceAudio();if(canvas.current){canvas.current.width=1;canvas.current.height=1;}if(video.current){video.current.srcObject=null;}setText("");composing.current=false;setImeComposing(false);};
  // Background/lock ends a session exactly as before; on return the status line
  // says why (screen_background) until the next connect. Repeated lifecycle
  // events while away keep it; hiding the viewer starts fresh.
  const mobileForeground=useScreenMobileLifecycle(mobile,visible,reason=>{if(!reason)setNotice("");else if(viewer.current||state.state!=="closed")setNotice(reason);disconnect();clearPicture();});
  const activeNow=useRef(true);activeNow.current=!mobile||mobileForeground&&visible&&document.documentElement.dataset.mobileLocked!=="true";
  const chrome=useRef<HTMLDivElement>(null), hideTimer=useRef<ReturnType<typeof setTimeout>>(undefined), hoverTimer=useRef<ReturnType<typeof setTimeout>>(undefined), pointerInChrome=useRef(false), focusChromeOnReveal=useRef(false), swallowedToolbarKey=useRef(false);
  const [tools,setTools]=useState(false),[chromeVisible,setChromeVisible]=useState(true),[showMetrics,setShowMetrics]=useState(false);
  const chromeVisibleRef=useRef(true); chromeVisibleRef.current=chromeVisible;
  const [audioControlWarning,setAudioControlWarning]=useState(false);
  useEffect(()=>{if(!tools||!state.controlling&&!state.pending)setAudioControlWarning(false);},[tools,state.controlling,state.pending]);
  const closing=useRef<object>(undefined),[isClosing,setClosing]=useState(false);
  const shortcutMapper = useRef<ScreenFullscreenShortcutMapper>(undefined);
  const flushMapper = useCallback(() => {
    const ups = shortcutMapper.current?.reset() ?? [];
    for (const ev of ups) viewer.current?.input({ kind: "key", code: ev.code, down: ev.down });
  }, []);
  const releaseControl = useCallback(() => {
    pressedButtons.current.clear();
    buttonPointer.current = undefined;
    flushMapper();
    viewer.current?.release();
  }, [flushMapper]);
  const dispatchMappedKey = useCallback((input: ScreenShortcutKeyInput) => {
    const current = viewer.current;
    if (!current?.state.controlling || current.state.inputPaused || !shortcutMapper.current) return;
    const result = shortcutMapper.current.handleKey(input);
    for (const ev of result.events) current.input({ kind: "key", code: ev.code, down: ev.down });
    if (result.releaseControl) current.release();
  }, []);
  const dispatchMappedKeyRef = useRef(dispatchMappedKey);
  dispatchMappedKeyRef.current = dispatchMappedKey;
  const syncCanvasFocus = useCallback(() => {
    setCanvasFocused(!!canvas.current && document.hasFocus() && document.activeElement === canvas.current && document.visibilityState === "visible");
  }, []);
  // Navigation hides this Host-owned viewer without unmounting it. A pending
  // close belongs to the visibility instance where the user requested it.
  useEffect(()=>{setClosing(false);return()=>{closing.current=undefined;};},[connection,visible]);
  const fullscreen=useScreenFullscreen(panel,visible,releaseControl,!mobile&&fullscreenShortcuts&&state.controlling&&!state.inputPaused&&canvasFocused);
  const desktopFullscreen=!mobile&&fullscreen.active;
  const fullscreenUi=useRef({desktopFullscreen,fresh:state.fresh,tools,transportOpen,inputPaused:!!state.inputPaused,closed:state.state==="closed"});
  fullscreenUi.current={desktopFullscreen,fresh:state.fresh,tools,transportOpen,inputPaused:!!state.inputPaused,closed:state.state==="closed"};
  useEffect(()=>{if(state.state==="closed")setLegacyQuality(false);},[state.state]);
  useEffect(()=>{if(desktopFullscreen){canvas.current?.focus({preventScroll:true});syncCanvasFocus();}},[desktopFullscreen,syncCanvasFocus]);
  const isChromeHovered=()=>{
    try{return !!chrome.current?.matches?.(":hover");}catch{return false;}
  };
  const canAutoHideChrome=(ignoreHover=false)=>{
    const ui=fullscreenUi.current;
    return ui.desktopFullscreen&&ui.fresh&&!ui.tools&&!ui.transportOpen&&!ui.inputPaused&&!pointerInChrome.current&&(ignoreHover||!isChromeHovered())&&!focusChromeOnReveal.current&&!chrome.current?.contains(document.activeElement);
  };
  const cancelHoverReveal=()=>{clearTimeout(hoverTimer.current);hoverTimer.current=undefined;};
  const reveal=()=>{clearTimeout(hideTimer.current);hideTimer.current=undefined;chromeVisibleRef.current=true;setChromeVisible(true);};
  const hideLater=(ignoreHover=false)=>{
    clearTimeout(hideTimer.current);hideTimer.current=undefined;
    if(canAutoHideChrome(ignoreHover)){
      hideTimer.current=setTimeout(()=>{
        hideTimer.current=undefined;
        if(!canAutoHideChrome())return;
        chromeVisibleRef.current=false;setChromeVisible(false);
      },FULLSCREEN_CHROME_AUTOHIDE_MS);
    }
  };
  const openChromeImmediate=()=>{cancelHoverReveal();reveal();hideLater();};
  const nativeToolbar = useRef<() => void>(()=>{});
  const collapseChrome=(restoreCanvasFocus=true)=>{
    cancelHoverReveal();clearTimeout(hideTimer.current);hideTimer.current=undefined;
    pointerInChrome.current=false;
    focusChromeOnReveal.current=false;
    const chromeFocused=!!chrome.current?.contains(document.activeElement);
    chromeVisibleRef.current=false;setTools(false);setTransportOpen(false);setChromeVisible(false);
    if(restoreCanvasFocus&&chromeFocused){
      if(!fullscreenUi.current.closed&&canvas.current)canvas.current.focus({preventScroll:true});
      else if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
    }
  };
  const startHoverReveal=()=>{
    if(!fullscreenUi.current.desktopFullscreen||chromeVisibleRef.current||hoverTimer.current!==undefined)return;
    hoverTimer.current=setTimeout(()=>{
      hoverTimer.current=undefined;
      if(!fullscreenUi.current.desktopFullscreen||chromeVisibleRef.current)return;
      reveal();hideLater();
    },FULLSCREEN_HOVER_DWELL_MS);
  };
  // The pull-tab handle hangs below the zone; resting on it is not the top edge.
  const edgeHoverReveal=(e:{clientY:number;currentTarget:Element})=>{if(e.clientY-e.currentTarget.getBoundingClientRect().top<=FULLSCREEN_HOVER_EDGE_PX)startHoverReveal();else cancelHoverReveal();};
  useEffect(()=>{pointerInChrome.current=false;focusChromeOnReveal.current=false;},[desktopFullscreen]);
  useEffect(()=>{cancelHoverReveal();reveal();hideLater();return()=>{cancelHoverReveal();clearTimeout(hideTimer.current);hideTimer.current=undefined;};},[desktopFullscreen,state.fresh,state.inputPaused]);
  useLayoutEffect(()=>{
    if(!focusChromeOnReveal.current)return;
    focusChromeOnReveal.current=false;
    if(!desktopFullscreen||!chromeVisible)return;
    const firstFocusable=Array.from(
      chrome.current?.querySelectorAll<HTMLElement>("button, select, input, textarea, summary, a[href], [tabindex]")??[],
    ).find(el=>{
      if(("disabled" in el&&(el as HTMLButtonElement).disabled)||el.hasAttribute("disabled"))return false;
      if(el.hidden||el.getAttribute("aria-hidden")==="true"||el.closest("[hidden], [inert]"))return false;
      const tabIndex=el.getAttribute("tabindex");
      return tabIndex===null||Number(tabIndex)>=0;
    });
    firstFocusable?.focus({preventScroll:true});
    if(chrome.current?.contains(document.activeElement)){clearTimeout(hideTimer.current);hideTimer.current=undefined;}
    else hideLater();
  },[desktopFullscreen,chromeVisible]);
  nativeToolbar.current = () => {
    if(chromeVisibleRef.current)collapseChrome();
    else openChromeImmediate();
  };
  useEffect(()=>{if(!desktopFullscreen)return;if(tools||transportOpen)reveal();else if(chromeVisibleRef.current)hideLater();},[desktopFullscreen,tools,transportOpen]);
  useEffect(()=>{
    if(!desktopFullscreen||!visible){swallowedToolbarKey.current=false;return;}
    const onKeyDown=(event:KeyboardEvent)=>{
      if(!isFullscreenToolbarShortcut(event))return;
      event.preventDefault();event.stopPropagation();
      swallowedToolbarKey.current=true;
      if(event.repeat)return;
      if(chromeVisibleRef.current)collapseChrome();
      else openChromeImmediate();
    };
    const onKeyUp=(event:KeyboardEvent)=>{
      if(swallowedToolbarKey.current&&(event.code==="KeyT"||(!event.code&&event.key.toLowerCase()==="t"))){
        swallowedToolbarKey.current=false;
        event.preventDefault();event.stopPropagation();
      }
    };
    document.addEventListener("keydown",onKeyDown,true);
    document.addEventListener("keyup",onKeyUp,true);
    return()=>{document.removeEventListener("keydown",onKeyDown,true);document.removeEventListener("keyup",onKeyUp,true);swallowedToolbarKey.current=false;};
  },[desktopFullscreen,visible]);
  useEffect(()=>{if(mobile)clearPicture();else silenceAudio();setAudioPref(readScreenAudioPref(hostAudioKey));const savedTransport=readScreenTransportPreference(hostAudioKey);transportPreferenceRef.current=savedTransport;setTransportPreference(savedTransport);setTransportOpen(false);audioSyncEpoch.current++;applyDragMode(false);setStatus(undefined);setDisplay("");setError("");setStatusError("");setNotice("");setLastAutoRelease(undefined);setQuality(mobile?"smooth":SCREEN_DEFAULT_QUALITY);setLegacyQuality(false);setText("");setShowText(false);setTools(false);lastClick.current=undefined;setState({state:"closed",controlling:false,pending:false,fresh:false});return()=>{++attempt.current;clearTouch();silenceAudio();viewer.current?.dispose();viewer.current=undefined;void retire().catch(()=>undefined);};},[connection]);
  // While disconnected, refresh permissions and displays after the target
  // recovers or the user returns from Settings. Never reuse another Host's data.
  useEffect(()=>{
    if(!visible||mobile&&!mobileForeground||state.state!=="closed")return;
    let live=true,reading=false;
    const read=async()=>{if(reading||!live||document.visibilityState!=="visible")return;reading=true;const n=attempt.current;
      try{const s=await connection.screenStatus();if(live&&n===attempt.current){setStatus(s);setDisplay(id=>s.desktop?.displays.some(d=>d.id===id)?id:s.desktop?.displays[0]?.id??"");setStatusError("");}}
      catch(e){if(live&&n===attempt.current){setStatus(undefined);setDisplay("");setStatusError(e instanceof Error?e.message:String(e));}}finally{reading=false;}};
    void read();const timer=setInterval(()=>void read(),3000),focus=()=>void read();
    window.addEventListener("focus",focus);document.addEventListener("visibilitychange",focus);
    return()=>{live=false;clearInterval(timer);window.removeEventListener("focus",focus);document.removeEventListener("visibilitychange",focus);};
  },[connection,visible,state.state,mobile,mobileForeground]);
  // While connected with sound on (audio-capable Host), periodically synchronize
  // authoritative audioStatus so mid-session Host allowAudio changes and
  // target capture_ended events propagate promptly without touching /screen/v1/control.
  useEffect(()=>{
    if(!visible||mobile&&!mobileForeground||state.state==="closed"||!connState.screenAudioAvailable){
      refreshConnectedAudioRef.current=()=>{};
      return;
    }
    let live=true,reading=false;
    const read=async()=>{
      if(reading||!live||document.visibilityState!=="visible")return;
      reading=true;
      const n=attempt.current,syncEpoch=audioSyncEpoch.current;
      try{
        const s=await connection.screenStatus();
        if(live&&n===attempt.current){
          setStatus(s);
          if(syncEpoch===audioSyncEpoch.current)viewer.current?.syncAudioStatus(s.audioStatus);
        }
      }catch{/* keep live video/status intact on transient poll errors */}finally{reading=false;}
    };
    refreshConnectedAudioRef.current=()=>{
      const now=performance.now();
      if(now-lastAudioStallRefreshAt.current<1000)return;
      lastAudioStallRefreshAt.current=now;
      void read();
    };
    if (!audioPref.enabled) {
      // An explicit availability check should work even before the first opt-in.
      return () => {live=false;refreshConnectedAudioRef.current=()=>{};};
    }
    const timer=setInterval(()=>void read(),3000),focus=()=>void read();
    window.addEventListener("focus",focus);document.addEventListener("visibilitychange",focus);
    return()=>{live=false;refreshConnectedAudioRef.current=()=>{};clearInterval(timer);window.removeEventListener("focus",focus);document.removeEventListener("visibilitychange",focus);};
  },[connection,visible,state.state,mobile,mobileForeground,connState.screenAudioAvailable,audioPref.enabled]);
  useEffect(() => {
    if (tools && !audioPref.enabled) refreshConnectedAudioRef.current();
  }, [tools, audioPref.enabled]);
  useEffect(()=>{
    const update=()=>{
      const nowVisible=visible&&(!mobile||mobileForeground)&&document.visibilityState==="visible";
      if(!nowVisible){silenceAudio();viewer.current?.setAudioOutput({visible:false});}else{viewer.current?.setAudioOutput({visible:true});}
      viewer.current?.visibility(visible&&document.visibilityState==="visible");syncCanvasFocus();
    };
    update();
    const focus=()=>{update();if(!mobile)viewer.current?.resumeInput();};
    const blur=()=>{lastClick.current=undefined;pressedButtons.current.clear();buttonPointer.current=undefined;setCanvasFocused(false);if(mobile)releaseControl();else{flushMapper();viewer.current?.pauseInput();}};
    document.addEventListener("visibilitychange",update);
    window.addEventListener("focus",focus);
    window.addEventListener("blur",blur);
    return()=>{
      document.removeEventListener("visibilitychange",update);
      window.removeEventListener("focus",focus);
      window.removeEventListener("blur",blur);
    };
  },[visible,mobile,mobileForeground,releaseControl,flushMapper,syncCanvasFocus]);
  useLayoutEffect(()=>{
    const element=viewport.current;if(!mobile||!element)return;
    const next=new ScreenTouch({width:1,height:1,imageWidth:state.width??640,imageHeight:state.height??360},event=>{if(event.kind==="wheel")viewer.current?.wheel(event);else viewer.current?.input(event);},setTransform);touch.current=next;next.setControl(state.controlling&&state.fresh);next.setDragMode(dragModeNow.current);
    // Rotation and new streams refit. Height-only shifts (a landscape system
    // keyboard, or chrome height changing while zoomed in) keep scale and place.
    let keyboardBefore=false;
    const measure=()=>{clearTouch();const size={width:element.clientWidth,height:element.clientHeight,imageWidth:state.width??640,imageHeight:state.height??360},keyboard=document.documentElement.dataset.keyboardOpen==="true";
      if(landscapeNow.current&&(keyboard||keyboardBefore)||next.transform.zoom>1)next.reframe(size);else next.resize(size);keyboardBefore=keyboard;setFitSize(next.dimensions);};
    const observer=new ResizeObserver(measure);observer.observe(element);measure();return()=>{observer.disconnect();clearTouch();if(touch.current===next)touch.current=undefined;};
  },[mobile,state.width,state.height]);
  useEffect(()=>{clearTouch();const active=state.controlling&&state.fresh;touch.current?.setControl(active);if(!active)applyDragMode(false);},[state.controlling,state.fresh]);
  useEffect(()=>{const target=canvas.current;if(!target)return;const wheel=(e:WheelEvent)=>{const current=viewer.current;if(!current?.state.controlling||current.state.inputPaused)return;e.preventDefault();const factor=e.deltaMode===1?16:e.deltaMode===2?target.clientHeight:1;current.wheel({kind:"wheel",...point(e),dx:Math.max(-2000,Math.min(2000,e.deltaX*factor)),dy:Math.max(-2000,Math.min(2000,e.deltaY*factor))});};target.addEventListener("wheel",wheel,{passive:false});return()=>target.removeEventListener("wheel",wheel);},[]);
  useLayoutEffect(()=>{if(!wide||!visible){setBounds(undefined);return;}const shell=panel.current?.parentElement,main=shell?.querySelector<HTMLElement>(":scope > .conversation-main");if(!shell||!main)return;const measure=()=>{const a=shell.getBoundingClientRect(),b=main.getBoundingClientRect();setBounds({left:b.left-a.left,top:b.top-a.top,width:a.right-b.left,height:b.height});};const ro=new ResizeObserver(measure);ro.observe(shell);ro.observe(main);measure();return()=>ro.disconnect();},[wide,visible]);
  const connect=(requested:ScreenQuality=quality,legacy=legacyQuality)=>{
    if(mobile&&!activeNow.current)return;
    const n=++attempt.current,previous=lifecycle.opening;
    viewer.current?.dispose();viewer.current=undefined;setError("");setNotice("");setState({state:"connecting",controlling:false,pending:false,fresh:false});
    const run=async()=>{let cleanupOnError=false;try{
      // An earlier open may still return a session after cancellation. It owns
      // its cleanup; do not let a replacement race ahead of that response.
      await previous;await retire();if(n!==attempt.current)return;
      const statusRoute = connection.state.route?.url;
      const s=await connection.screenStatus();if(n!==attempt.current)return;setStatus(s);setStatusError("");
      if(!s.enabled)throw new Error("screen_disabled");if(s.permission==="none")throw new Error("screen_not_authorized");if(s.desktop?.locked)throw new Error("screen_locked");if(s.desktop&&s.desktop.capture!=="granted")throw new Error("screen_capture_denied");
      const d=s.desktop?.displays.find(d=>d.id===display);if(!s.desktop||!d)throw new Error("screen_service_offline");
      const explicit=connection.state.screenQualityAvailable&&!legacy;
      if(explicit&&requested==="qhd"&&!connection.state.screenQhdAvailable)throw new Error("screen_quality_qhd_host_unsupported");
      const codecs=await supportedScreenCodecs(explicit?requested:SCREEN_DEFAULT_QUALITY);if(n!==attempt.current)return;
      // What this App can hold unacknowledged, named only to a Host that knows the field.
      const flight=connection.state.screenFlightAvailable?await screenViewerFlight():undefined;if(n!==attempt.current)return;
      const openStartMs = Date.now(), openMonoStart = performance.now();
      const adaptiveResolution = connection.state.screenAdaptiveAvailable && !mobile ? true : undefined;
      const result=await connection.screenOpen({desktopId:s.desktop.desktopId,displayId:d.id,displayRevision:d.revision,requestId:crypto.randomUUID(),codecs,...(explicit?{quality:requested}:{}),...(flight?{flight}:{}),...(adaptiveResolution?{adaptiveResolution}:{})}, !mobile);
      const openEndMs = Date.now(), openMonoRtt = Math.max(0, performance.now() - openMonoStart);
      const serverTimeOffsetMs = typeof (result as { serverTimeOffsetMs?: number }).serverTimeOffsetMs === "number"
        ? (result as { serverTimeOffsetMs: number }).serverTimeOffsetMs
        : estimateServerTimeOffset(result.join.serverTime, openStartMs, openEndMs, openMonoRtt);
      lifecycle.sessions.add(result.join.session.id);cleanupOnError=true;
      if(n!==attempt.current||!canvas.current){cleanupOnError=false;await retire();return;}
      if(explicit&&result.join.quality!==requested)throw new Error("screen_quality_unconfirmed");
      setQuality(result.join.quality??SCREEN_DEFAULT_QUALITY);
      const route = connection.state.route;
      tcpHint.current = { connection, url: statusRoute, route: s.udpStatus?.tcpRoute ?? s.udpStatus?.route };
      const connectRoute = resolveScreenRoute(route?.name, route?.url === statusRoute ? tcpHint.current.route : undefined);
      const connectTarget = s.desktop.platform ?? (knownTarget.current?.connection===connection?knownTarget.current.platform:undefined) ?? "unknown";
      const metricsOpts = { routeHint: connectRoute, udpRequested: s.udpStatus?.enabled ?? false, transportPreference: transportPreferenceRef.current, serverTimeOffsetMs, rtcSignaling: result.rtcSignaling, videoElement: video.current ?? undefined, audioElement: audio.current ?? undefined, audioEnabled: audioPrefRef.current.enabled, onAudioStall: () => refreshConnectedAudioRef.current(), targetPlatform: connectTarget };
      const shortcutCallbacks = !mobile ? {
        onNativeShortcutKey: (event: { code: string; down: boolean; repeat: boolean; modifiers: number }) => {
          if (n !== attempt.current) return;
          if (event.code === "KeyT" && fullscreenUi.current.desktopFullscreen) {
            const chord = SCREEN_SHORTCUT_MOD.ctrl | SCREEN_SHORTCUT_MOD.alt | SCREEN_SHORTCUT_MOD.shift;
            if (swallowedToolbarKey.current || (event.down && event.modifiers === chord)) {
              const first = !swallowedToolbarKey.current;
              swallowedToolbarKey.current = event.down;
              if (first && event.down && !event.repeat) nativeToolbar.current();
              return;
            }
          }
          dispatchMappedKeyRef.current({ code: event.code, down: event.down, repeat: event.repeat, native: true, modifiers: event.modifiers });
        },
        onNativeShortcutEscape: () => {
          shortcutMapper.current?.reset();
          unlockFullscreenKeyboard();
        },
        onNativeShortcutState: (captureState: { active: boolean; reason?: string }) => {
          // A failed capture (e.g. its queue overflowed) may have lost key-ups: lift everything held.
          if (!captureState.active && captureState.reason === "screen_shortcut_failed") flushMapper();
          if (captureState.reason === "screen_shortcut_permission_required") {
            setShortcutStatus(prev => prev ? { ...prev, active: false, permission: "missing" } : { supported: true, platform: window.tarobotDesktop?.platform ?? "darwin", permission: "missing", accessibility: false, inputMonitoring: false, active: false });
          } else {
            setShortcutStatus(prev => prev ? { ...prev, active: captureState.active } : prev);
          }
        },
      } : {};
      const next=new RemoteScreenViewer(result.join,canvas.current,value=>{if(n===attempt.current){if(mobile&&value.state==="closed")clearPicture();if(value.lastAutoRelease)setLastAutoRelease(value.lastAutoRelease);setState(value);}},mobile?{...metricsOpts,transport:mobileScreenViewerTransport,flight,inputActive:()=>activeNow.current&&document.hasFocus()&&document.visibilityState==="visible"&&!!panel.current?.contains(document.activeElement)}:{...metricsOpts,...shortcutCallbacks,flight});viewer.current=next;
      next.visibility(visibleNow.current&&document.visibilityState==="visible");await next.open(result.network);
      if(n!==attempt.current){next.dispose();cleanupOnError=false;await retire();return;}
      next.visibility(visibleNow.current&&document.visibilityState==="visible");
    }catch(e){if(n===attempt.current){viewer.current?.dispose();viewer.current=undefined;setError(mobile&&e instanceof Error&&e.message==="screen_decoder_unavailable"?"screen_mobile_decoder_unavailable":e instanceof Error?e.message:String(e));setState({state:"closed",controlling:false,pending:false,fresh:false});}if(cleanupOnError)await retire().catch(()=>undefined);}};
    lifecycle.opening=run();return lifecycle.opening;
  };
  const disconnect=()=>{flushMapper();unlockFullscreenKeyboard();setLegacyQuality(false);applyDragMode(false);const n=++attempt.current;clearTouch();silenceAudio();viewer.current?.dispose();viewer.current=undefined;if(mobile)clearPicture();setState({state:"closed",controlling:false,pending:false,fresh:false});void retire().catch(e=>{if(n===attempt.current)setError(e instanceof Error?e.message:String(e));});};
  const closeViewer=async()=>{
    if(closing.current)return;
    const token={};closing.current=token;setClosing(true);disconnect();
    // Keep the fullscreen element mounted until the browser has exited. A
    // failed exit leaves a disconnected viewer with working retry controls.
    // Host changes/unmount invalidate this close before its await can finish.
    try{if(await fullscreen.exit()&&closing.current===token)close();}
    finally{if(closing.current===token){closing.current=undefined;setClosing(false);}}
  };
  const changeQuality=(value:ScreenQuality)=>{setQuality(value);setError("");if(state.state!=="closed")void connect(value);};
  const point=(e:{clientX:number;clientY:number})=>{const b=canvas.current!.getBoundingClientRect();return{x:Math.max(0,Math.min(1,(e.clientX-b.left)/b.width)),y:Math.max(0,Math.min(1,(e.clientY-b.top)/b.height))};};
  // Pointer Events deliver intermediate button transitions as pointermove.
  // Only synchronize a gesture started on this canvas. A focus-restoring up
  // or a drag entering the canvas must never synthesize a remote click.
  const syncButtons = (e: {clientX:number;clientY:number;button:number;buttons:number;pointerId:number}, phase:"down"|"move"|"up") => {
    const current = viewer.current;
    if (!current?.state.controlling || current.state.inputPaused) return;
    if (phase === "down") {
      if (e.button < 0 || e.button > 2 || (buttonPointer.current !== undefined && buttonPointer.current !== e.pointerId)) return;
      buttonPointer.current = e.pointerId;
    }
    if (buttonPointer.current !== e.pointerId) return;
    const held = pressedButtons.current;
    const mask = phase === "up" ? 0 : phase === "down" ? POINTER_BUTTON_MASK[e.button]! : e.buttons;
    for (const [button,count] of held) {
      if (mask & POINTER_BUTTON_MASK[button]!) continue;
      held.delete(button);
      current.input({kind:"button", ...point(e), button, down:false, clicks:count});
    }
    for (const button of [0,1,2] as const) {
      if (!(mask & POINTER_BUTTON_MASK[button]) || held.has(button)) continue;
      const at=performance.now(), last=lastClick.current;
      const count=last && last.button===button && at-last.at<=450 && Math.hypot(e.clientX-last.x,e.clientY-last.y)<=4 && last.count<3
        ? (last.count+1) as 2|3 : 1;
      lastClick.current={button,x:e.clientX,y:e.clientY,at,count};
      held.set(button,count);
      current.input({kind:"button", ...point(e), button, down:true, clicks:count});
    }
    if (phase === "up" || !(mask & 7)) buttonPointer.current=undefined;
  };
  useEffect(() => {
    if (!state.controlling || state.inputPaused) {
      pressedButtons.current.clear();
      buttonPointer.current = undefined;
    }
  }, [state.controlling,state.inputPaused]);

  const touchPoint=(e:{clientX:number;clientY:number})=>{const b=viewport.current!.getBoundingClientRect();return{x:e.clientX-b.left,y:e.clientY-b.top};};
  const shortcut=(codes:readonly string[])=>{if(!state.controlling)return;canvas.current?.focus();for(const code of codes)viewer.current?.input({kind:"key",code,down:true});for(const code of [...codes].reverse())viewer.current?.input({kind:"key",code,down:false});};
  // The landscape editor is one line tall: a typed line break scrolls the words out of
  // sight while they still go out on Send, so there the keyboard's Enter sends instead.
  const mobileEditor = useRef<HTMLTextAreaElement>(null), sendMobileText = useRef(() => {});
  const mobileTextReady = !imeComposing && state.controlling && screenInputEventSchema.safeParse({ kind: "text", text }).success;
  sendMobileText.current = () => {
    if (composing.current || !mobileTextReady) return;
    if (viewer.current?.input({ kind: "text", text })) setText("");
  };
  useEffect(() => {
    const editor = mobileEditor.current;
    if (!editor || !landscape) return;
    const onBeforeInput = (event: InputEvent) => {
      // Non-cancellable keyboard events also reach onChange. Give that path
      // sole ownership of sending, so a single Enter never sends twice.
      if (!event.cancelable || !typedLineBreak(event)) return;
      event.preventDefault();
      if (!event.isComposing) sendMobileText.current();
    };
    editor.addEventListener("beforeinput", onBeforeInput);
    return () => editor.removeEventListener("beforeinput", onBeforeInput);
  }, [landscape, mobile, showText]);
  const changeMobileText = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const next = event.target.value, at = event.target.selectionStart - 1;
    const input = event.nativeEvent as InputEvent;
    if (landscape && typedLineBreak(input) && next[at] === "\n" && next.length <= text.length + 1
      && text.startsWith(next.slice(0, at)) && text.endsWith(next.slice(at + 1))) {
      if (!input.isComposing) sendMobileText.current();
      return;
    }
    setText(next);
  };
  // Keys and shortcuts follow the controlled computer; mobile hardware keys
  // use the controller platform instead of the browser user-agent brand.
  const target = status?.desktop?.platform ?? "macos", remap = screenModifierModeApplies(controller, target);
  // Legacy and touch sessions retain the captured pointer. On a negotiated
  // desktop, a small local aim point distinguishes feedback from the remote
  // arrow when the capturer cannot separate it or the app uses a custom shape.
  const pointer = !mobile && state.controlling && !state.inputPaused && state.fresh ? state.pointer ?? "none" : undefined;
  const aimPointer = pointer === "embedded";
  // A focus pause (#777) keeps control but never keeps the OS-level shortcut capture.
  const shortcutCaptureActive = !mobile && fullscreenShortcuts && fullscreen.active && state.controlling && !state.inputPaused && canvasFocused;
  const shortcutSummary = screenFullscreenShortcutSummary(controller, target);
  const refreshShortcutStatus = useCallback(async () => {
    if (mobile || !isElectron()) return;
    try {
      const next = await invoke<ViewerShortcutStatus>("screen_viewer_shortcut_status");
      setShortcutStatus(next);
      if (next.permission !== "missing") setShortcutPermissionError("");
    } catch {
      // Non-Electron or older bridge.
    }
  }, [mobile]);
  useEffect(() => {
    if (!visible || mobile || !isElectron()) return;
    void refreshShortcutStatus();
    const onFocus = () => { void refreshShortcutStatus(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [visible, mobile, tools, fullscreen.active, refreshShortcutStatus]);
  useEffect(() => {
    syncCanvasFocus();
  }, [state.controlling, state.state, fullscreen.active, syncCanvasFocus]);
  useEffect(() => {
    const config = { controller, target, modifierMode, fullscreenShortcutsEnabled: shortcutCaptureActive } as const;
    if (!shortcutMapper.current) {
      shortcutMapper.current = new ScreenFullscreenShortcutMapper(config);
    } else {
      const releases = shortcutMapper.current.configure(config);
      for (const ev of releases) viewer.current?.input({ kind: "key", code: ev.code, down: ev.down });
    }
    viewer.current?.setFullscreenShortcuts(shortcutCaptureActive);
    if (shortcutCaptureActive) {
      lockFullscreenKeyboard();
    } else {
      unlockFullscreenKeyboard();
    }
    return () => {
      unlockFullscreenKeyboard();
      viewer.current?.setFullscreenShortcuts(false);
    };
  }, [controller, target, modifierMode, shortcutCaptureActive]);
  useEffect(() => {
    if (!state.controlling || state.inputPaused) shortcutMapper.current?.reset();
  }, [state.controlling, state.inputPaused]);
  const toggleFullscreenShortcuts = (next: boolean) => {
    if (!next) {
      flushMapper();
      setShortcutPermissionError("");
    }
    setFullscreenShortcuts(next);
    writeFullscreenShortcutsEnabled(next);
  };
  const dismissShortcutHint = () => {
    writeFullscreenShortcutsHintDismissed(true);
    setShortcutHintDismissed(true);
    setPermissionNoticeDismissed(true);
    setShortcutPermissionError("");
    canvas.current?.focus({ preventScroll: true });
    syncCanvasFocus();
  };
  const openShortcutPermission = async (kind: "accessibility" | "input-monitoring") => {
    if (!desktopMac || shortcutPermissionBusy) return;
    releaseControl();
    setShortcutPermissionBusy(true);
    setShortcutPermissionError("");
    try {
      const updated = await invoke<ViewerShortcutStatus>("screen_viewer_shortcut_permission", { kind });
      setShortcutStatus(updated);
    } catch {
      setShortcutPermissionError(t("未能打开系统设置，请手动前往「隐私与安全性」授权。"));
    } finally {
      setShortcutPermissionBusy(false);
    }
  };
  const macPermissionMissing = desktopMac && shortcutStatus?.permission === "missing";
  const showShortcutHint = !mobile && fullscreen.active && fullscreenShortcuts && (
    (state.controlling && (!shortcutHintDismissed || (macPermissionMissing && !permissionNoticeDismissed)))
    || (macPermissionMissing && (shortcutPermissionBusy || !!shortcutPermissionError))
  );
  // Reasons name the computer last read for this Host: once a session ends its
  // desktop service may be gone (sleep, App quit), leaving no platform to read.
  if(status?.desktop?.platform)knownTarget.current={connection,platform:status.desktop.platform};
  const errorTarget = status?.desktop?.platform ?? (knownTarget.current?.connection===connection?knownTarget.current.platform:undefined) ?? "unknown";
  const blocked = status ? !status.enabled ? "screen_disabled" : status.permission === "none" ? "screen_not_authorized"
    : !status.desktop ? "screen_service_offline" : status.desktop.locked ? "screen_locked"
    : status.desktop.capture !== "granted" ? "screen_capture_denied" : !status.desktop.displays.length ? "screen_display_unavailable" : "" : "";
  // A status read that failed in transport (no reason code) must not hide the
  // localized reason that ended the session.
  const endedBy=state.reason||(state.state==="closed"&&!blocked?notice:""),statusShown=statusError&&!(endedBy&&!isScreenReasonCode(statusError));
  const recoveredPauseText = !error && !statusShown && state.fresh && !state.controlling && !state.pending && !state.autoResuming && !state.autoResumeExhausted
    ? state.reason === "screen_transport_fallback"
      ? t("UDP 画面中断，已切回 TCP 查看，控制已暂停。新画面已恢复，点击开始控制即可继续。")
      : (state.reason === "screen_frame_stale" || state.reason === "screen_frame_or_lease_expired")
        ? t("画面曾短暂中断，控制已暂停。新画面已恢复，点击开始控制即可继续。")
        : ""
    : "";
  const stateText=error?screenError(error,errorTarget):statusShown?screenError(statusError,errorTarget):state.autoResuming?t("正在自动恢复控制…"):state.autoResumeExhausted?t("自动恢复控制已停止，请点击开始控制重试。"):recoveredPauseText?recoveredPauseText:state.reason?screenError(state.reason,errorTarget):state.controlling?(state.inputPaused?t("已暂停输入，点击画面继续"):mobile?(dragMode?t("正在控制 · 拖拽模式"):t("正在控制 · 可随时停止控制")):t("正在控制 · Ctrl+Alt+Shift+Esc 退出控制")):state.state==="connecting"?t("正在连接屏幕…"):state.state==="closed"?(blocked?screenError(blocked,errorTarget):notice?screenError(notice,errorTarget):t("尚未连接")):!state.fresh?t("画面暂未更新，控制已停止，请等待新画面。"):state.controlAllowed?t("查看中 · 点击开始控制后操作"):t("查看中 · 仅查看");
  const actualResolution=!error&&!statusError&&state.state!=="closed"&&state.fresh&&state.width&&state.height?`${state.width}×${state.height}`:"";
  const qualityHint=sharpSupported?t("720p 节省带宽，最高 3K 保留更多文字细节"):t("此设备不支持最高 3K 解码，请选择较低的可用清晰度。");
  const qualityTitle=!connection.state.screenQualityAvailable?t("更新主机后可选择清晰度"):legacyQuality?t("目标电脑的 App 暂不支持画质选择，请更新后重试，或以默认画质连接。"):actualResolution?t("当前 {0} · {1}",actualResolution,qualityHint):qualityHint;
  const qualitySelect=<select aria-label={t("画面清晰度")} title={qualityTitle} value={quality} disabled={!connection.state.screenQualityAvailable||legacyQuality||state.state==="connecting"} onChange={e=>changeQuality(e.target.value as ScreenQuality)}><option value="smooth">720p</option><option value="balanced">1080p</option><option value="qhd" disabled={!connState.screenQhdAvailable||!qhdSupported}>{t("2K（1440p）")}</option><option value="sharp" disabled={!sharpSupported}>{t("最高 3K")}</option></select>;
  // Landscape status label: a calm view fades after a few seconds, anything
  // that needs attention stays. Only opacity changes; the live region remains.
  const calm=state.state!=="closed"&&state.state!=="connecting"&&state.fresh&&!state.pending&&!state.autoResuming&&!state.autoResumeExhausted&&!error&&!statusShown&&!state.reason&&!imeComposing;
  const attention=!!(error||statusShown||(!state.autoResuming&&state.reason)||state.autoResumeExhausted||state.state==="closed"&&(blocked||notice));
  const resolution=!error&&!statusError&&!state.reason&&!state.autoResuming&&!state.autoResumeExhausted&&state.fresh&&state.width?` · ${state.width} × ${state.height}`:"";
  const statusLabel=`${hostName} · ${imeComposing?t("请先在键盘上确认候选词，再发送。"):stateText}${resolution}`;
  const [labelAwake,setLabelAwake]=useState(true),labelTimer=useRef<ReturnType<typeof setTimeout>>(undefined);
  const wakeLabel=()=>{clearTimeout(labelTimer.current);setLabelAwake(true);labelTimer.current=setTimeout(()=>setLabelAwake(false),SCREEN_STATUS_LABEL_MS);};
  useEffect(()=>{if(landscape)wakeLabel();return()=>clearTimeout(labelTimer.current);},[landscape,statusLabel]);
  // Rotation swaps the heading for the rail. If that removed the focused
  // control, keep focus in the viewer so its input gate stays open.
  const lastFocus=useRef<Element|null>(null);
  useLayoutEffect(()=>{const node=lastFocus.current;if(!mobile||!node||node.isConnected||document.activeElement&&document.activeElement!==document.body||!activeNow.current||!document.hasFocus())return;(state.state!=="closed"?canvas.current:keyboardButton.current)?.focus({preventScroll:true});},[landscape]);
  const hint = tcpHint.current;
  const activeRoute = resolveScreenRoute(connState.route?.name, hint?.connection === connection && hint.url === connState.route?.url ? hint.route : undefined);
  const udpEnabled = status?.udpStatus?.enabled;
  const udpRequested = udpEnabled ?? false;
  const udpConnected = state.metrics?.udpConnected === true;
  const hostUdpAvailability = resolveHostUdpAvailability({
    hostUdpBoostAvailable: connState.screenUdpBoostAvailable,
    status,
  });
  const activeRouteKind: ScreenRouteKind = state.metrics?.route ?? activeRoute;
  const transportBehavior = resolveEffectiveScreenTransport({
    preference: transportPreference,
    hostUdpAvailability,
    sessionState: state.state,
    udpConnected,
    rtcProgress: state.rtcProgress,
    rtcAttemptActive: state.rtcAttemptActive,
    controllingOnTcp: state.controlling && state.inputTransport === "tcp",
    rtcHdDecoderUnavailable: state.rtcHdDecoderUnavailable,
    hdQuality: screenQualityProfile(quality).h264Only,
  });
  const transportBadgeText = transportStatusBadgeLabel({
    preference: transportPreference,
    behavior: transportBehavior,
    route: activeRouteKind,
  });
  const transportBadgeCompact = transportStatusBadgeLabel({
    preference: transportPreference,
    behavior: transportBehavior,
    route: activeRouteKind,
    compact: true,
  });
  const transportHeaderPill = transportHeaderPillLabel({
    preference: transportPreference,
    behavior: transportBehavior,
    route: activeRouteKind,
  });
  const transportPathSummary = transportCurrentPathSummary({
    preference: transportPreference,
    behavior: transportBehavior,
    route: activeRouteKind,
    inputTransport: state.controlling ? state.inputTransport : state.metrics?.inputTransport,
  });
  const transportOptions = transportOptionDescriptors(hostUdpAvailability);
  // Auto went back to TCP because UDP was slower (#747 m1); the viewer clears it when UDP returns or the choice changes.
  const transportGateNotice = transportPreference === "auto" && state.state !== "closed" && state.transportGate?.reason === "udp_slower"
    ? t("UDP 延迟偏高，已自动改用 TCP") : "";
  const restoreTransportFocus = useCallback((wasControlling: boolean) => {
    const active = document.activeElement;
    if (!active || !transportMenuRef.current?.contains(active)) return;
    if (wasControlling || viewer.current?.state.controlling || viewer.current?.state.state !== "closed") {
      canvas.current?.focus({ preventScroll: true });
    } else {
      transportTriggerRef.current?.focus({ preventScroll: true });
    }
  }, []);
  const changeTransportPreference = useCallback((next: ScreenTransportPreference) => {
    const wasControlling = viewer.current?.state.controlling === true;
    restoreTransportFocus(wasControlling);
    transportPreferenceRef.current = next;
    setTransportPreference(next);
    writeScreenTransportPreference(hostAudioKey, next);
    if (next === "tcp") {
      setAudioControlWarning(false);
      silenceAudio();
    }
    viewer.current?.setTransportPreference?.(next);
    setTransportOpen(false);
  }, [hostAudioKey, restoreTransportFocus]);
  const retryTransportUdp = useCallback(() => {
    viewer.current?.retryUdp?.();
  }, []);
  useEffect(() => {
    if (!transportOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (state.controlling) {
        restoreTransportFocus(true);
      } else {
        transportTriggerRef.current?.focus({ preventScroll: true });
      }
      setTransportOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const targetNode = event.target as Node | null;
      if (!targetNode) return;
      if (transportMenuRef.current?.contains(targetNode) || transportTriggerRef.current?.contains(targetNode)) return;
      setTransportOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [transportOpen, state.controlling, restoreTransportFocus]);
  const openTransportSettings = () => {
    setTransportOpen(false);
    setTools(false);
    openSettings?.();
  };
  const renderTransportCardBody = (isMobileSheet: boolean) => <>
    <div className="screen-transport-header">
      <strong className="screen-transport-title"><Zap size={14} aria-hidden="true"/>{t("传输通道与切换")}</strong>
      <span className="screen-transport-live-pill" data-transport-state={transportBehavior.liveState}>
        <span className="screen-transport-dot" aria-hidden="true"/>
        {transportHeaderPill}
      </span>
    </div>
    <div className="screen-transport-path-row" data-status-tone={transportPathSummary.statusTone}>
      <span className="screen-transport-path-text">{transportPathSummary.pathText}</span>
      <span className={`screen-transport-status-tag is-${transportPathSummary.statusTone}`}>{transportPathSummary.statusText}</span>
    </div>
    {landscape && transportGateNotice && <div className="screen-transport-host-warning" role="status" data-transport-gate="udp_slower"><span>{transportGateNotice}</span></div>}
    <div className="screen-transport-options" role="radiogroup" aria-label={t("传输通道与切换")}>
      {transportOptions.map(option => {
        const selected = transportPreference === option.value;
        return <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={selected}
          className="screen-transport-option"
          data-transport-option={option.value}
          data-selected={selected ? "true" : "false"}
          disabled={option.disabled}
          onMouseDown={e => e.preventDefault()}
          onClick={() => changeTransportPreference(option.value)}
        >
          <span className="screen-transport-option-body">
            <span className="screen-transport-option-title">
              <strong>{option.label}</strong>
              {option.unavailableTag && <span className="screen-transport-tag">{option.unavailableTag}</span>}
            </span>
            <small>{option.description}</small>
          </span>
          <span className="screen-transport-check" aria-hidden="true">{selected ? <Check size={15}/> : null}</span>
        </button>;
      })}
    </div>
    {!hostUdpAvailability.available && (
      <div className="screen-transport-host-warning">
        <span>{status?.canManage && openSettings
          ? (isMobileSheet ? t("主机未开启 UDP 时可直达设置") : t("主机端未开 UDP 时，此处直接提供入口："))
          : transportUdpUnavailableReasonLabel(hostUdpAvailability.reason)}</span>
        {status?.canManage && openSettings && (
          <button type="button" className="screen-transport-settings-btn" onMouseDown={e => e.preventDefault()} onClick={openTransportSettings}>{t("屏幕控制设置")}</button>
        )}
      </div>
    )}
    {state.state !== "closed" && canRetryUdpIssue(transportBehavior.udpIssue) && (
      <div className="screen-transport-inline-actions">
        <button type="button" className="screen-transport-action" onMouseDown={e => e.preventDefault()} onClick={retryTransportUdp}>{t("重试 UDP")}</button>
        {transportPreference === "udp" && (
          <button type="button" className="screen-transport-action" onMouseDown={e => e.preventDefault()} onClick={() => changeTransportPreference("auto")}>{t("切回自动")}</button>
        )}
      </div>
    )}
    <div className="screen-transport-footer">
      <p className={`screen-transport-help${state.transportHandover ? " is-handover-safe" : ""}`}>
        {state.transportHandover && <CheckCircle2 size={13} aria-hidden="true"/>}
        <span>{transportSwitchHelpLabel(state.transportHandover === true)}</span>
      </p>
    </div>
  </>;
  const effectiveAudioStatus = status?.audioStatus
    ? { ...status.audioStatus, ...(state.audioAllowed !== undefined ? { allowed: state.audioAllowed } : {}) }
    : undefined;
  const audioAvailability = resolveScreenAudioAvailability({
    hostAudioAvailable: connState.screenAudioAvailable === true,
    audioStatus: effectiveAudioStatus,
    desktopOnline: status ? !!status.desktop : undefined,
    udpEnabled: status ? udpEnabled === true : undefined,
    transportPreference,
    connected: state.state !== "closed",
    udpConnected,
    hasAudioChannel: state.rtcHasAudio,
    rtcProgress: state.rtcProgress,
    audioReason: state.audioReason,
  });
  const audioReasonText = screenAudioReasonLabel(audioAvailability.reasonCode);
  const audioFailed = state.state !== "closed" && !state.audioActive && (state.audioReason === "screen_audio_capture_failed" || state.audioReason === "screen_audio_capture_ended");
  const audioOn = audioAvailability.available && audioPref.enabled && !audioFailed;
  const audioIcon = audioOn ? <Volume2 size={15}/> : <VolumeX size={15}/>;
  const toggleAudio = () => {
    if (!audioAvailability.available) {
      refreshConnectedAudioRef.current();
      if (audioReasonText) setTools(true);
      return;
    }
    const nextEnabled = !audioOn;
    // Sound on a UDP connection without an audio line reconnects UDP and ends control: say so first.
    if (nextEnabled && !audioControlWarning && viewer.current?.audioEnableEndsControl) {
      setAudioControlWarning(true);
      setTools(true);
      return;
    }
    setAudioControlWarning(false);
    audioSyncEpoch.current++;
    const next = writeScreenAudioPref(hostAudioKey, { enabled: nextEnabled });
    setAudioPref(next);
    if (!next.enabled) silenceAudio();
    void viewer.current?.setAudioEnabled(next.enabled);
  };
  const audioHint = audioOn && !audioReasonText && state.state !== "closed" && !state.audioActive ? (udpConnected ? t("声音已开启") : t("等待 UDP 连通后开启声音")) : "";
  const hdNotNegotiated = screenQualityProfile(quality).h264Only && state.rtcProgress === "not_negotiated";
  const udpSessionStatus = transportPreference === "tcp" ? t("查看端已选 TCP")
    : !udpRequested ? t("未开启 · 当前使用 TCP")
    : state.state === "closed" ? t("已开启 · 尚无查看会话")
    : state.rtcHdDecoderUnavailable ? t("此查看端未确认当前尺寸的高清 UDP 解码")
    : hdNotNegotiated ? t("本次会话未协商高清 UDP")
    : udpConnected ? t("已连通")
    : state.controlling && state.inputTransport === "tcp" && state.rtcProgress === "waiting" ? t("本轮控制使用 TCP")
    : udpProgressLabel(state.rtcProgress);
  useEffect(() => {
    viewer.current?.setRoute(activeRoute, { udpRequested: udpEnabled });
  }, [activeRoute, udpEnabled]);
  const settingsShown=state.state==="closed"&&!!openSettings&&!!(blocked||statusError||error);
  const legacyConnect=()=>{setLegacyQuality(true);setQuality(SCREEN_DEFAULT_QUALITY);void connect(SCREEN_DEFAULT_QUALITY,true);};
  const rail=RAIL_LABELS[locale];
  return <aside ref={panel} hidden={!visible||mobile&&!mobileForeground} style={!mobile&&bounds?{position:"absolute",...bounds}:undefined} className={`conversation-side-panel remote-screen-panel${mobile?" screen-mobile":""}${landscape?" screen-landscape":""}${wide?" screen-wide":""}${fullscreen.active?" screen-fullscreen":""}`} aria-label={t("远程屏幕")} onFocusCapture={e=>{lastFocus.current=e.target;}} onBlurCapture={e=>{if(!mobile)return;if(e.relatedTarget instanceof Node&&panel.current?.contains(e.relatedTarget))return;queueMicrotask(()=>{if(!panel.current?.contains(document.activeElement))viewer.current?.release();});}}>
    {desktopFullscreen&&!chromeVisible&&<div className="screen-fullscreen-hover-zone" onMouseDown={e=>e.preventDefault()} onPointerEnter={edgeHoverReveal} onPointerMove={edgeHoverReveal} onPointerLeave={cancelHoverReveal} onPointerCancel={cancelHoverReveal}><button type="button" className="screen-reveal" aria-label={t("显示屏幕工具栏")} aria-expanded={false} aria-keyshortcuts="Control+Alt+Shift+T" title={t("显示屏幕工具栏（{0}）",FULLSCREEN_TOOLBAR_SHORTCUT_LABEL)} onMouseDown={e=>e.preventDefault()} onClick={e=>{focusChromeOnReveal.current=document.activeElement===e.currentTarget;openChromeImmediate();}}><ChevronDown size={14} aria-hidden="true"/></button></div>}
    <div ref={chrome} className={`screen-chrome${desktopFullscreen?" screen-fullscreen-island":""}${desktopFullscreen&&!chromeVisible?" screen-chrome-hidden":""}`} onPointerEnter={()=>{if(!fullscreenUi.current.desktopFullscreen)return;pointerInChrome.current=true;reveal();}} onPointerLeave={()=>{if(!fullscreenUi.current.desktopFullscreen)return;pointerInChrome.current=false;hideLater(true);}} onFocusCapture={()=>{if(fullscreenUi.current.desktopFullscreen)reveal();}} onBlurCapture={()=>{if(fullscreenUi.current.desktopFullscreen)queueMicrotask(()=>hideLater());}} inert={desktopFullscreen&&!chromeVisible?true:undefined}>
    {!landscape&&<header className="screen-heading">
      <div className="screen-title">{desktopFullscreen?<><Monitor size={14} aria-hidden="true"/><small className="screen-island-host" title={hostName}>{hostName}</small>{state.state!=="closed"&&<span className="screen-island-badge" data-controlling={state.controlling?"":undefined}>{state.controlling&&state.inputTransport?(state.inputTransport==="udp_datachannel"?"UDP":"TCP"):(udpConnected?"UDP":"TCP")}</span>}</>:<><strong><Monitor size={15}/>{t("远程屏幕")}</strong><small title={hostName}>{hostName}</small></>}</div>
      <div className="screen-toolbar">
        {!mobile&&qualitySelect}
        {!mobile&&<select aria-label={t("画面缩放")} value={scale} onChange={e=>setScale(e.target.value)}><option value="fit">{t("适应窗口")}</option><option value="1">100%</option><option value="1.5">150%</option><option value="2">200%</option></select>}
        <button
          ref={transportTriggerRef}
          type="button"
          className="screen-transport-trigger"
          data-screen-transport="trigger"
          data-transport-mode={transportPreference}
          data-transport-state={transportBehavior.liveState}
          aria-haspopup="dialog"
          aria-expanded={transportOpen}
          aria-label={t("传输通道与切换：{0}", transportPreferenceLabel(transportPreference))}
          title={`${t("传输通道与切换")} · ${transportHeaderPill}`}
          onMouseDown={e=>e.preventDefault()}
          onClick={()=>{setTools(false);setTransportOpen(v=>!v);}}
        >
          <span className="screen-transport-dot" aria-hidden="true"/>
          <span className="screen-transport-label">{transportBadgeText}</span>
          {!mobile&&transportBadgeCompact!==transportBadgeText&&<span className="screen-transport-label screen-transport-label-compact" aria-hidden="true">{transportBadgeCompact}</span>}
          <ChevronDown size={13} className="screen-transport-chevron" aria-hidden="true"/>
        </button>
        {state.state==="closed"?<button onClick={()=>void connect()} disabled={isClosing||!display||!!blocked||mobile&&!mobileForeground}>{t("连接屏幕")}</button>:<button className="screen-disconnect" aria-label={t("断开")} title={t("断开")} onClick={disconnect}><Unplug size={15}/></button>}
        {(state.state==="closed"?status?.permission==="control":state.controlAllowed)&&(state.controlling||state.autoResuming
          ?<button key="control-stop" onMouseDown={e=>e.preventDefault()} onClick={()=>{clearTouch();if(viewer.current?.state.controlling||viewer.current?.state.autoResuming)releaseControl();hideLater();}}>{t("停止控制")}</button>
          :state.pending
            ?<button key="control-pending" disabled onMouseDown={e=>e.preventDefault()}>{t("等待新画面…")}</button>
            :<button key="control-start" data-screen-control="start" disabled={!state.fresh} onMouseDown={onControlStartMouseDown} onKeyDown={()=>{syntheticStartMouseDown.current=false;}} onClick={e=>activateControlStart(e,()=>hideLater())}>{t("开始控制")}</button>)}
        {mobile&&state.controlling&&<button key="drag-toggle" className="screen-drag-toggle" aria-label={t("拖拽模式")} aria-pressed={dragMode} data-active={dragMode?"":undefined} title={dragMode?t("关闭拖拽模式"):t("开启拖拽模式")} onMouseDown={e=>e.preventDefault()} onClick={()=>applyDragMode(!dragMode)}><Hand size={15} aria-hidden="true"/><span>{t("拖拽")}</span></button>}
        {mobile&&<button type="button" className={`screen-audio-toggle${audioOn?" screen-audio-on":""}${!audioAvailability.available?" screen-audio-unavailable":""}`} data-screen-audio="toggle" aria-pressed={audioOn} aria-disabled={!audioAvailability.available||undefined} aria-label={audioOn?t("关闭远程声音"):t("开启远程声音")} title={audioReasonText||(audioOn?t("声音 开"):t("声音 关"))} onMouseDown={e=>e.preventDefault()} onClick={toggleAudio}>{audioIcon}<span>{audioAvailability.reasonCode==="tcp_selected"?t("声音 · 已选 TCP"):audioOn?t("声音 开"):t("声音 关")}</span></button>}
      </div>
      <div className="screen-window-actions">
        {mobile&&<button ref={keyboardButton} className="icon-button" aria-label={t("键盘与快捷键")} aria-expanded={showText} onMouseDown={e=>e.preventDefault()} onClick={toggleKeyboard}><Keyboard size={19}/></button>}
        {!mobile&&<button type="button" className={`icon-button${audioOn?" screen-audio-on":""}${!audioAvailability.available?" screen-audio-unavailable":""}`} data-screen-audio="toggle" aria-pressed={audioOn} aria-disabled={!audioAvailability.available||undefined} aria-label={audioOn?t("关闭远程声音"):t("开启远程声音")} title={audioReasonText||(audioOn?t("声音 开"):t("声音 关"))} onMouseDown={e=>e.preventDefault()} onClick={toggleAudio}>{audioIcon}</button>}
        {!mobile&&!standalone&&!fullscreen.active&&<button className="icon-button" aria-label={wide?t("返回并排"):t("展开屏幕")} title={wide?t("返回并排"):t("展开屏幕")} onClick={()=>setWide(v=>!v)}>{wide?<Minimize2 size={17}/>:<Maximize2 size={17}/>}</button>}
        {!mobile&&<button className="icon-button" aria-label={fullscreen.active?t("退出全屏"):t("全屏")} title={fullscreen.active?t("退出全屏"):t("全屏")} disabled={isClosing||!fullscreen.supported} onClick={fullscreen.toggle}>{fullscreen.active?<Minimize size={17}/>:<Maximize size={17}/>}</button>}
        <button className="icon-button" aria-label={showMetrics?t("隐藏性能数据"):t("显示性能数据")} title={showMetrics?t("隐藏性能数据"):t("显示性能数据")} aria-pressed={showMetrics} onMouseDown={e=>e.preventDefault()} onClick={()=>setShowMetrics(v=>!v)}><Activity size={16}/></button>
        <button className="icon-button" aria-label={t("屏幕更多操作")} title={t("屏幕更多操作")} aria-expanded={tools} onMouseDown={e=>e.preventDefault()} onClick={()=>{setTransportOpen(false);setTools(v=>!v);}}><MoreHorizontal size={17}/></button>
        <button className="icon-button" aria-label={t("断开并关闭屏幕")} title={t("断开并关闭屏幕")} disabled={isClosing} onClick={()=>void closeViewer()}><X size={18}/></button>
      </div>
    </header>}
    {landscape&&<div className="screen-rail">
      <div className="screen-rail-group">
        <button className="icon-button screen-rail-close" aria-label={t("断开并关闭屏幕")} title={t("断开并关闭屏幕")} disabled={isClosing} onClick={()=>void closeViewer()}><X size={20}/></button>
        <button className="icon-button screen-rail-more" aria-label={t("屏幕更多操作")} title={t("屏幕更多操作")} aria-expanded={tools} onMouseDown={e=>e.preventDefault()} onClick={()=>{wakeLabel();setTools(v=>!v);}}><MoreHorizontal size={20}/></button>
        <button ref={keyboardButton} className="icon-button" aria-label={t("键盘与快捷键")} aria-expanded={showText} onMouseDown={e=>e.preventDefault()} onClick={()=>{wakeLabel();toggleKeyboard();}}><Keyboard size={20}/></button>
        {state.controlling&&<button key="drag-toggle" className="icon-button screen-rail-drag" aria-label={t("拖拽模式")} aria-pressed={dragMode} data-active={dragMode?"":undefined} title={dragMode?t("关闭拖拽模式"):t("开启拖拽模式")} onMouseDown={e=>e.preventDefault()} onClick={()=>{wakeLabel();applyDragMode(!dragMode);}}><Hand size={20}/></button>}
        <button type="button" className={`icon-button screen-rail-audio${!audioAvailability.available?" screen-audio-unavailable":""}`} data-screen-audio="toggle" aria-label={audioOn?t("关闭远程声音"):t("开启远程声音")} aria-pressed={audioOn} aria-disabled={!audioAvailability.available||undefined} title={audioReasonText||(audioOn?t("关闭远程声音"):t("开启远程声音"))} onMouseDown={e=>e.preventDefault()} onClick={()=>{wakeLabel();toggleAudio();}}>{audioOn?<Volume2 size={20}/>:<VolumeX size={20}/>}</button>
      </div>
      <div className="screen-rail-group screen-rail-session">
        {state.state==="closed"
          ?<button className="screen-rail-labeled" aria-label={t("连接屏幕")} onClick={()=>{wakeLabel();void connect();}} disabled={isClosing||!display||!!blocked||mobile&&!mobileForeground}><span className="screen-rail-icon"><Plug size={19}/></span><span className="screen-rail-label" aria-hidden="true">{rail.connect}</span></button>
          :<button className="screen-rail-labeled" aria-label={t("断开")} title={t("断开")} onClick={()=>{wakeLabel();disconnect();}}><span className="screen-rail-icon"><Unplug size={19}/></span><span className="screen-rail-label" aria-hidden="true">{rail.disconnect}</span></button>}
        {(state.state==="closed"?status?.permission==="control":state.controlAllowed)&&(state.controlling||state.autoResuming
          ?<button key="control-stop" className="screen-rail-labeled screen-rail-control" data-active="" aria-label={t("停止控制")} onMouseDown={e=>e.preventDefault()} onClick={()=>{wakeLabel();clearTouch();if(viewer.current?.state.controlling||viewer.current?.state.autoResuming)viewer.current.release();}}><span className="screen-rail-icon"><MousePointer2 size={19}/></span><span className="screen-rail-label" aria-hidden="true">{rail.stop}</span></button>
          :state.pending
            ?<button key="control-pending" className="screen-rail-labeled screen-rail-control" aria-label={t("等待新画面…")} disabled onMouseDown={e=>e.preventDefault()}><span className="screen-rail-icon"><MousePointer2 size={19}/></span><span className="screen-rail-label" aria-hidden="true">{rail.wait}</span></button>
            :<button key="control-start" data-screen-control="start" className="screen-rail-labeled screen-rail-control" aria-label={t("开始控制")} disabled={!state.fresh} onMouseDown={onControlStartMouseDown} onKeyDown={()=>{syntheticStartMouseDown.current=false;}} onClick={e=>activateControlStart(e,wakeLabel)}><span className="screen-rail-icon"><MousePointer2 size={19}/></span><span className="screen-rail-label" aria-hidden="true">{rail.control}</span></button>)}
      </div>
    </div>}
    <p className={landscape?"screen-state screen-status-label":"screen-state"} role="status" data-faded={landscape&&calm&&!labelAwake?"":undefined} data-alert={landscape&&attention?"":undefined}>{landscape?statusLabel:<>{fullscreen.error??stateText}{!mobile&&state.controlling&&state.inputTransport&&<span className="screen-resolution"> · {state.inputTransport==="udp_datachannel"?"UDP":"TCP"}</span>}{!error&&!statusError&&!state.reason&&!state.autoResuming&&!state.autoResumeExhausted&&state.fresh&&state.width&&<span className="screen-resolution"> · {state.width} × {state.height}</span>}{error==="screen_quality_unsupported"&&<button onClick={legacyConnect}>{t("以默认画质连接")}</button>}</>}</p>
    {!landscape&&lastAutoRelease&&<ScreenLastAutoStopNotice record={lastAutoRelease} target={errorTarget}/>}
    {!landscape&&transportBehavior.showUdpNotice&&<div className="screen-transport-notice" role="status" data-transport-state={transportBehavior.liveState}>
      <span>{transportUdpNoticeLabel(transportBehavior.udpIssue)}</span>
      <div className="screen-transport-notice-actions">
        {canRetryUdpIssue(transportBehavior.udpIssue)&&<button type="button" onMouseDown={e=>e.preventDefault()} onClick={retryTransportUdp}>{t("重试 UDP")}</button>}
        {!hostUdpAvailability.available&&status?.canManage&&openSettings&&<button type="button" onMouseDown={e=>e.preventDefault()} onClick={openTransportSettings}>{t("屏幕控制设置")}</button>}
        <button type="button" onMouseDown={e=>e.preventDefault()} onClick={()=>changeTransportPreference("auto")}>{t("切回自动")}</button>
      </div>
    </div>}
    {!landscape&&transportGateNotice&&<div className="screen-transport-notice" role="status" data-transport-gate="udp_slower"><span>{transportGateNotice}</span></div>}
    {!landscape&&settingsShown&&<p className="screen-state"><button onClick={openSettings}>{t("屏幕控制设置")}</button></p>}
    {landscape&&(error==="screen_quality_unsupported"||settingsShown)&&<div className="screen-status-actions">{error==="screen_quality_unsupported"&&<button onClick={legacyConnect}>{t("以默认画质连接")}</button>}{settingsShown&&<button onClick={openSettings}>{t("屏幕控制设置")}</button>}</div>}
    {!mobile&&transportOpen&&<div ref={transportMenuRef} className="screen-transport-popover" role="dialog" aria-label={t("传输通道与切换")} onMouseDown={e=>e.preventDefault()}>
      {renderTransportCardBody(false)}
    </div>}
    {tools&&<div className="screen-tools-popover" role="region" aria-label={t("屏幕更多操作")}>
    {landscape&&<div className="screen-transport-inline">{renderTransportCardBody(false)}</div>}
    {landscape&&lastAutoRelease&&<ScreenLastAutoStopNotice record={lastAutoRelease} target={errorTarget}/>}
    {mobile&&<><label className="screen-display"><span>{t("画面清晰度")}{actualResolution&&<small className="screen-quality-actual">{t("当前 {0}",actualResolution)}</small>}</span>{qualitySelect}</label><button onMouseDown={e=>e.preventDefault()} onClick={()=>{touch.current?.fit();setTools(false);}}>{t("适应窗口")}</button><p className="screen-touch-help">{t("查看时拖动画面、双指缩放。控制时单指移动指针、点按左键、长按右键，双击按住拖动或开启「拖拽」按住左键拖动，双指滚动；捏合只缩放画面。")}</p></>}
    {landscape&&<p className="screen-touch-help">{t("仅在开始控制后，点击发送才会提交文本。")}</p>}
    {status && <div className="screen-tools-status">
      <div className="screen-display"><strong>{t("UDP 加速（实验性）")}</strong>
        {status.udpStatus && <span>{udpSessionStatus}</span>}
      </div>
      {status.canManage && openSettings && state.state === "closed"
        ? <button onClick={() => { setTools(false); openSettings(); }}>{t("屏幕控制设置")}</button>
        : <p className="screen-touch-help">{t("在被控电脑的「屏幕控制设置」中更改 UDP 加速。")}</p>}
    </div>}
    {(audioReasonText||audioControlWarning||audioHint)&&<div className="screen-audio-popover-section">
      {audioReasonText&&<p className="screen-touch-help" data-screen-audio-reason={audioAvailability.reasonCode}>{audioReasonText}</p>}
      {audioControlWarning&&<p className="screen-touch-help" data-screen-audio-warning="control">{t("开启声音会重新连接 UDP，当前控制会停止。再点一次开启声音。")}</p>}
      {audioHint&&<p className="screen-touch-help">{audioHint}</p>}
    </div>}
    <label className="screen-display screen-metrics-toggle" onMouseDown={e=>e.preventDefault()}><span>{t("性能数据覆盖层")}</span><input type="checkbox" checked={showMetrics} onMouseDown={e=>e.preventDefault()} onChange={e=>setShowMetrics(e.target.checked)}/></label>
    {!mobile&&<div className="screen-shortcut-setting">
      <label className="screen-display screen-metrics-toggle" onMouseDown={e=>e.preventDefault()}>
        <span>{t("全屏时把系统快捷键发给被控电脑")}</span>
        <input type="checkbox" checked={fullscreenShortcuts} onMouseDown={e=>e.preventDefault()} onChange={e=>toggleFullscreenShortcuts(e.target.checked)}/>
      </label>
      <details className="screen-shortcut-mapping">
        <summary onMouseDown={e=>e.preventDefault()}>{t("查看全屏快捷键映射")}</summary>
        <ul>{shortcutSummary.map(item=><li key={item.id}><kbd>{item.from}</kbd><span>→</span><kbd>{item.to}</kbd></li>)}</ul>
        <p className="screen-touch-help">{t("Ctrl+Alt+Shift+Esc 随时退出控制；长按 Esc 或顶部工具栏退出全屏。")}</p>
        {windows&&<p className="screen-touch-help">{t("Ctrl+Alt+Del 与 Win+L 由 Windows 保留在本地。")}</p>}
      </details>
      {desktopMac&&fullscreenShortcuts&&macPermissionMissing&&<div className="screen-shortcut-permission">
        <p className="screen-touch-help">{t("macOS 需要「辅助功能」和「输入监控」权限，才能在全屏控制时转发 ⌘Tab、⌘空格和 ⌃←/→。")}</p>
        <div className="screen-shortcut-permission-actions">
          {!shortcutStatus?.accessibility&&<button type="button" disabled={shortcutPermissionBusy} onMouseDown={e=>e.preventDefault()} onClick={()=>void openShortcutPermission("accessibility")}>{t("打开辅助功能设置")}</button>}
          {!shortcutStatus?.inputMonitoring&&<button type="button" disabled={shortcutPermissionBusy} onMouseDown={e=>e.preventDefault()} onClick={()=>void openShortcutPermission("input-monitoring")}>{t("打开输入监控设置")}</button>}
        </div>
        {shortcutPermissionError&&<p className="screen-touch-help" role="alert">{shortcutPermissionError}</p>}
      </div>}
    </div>}
    {state.state !== "closed" && !udpConnected && <button onMouseDown={e=>e.preventDefault()} onClick={()=>{viewer.current?.requestKeyframe();setTools(false);}}>{t("刷新画面")}</button>}
    <label className="screen-display">{t("显示器")}<select aria-label={t("显示器")} value={display} onChange={e=>{disconnect();setDisplay(e.target.value);}}>{status?.desktop?.displays.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
    <div className="screen-shortcuts"><details><summary onMouseDown={e=>e.preventDefault()}>{t("发送组合键")}</summary><div>{screenShortcuts(target).map(shortcut=><button key={shortcut.id} disabled={!state.controlling} onMouseDown={e=>e.preventDefault()} onClick={e=>{canvas.current?.focus();if(!mobile)viewer.current?.resumeInput();for(const code of shortcut.codes)viewer.current?.input({kind:"key",code,down:true});for(const code of [...shortcut.codes].reverse())viewer.current?.input({kind:"key",code,down:false});e.currentTarget.closest("details")?.removeAttribute("open");}}>{shortcut.label[locale] ?? shortcut.label.en}</button>)}</div></details>{remap&&<select aria-label={controller==="windows"?t("Windows 修饰键"):t("Mac 修饰键")} value={modifierMode} onChange={e=>{releaseControl();setModifierMode(e.target.value as ScreenModifierMode);}}>{controller==="windows"?<><option value="command">Ctrl → ⌘ · Win → ⌃</option><option value="physical">Ctrl → ⌃ · Win → ⌘</option></>:<><option value="command">⌘ → Ctrl · ⌃ → Win</option><option value="physical">⌃ → Ctrl · ⌘ → Win</option></>}</select>}</div>
    {!mobile&&<div className="screen-bottom"><button onClick={()=>{releaseControl();setShowText(v=>!v);}}>{t("发送文本")}</button><span>{target!=="macos"?<>{remap&&<>{modifierMode==="command"?t("Command 对应 Ctrl，Control 对应 Win，Option 对应 Alt"):t("Control 对应 Ctrl，Command 对应 Win，Option 对应 Alt")}{" · "}</>}{t("按键按键位发送，字符由目标电脑的键盘布局决定。")}</>:windows?(modifierMode==="command"?t("Ctrl 对应 Command，Win 对应 Control，Alt 对应 Option"):t("Windows：Ctrl 对应 Control，Win 对应 Command，Alt 对应 Option")):t("点击聊天输入框会立即停止远端控制。")}</span></div>}
    {!mobile&&showText&&<div className="screen-text"><textarea aria-label={t("发送到远端的文本")} maxLength={2048} value={text} onChange={e=>setText(e.target.value)} placeholder={t("在这里输入或粘贴中文文本，不会同步剪贴板。")}/><button disabled={!text||!state.controlling} onMouseDown={e=>e.preventDefault()} onClick={()=>{canvas.current?.focus();if(!mobile)viewer.current?.resumeInput();if(viewer.current?.input({kind:"text",text}))setText("");}}>{t("发送到远端")}</button><p>{t("编辑完成后点击开始控制，再发送文本。")}</p></div>}
    </div>}
    {desktopFullscreen&&<button type="button" className="screen-reveal screen-reveal-collapse" aria-label={t("隐藏屏幕工具栏")} aria-expanded={chromeVisible} aria-keyshortcuts="Control+Alt+Shift+T" title={t("隐藏屏幕工具栏（{0}）",FULLSCREEN_TOOLBAR_SHORTCUT_LABEL)} onMouseDown={e=>e.preventDefault()} onClick={()=>collapseChrome()}><ChevronUp size={13} aria-hidden="true"/></button>}
    </div>
    {mobile&&showText&&<div ref={tray} className="screen-mobile-keyboard"><div className="screen-mobile-keys" aria-label={t("快捷键")}>{["Escape","Tab","Enter","Backspace","ArrowLeft","ArrowUp","ArrowDown","ArrowRight"].map(code=><button key={code} disabled={!state.controlling} onMouseDown={e=>e.preventDefault()} onClick={()=>shortcut([code])} aria-label={landscape&&code==="Enter"?"Enter":undefined}>{landscape&&code==="Enter"?<CornerDownLeft size={16} aria-hidden="true"/>:({Escape:"Esc",Backspace:"⌫",ArrowLeft:"←",ArrowUp:"↑",ArrowDown:"↓",ArrowRight:"→"} as Record<string,string>)[code]??code}</button>)}{screenShortcuts(target).map(item=><button key={item.id} disabled={!state.controlling} onMouseDown={e=>e.preventDefault()} onClick={()=>shortcut(item.codes)}>{item.label[locale] ?? item.label.en}</button>)}</div><div className="screen-text" onPointerDownCapture={e=>{if(e.target instanceof HTMLButtonElement&&e.target.disabled)e.preventDefault();}}><textarea ref={mobileEditor} aria-label={t("发送到远端的文本")} maxLength={2048} value={text} enterKeyHint={landscape?"send":undefined} onCompositionStart={()=>{composing.current=true;setImeComposing(true);}} onCompositionEnd={()=>{composing.current=false;setImeComposing(false);}} onChange={changeMobileText} placeholder={t("在这里输入或粘贴中文文本，不会同步剪贴板。")}/><button disabled={!mobileTextReady} onMouseDown={e=>e.preventDefault()} onClick={()=>sendMobileText.current()} aria-label={landscape?t("发送到远端"):undefined}>{landscape?rail.send:t("发送到远端")}</button><small>{imeComposing?t("请先在键盘上确认候选词，再发送。"):t("仅在开始控制后，点击发送才会提交文本。")}</small></div></div>}
    <div className="screen-stage">
    <div ref={viewport} className={`screen-viewport${!mobile&&scale==="fit"?" screen-fit":""}`} onPointerDown={e=>{if(desktopFullscreen&&chromeVisibleRef.current&&state.fresh)collapseChrome();if(!mobile||e.pointerType==="mouse")return;e.preventDefault();canvas.current?.focus({preventScroll:true});e.currentTarget.setPointerCapture(e.pointerId);touch.current?.down(e.pointerId,touchPoint(e),performance.now());clearTimeout(holdTimer.current);holdTimer.current=setTimeout(()=>touch.current?.hold(performance.now()),SCREEN_TOUCH_HOLD_MS);}} onPointerMove={e=>{if(!mobile||e.pointerType==="mouse")return;e.preventDefault();touch.current?.move(e.pointerId,touchPoint(e));if(!touchFrame.current)touchFrame.current=requestAnimationFrame(()=>{touchFrame.current=0;touch.current?.flush();});}} onPointerUp={e=>{if(!mobile||e.pointerType==="mouse")return;e.preventDefault();clearTimeout(holdTimer.current);touch.current?.up(e.pointerId,performance.now());if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);}} onPointerCancel={()=>{if(mobile)clearTouch();}} onLostPointerCapture={e=>{if(mobile&&touch.current?.hasPointer(e.pointerId))clearTouch();}}>
      <div className="screen-surface" style={mobile?{width:fitSize.width,height:fitSize.height,transform:`translate(-50%,-50%) translate(${transform.x}px,${transform.y}px) scale(${transform.zoom})`}:scale==="fit"?(state.width&&state.height?{aspectRatio:`${state.width}/${state.height}`,width:`min(100cqw, calc(100cqh * ${state.width/state.height}))`}:undefined):{width:(state.width??640)*Number(scale),height:(state.height??360)*Number(scale)}}>
      <canvas ref={canvas} tabIndex={0} style={{cursor:aimPointer?undefined:pointer}} aria-label={t("{0}的远程屏幕",hostName)} className={[state.fresh?"":"screen-stale",aimPointer?"screen-pointer-aim":""].filter(Boolean).join(" ")}
        onFocus={()=>{syncCanvasFocus();if(!mobile)viewer.current?.resumeInput();}}
        onBlur={e=>{lastClick.current=undefined;pressedButtons.current.clear();buttonPointer.current=undefined;setCanvasFocused(false);if(mobile){if(!panel.current?.contains(e.relatedTarget as Node|null))releaseControl();return;}if(!document.hasFocus()&&!e.relatedTarget){flushMapper();viewer.current?.pauseInput();}else if(viewer.current?.state.controlling||viewer.current?.state.pending)releaseControl();}} onContextMenu={e=>{if(state.controlling||mobile)e.preventDefault();}}
        onPointerDown={e=>{if(mobile&&e.pointerType!=="mouse"||!viewer.current?.state.controlling)return;e.preventDefault();e.currentTarget.focus();syncCanvasFocus();if(!mobile)viewer.current?.resumeInput();e.currentTarget.setPointerCapture(e.pointerId);syncButtons(e,"down");}}
        onPointerUp={e=>{if(mobile&&e.pointerType!=="mouse")return;const current=viewer.current;if(current?.state.controlling&&!current.state.inputPaused){e.preventDefault();syncButtons(e,"up");}if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);}}
        onPointerMove={e=>{const current=viewer.current;if((!mobile||e.pointerType==="mouse")&&current?.state.controlling&&!current.state.inputPaused){syncButtons(e,"move");current.pointerMove(e);}}} onPointerCancel={()=>{pressedButtons.current.clear();buttonPointer.current=undefined;if(!mobile&&!document.hasFocus()){flushMapper();viewer.current?.pauseInput();}else releaseControl();}}
        onKeyDown={e=>{const current=viewer.current;if(e.code==="Escape"&&e.ctrlKey&&e.altKey&&e.shiftKey&&current&&(current.state.controlling||current.state.autoResuming)){e.preventDefault();releaseControl();return;}if(!current?.state.controlling)return;if(current.state.inputPaused||e.nativeEvent.isComposing||(e.code!=="PrintScreen"&&!screenKeyCodeSchema.safeParse(e.code).success))return;e.preventDefault();dispatchMappedKey({code:e.code,down:true,repeat:e.repeat,native:false,modifiers:(e.ctrlKey?SCREEN_SHORTCUT_MOD.ctrl:0)|(e.altKey?SCREEN_SHORTCUT_MOD.alt:0)|(e.shiftKey?SCREEN_SHORTCUT_MOD.shift:0)|(e.metaKey?SCREEN_SHORTCUT_MOD.meta:0)});}}
        onKeyUp={e=>{if(swallowedToolbarKey.current&&(e.code==="KeyT"||(!e.code&&e.key.toLowerCase()==="t"))){swallowedToolbarKey.current=false;e.preventDefault();return;}const current=viewer.current;if(!current?.state.controlling||current.state.inputPaused||e.nativeEvent.isComposing||(e.code!=="PrintScreen"&&!screenKeyCodeSchema.safeParse(e.code).success))return;e.preventDefault();dispatchMappedKey({code:e.code,down:false,repeat:false,native:false,modifiers:(e.ctrlKey?SCREEN_SHORTCUT_MOD.ctrl:0)|(e.altKey?SCREEN_SHORTCUT_MOD.alt:0)|(e.shiftKey?SCREEN_SHORTCUT_MOD.shift:0)|(e.metaKey?SCREEN_SHORTCUT_MOD.meta:0)});}}
      />
      <video ref={video} muted playsInline autoPlay aria-hidden="true" tabIndex={-1} className={["screen-rtc-video",state.rtcVideoActive?"screen-rtc-video-active":"",state.fresh?"":"screen-stale"].filter(Boolean).join(" ")}/>
      <audio ref={audio} hidden aria-hidden="true"/>
      </div>
    </div>
    {showShortcutHint&&<div className="screen-shortcut-hint" role="region" aria-label={t("全屏系统快捷键提示")}>
      <div className="screen-shortcut-hint-body">
        <strong>{t("全屏控制时，系统快捷键会发给被控电脑")}</strong>
        <p className="screen-shortcut-hint-map">{shortcutSummary.map(item=>`${item.from} → ${item.to}`).join(" · ")}</p>
        <p className="screen-shortcut-hint-exit">{t("按 Ctrl+Alt+Shift+Esc 退出控制；长按 Esc 或移至顶部工具栏退出全屏。")}</p>
        {macPermissionMissing&&<div className="screen-shortcut-hint-permission">
          <p>{t("本机 macOS 尚未授予「辅助功能」或「输入监控」权限，⌘Tab、⌘空格和 ⌃←/→ 仍会留在本地。")}</p>
          <div className="screen-shortcut-permission-actions">
            {!shortcutStatus?.accessibility&&<button type="button" disabled={shortcutPermissionBusy} onMouseDown={e=>e.preventDefault()} onClick={()=>void openShortcutPermission("accessibility")}>{t("打开辅助功能设置")}</button>}
            {!shortcutStatus?.inputMonitoring&&<button type="button" disabled={shortcutPermissionBusy} onMouseDown={e=>e.preventDefault()} onClick={()=>void openShortcutPermission("input-monitoring")}>{t("打开输入监控设置")}</button>}
          </div>
          {shortcutPermissionError&&<p role="alert">{shortcutPermissionError}</p>}
        </div>}
      </div>
      <div className="screen-shortcut-hint-actions">
        <button type="button" onMouseDown={e=>e.preventDefault()} onClick={dismissShortcutHint}>{t("知道了")}</button>
        <button type="button" onMouseDown={e=>e.preventDefault()} onClick={()=>{toggleFullscreenShortcuts(false);dismissShortcutHint();}}>{t("关闭此功能")}</button>
      </div>
    </div>}
    {showMetrics&&<ScreenMetricsOverlay metrics={state.metrics} activeRoute={activeRoute} inputTransport={state.controlling ? state.inputTransport : undefined} udpStatus={udpRequested && state.state !== "closed" && !udpConnected ? udpSessionStatus : undefined} fallbackWidth={state.width} fallbackHeight={state.height}/>}
    </div>
    {mobile&&!landscape&&transportOpen&&<>
      <div className="screen-transport-sheet-backdrop" data-screen-transport="backdrop" onPointerDown={e=>{e.preventDefault();setTransportOpen(false);}} onClick={()=>setTransportOpen(false)}/>
      <div ref={transportMenuRef} className="screen-transport-sheet" role="dialog" aria-modal="true" aria-label={t("传输通道与切换")} data-screen-transport="sheet" onMouseDown={e=>e.preventDefault()}>
        <div className="screen-transport-sheet-handle" aria-hidden="true"/>
        {renderTransportCardBody(true)}
      </div>
    </>}

  </aside>;
}
