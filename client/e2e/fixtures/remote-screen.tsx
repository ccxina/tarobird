import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { RemoteScreenPanel } from "../../src/RemoteScreenPanel.js";
import { setLocale } from "../../src/i18n.js";
import type { HubConnection } from "../../src/connection.js";
import type { ScreenUdpStatus } from "../../../src/client-protocol/screen-metrics.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START } from "../../../src/client-protocol/screen-rtc.js";
import { SCREEN_FLIGHT_MIN } from "../../../src/client-protocol/screen-quality.js";
import { writeScreenFrame } from "../../../src/client-protocol/screen-wire.js";
import "../../src/styles.css";
import "../../src/side-conversation.css";
const sample=document.createElement("canvas");sample.width=1280;sample.height=720;const ctx=sample.getContext("2d")!;ctx.fillStyle="#e9e7e3";ctx.fillRect(0,0,1280,720);ctx.fillStyle="#fff";ctx.fillRect(120,110,1040,500);ctx.fillStyle="#555";ctx.font="28px sans-serif";ctx.fillText("模拟桌面 · 仅布局验收",160,175);ctx.font="22px sans-serif";ctx.fillText("TaroBot 远程屏幕",160,250);ctx.fillText("这里不是用户桌面，没有发送真实键鼠事件。",160,310);
class Decoder {
 static async isConfigSupported(config:any){return{supported:!(new URLSearchParams(location.search).has("no-sharp")&&config.codec==="avc1.640033"&&Math.max(config.codedWidth,config.codedHeight)>2560),config};}state="unconfigured";output:(f:VideoFrame)=>void;constructor(args:{output:(f:VideoFrame)=>void}){this.output=args.output;}
 configure(){this.state="configured";}close(){this.state="closed";}decode(chunk:EncodedVideoChunk){queueMicrotask(()=>{if(this.state==="configured")this.output(new VideoFrame(sample,{timestamp:chunk.timestamp}));});}
}
Object.defineProperty(window,"VideoDecoder",{value:Decoder});
// `?target=windows`: the controlled computer runs Windows. `?shell=win32`: this App runs on Windows.
const query=new URLSearchParams(location.search),targetPlatform=query.get("target")==="windows"?"windows":"macos";
const requestedLocale=query.get("locale");if(requestedLocale==="en"||requestedLocale==="ja"||requestedLocale==="zh")setLocale(requestedLocale);
if(query.get("theme")==="dark")document.documentElement.dataset.theme="dark";
const display={id:"display",nativeId:"1",name:"Mac mini 显示器",revision:1,x:0,y:0,width:1280,height:720,scale:1,rotation:0};
const initialUdpStatus:ScreenUdpStatus|undefined=query.get("udp")==="on"?{enabled:true,state:"fallback_tcp",route:"tcp_lan_direct"}:query.get("udp")==="off"?{enabled:false,state:"disabled",route:"tcp_lan_direct"}:undefined;
const audioOn=query.get("audio")==="on";
const state={hostUdpStatus:initialUdpStatus,canManage:query.has("can-manage"),settingsOpened:0,refuseControl:false,commands:[] as any[],requests:[] as any[],rtcRequestsLog:[] as any[],delayStop:false,failStop:false,rejectQuality:false,unconfirmedQuality:false,resumeStop:undefined as (()=>void)|undefined,events:[] as string[],opens:[] as any[],stops:[] as string[],seq:0,generation:1,width:1280,height:720,port:undefined as MessagePort|undefined,timer:0,active:false,delayOpen:false,resumeOpen:undefined as (()=>void)|undefined,rtcMockConnected:query.get("rtc")==="mock",rtcMockFail:query.get("rtc")==="fail"};
const session={id:"screen_fixture",desktopId:"desktop_mini",deviceId:"viewer",deviceName:"MacBook",generation:"generation_fixture",display,controlAllowed:true,state:"viewing",createdAt:Date.now()};
// The synthetic source has no negotiated flight, just like a legacy target.
// A native fullscreen transition can pause repaint while timers keep firing.
// Resume when frames are acknowledged, without producing an artificial backlog.
const inFlight = new Set<number>();
function frame() {
  if (!state.active || mockRtcActiveNonce || inFlight.size >= SCREEN_FLIGHT_MIN) return;
  const sequence = ++state.seq;
  const bytes = writeScreenFrame({
    key: true, codec: ["qhd", "sharp"].includes(state.requests.at(-1)?.quality) ? "h264" : "vp8",
    sequence, geometryRevision: 1, streamGeneration: state.generation, captureMs: Date.now(),
    width: state.width, height: state.height,
  }, new Uint8Array([1, 2, 3]));
  inFlight.add(sequence);
  state.port!.postMessage(bytes.buffer);
}
function stream() {
  inFlight.clear();
  const hd = ["qhd", "sharp"].includes(state.requests.at(-1)?.quality);
  state.port!.postMessage({
    type: "stream", streamGeneration: state.generation, geometryRevision: 1,
    codec: hd ? "h264" : "vp8", codecString: hd ? "avc1.640028" : "vp8",
    width: state.width, height: state.height,
    contentRect: { x: 0, y: 0, width: state.width, height: state.height },
  });
  frame();
}
let pending=false;
let controlling=false;
function status(nextControlling=false,reason?:string){controlling=nextControlling;state.port!.postMessage({type:"state",session:{...session,state:nextControlling?"controlling":"viewing",...(reason?{reason}:{})},streamGeneration:state.generation,serverTime:Date.now(),...(pending?{controlPending:true}:{}),...(nextControlling?{lease:{id:"l".repeat(43),expiresAt:Date.now()+6000,challenge:"c".repeat(43),challengeExpiresAt:Date.now()+3000}}:{})});}
(window as any).tarobotDesktop={version:1,engine:"electron",platform:query.get("shell")??"darwin",on:()=>()=>{},openSocket:async()=>{},invoke:async(command:string,args:any)=>{
 if(command==="desktop_window_read")return (window as any).screenReadNativeWindow?.()??{fullscreen:!!document.fullscreenElement,fullscreenTransitioning:false};
 if(command==="screen_viewer_open"){
  state.opens.push(args);state.active=true;state.seq=0;state.generation=1;state.width=1280;state.height=720;pending=false;controlling=false;clearInterval(state.timer);const channel=new MessageChannel();state.port=channel.port1;
  channel.port1.onmessage = ({ data }) => {
    if (state.port !== channel.port1) return;
    state.commands.push(data);
    if (data.type === "ack") {
      if (data.frameSequence < SCREEN_RTC_SEQUENCE_START) {
        if (!inFlight.has(data.frameSequence)) return;
        // As in the capture service, TCP credit is cumulative within a stream.
        for (const sequence of inFlight) if (sequence <= data.frameSequence) inFlight.delete(sequence);
      }
      channel.port1.postMessage({
        type: "frame-ready", sessionId: session.id, generation: session.generation,
        streamGeneration: state.generation, frameSequence: data.frameSequence, expiresAt: Date.now() + 2000,
      });
      if (pending) { pending = false; status(true); }
    } else if (data.type === "control") {
      if (state.refuseControl) { channel.port1.postMessage({ type: "control-refused" }); return; }
      pending = true;
      state.generation++;
      if (mockRtcActiveNonce) status(false);
      else stream();
    } else if (data.type === "keyframe") {
      pending = false;
      state.generation++;
      status(false);
      stream();
    } else if (data.type === "release") {
      pending = false;
      status(false);
    } else if (data.type === "visibility") {
      state.active = data.visible;
      if (!data.visible) { pending = false; controlling = false; state.generation++; }
      else stream();
    } else if (data.type === "disconnect") {
      state.active = false;
      pending = false;
      controlling = false;
    }
  };
  window.postMessage({type:"tarobot:screen-port:v1",channelId:args.channelId,sessionId:session.id},location.origin,[channel.port2]);setTimeout(()=>{status();stream();},20);state.timer=window.setInterval(frame,500);if(state.delayOpen)await new Promise<void>(resolve=>state.resumeOpen=resolve);return{sessionId:session.id};
 }
 if(command==="screen_viewer_close"){state.active=false;pending=false;controlling=false;clearInterval(state.timer);clearInterval(mockRtcTimer);mockRtcTimer=0;mockRtcActiveNonce="";mockRtcHadFrames=false;state.stops.push(args.sessionId);state.port?.close();return null;}return null;
}};
const listeners=new Set<()=>void>();
const rtcFixture = state as typeof state & {
 holdRelayLease?: boolean;
 relayLeaseWaiting?: boolean;
 rejectRelayLease?: () => void;
};
const rtcUnavailable = {
 request: async (request: Record<string, unknown>) => {
  state.rtcRequestsLog.push(request);
  if (request.mode !== "relay") throw new Error("screen_test_direct_unavailable");
  rtcFixture.relayLeaseWaiting = true;
  await new Promise<void>(resolve => { rtcFixture.rejectRelayLease = resolve; });
  throw new Error("screen_rtc_relay_unavailable");
 },
 signOffer: async () => "",
 verifyAnswer: () => false,
};
let mockRtcNonce = 0;
let mockRtcTimer = 0;
let mockRtcActiveNonce = "";
let mockRtcHadFrames = false;
let mockRtcFrameSeq = 0;
let mockVideoCallback: VideoFrameRequestCallback | undefined;
if (state.rtcMockConnected || state.rtcMockFail) {
 const mockSdp = (dir: "recvonly" | "sendonly") => [
  "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", `a=${dir}`,
  `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`,
  "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
  ...(audioOn ? ["m=audio 9 UDP/TLS/RTP/SAVPF 111", `a=${dir}`, "a=rtpmap:111 opus/48000/2"] : []),
 ].join("\n");
 Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
  configurable: true,
  value(cb: VideoFrameRequestCallback) { mockVideoCallback = cb; return 1; },
 });
 Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", {
  configurable: true,
  value() { mockVideoCallback = undefined; },
 });
 class MockPeer {
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription?: RTCSessionDescriptionInit;
  ontrack?: (ev: { track: { kind: string; muted: boolean; onmute?: () => void }; streams: unknown[] }) => void;
  addTransceiver() { return { setCodecPreferences() {} }; }
  createDataChannel() {
   const dc = { label: SCREEN_RTC_INPUT_CHANNEL, readyState: "open", bufferedAmount: 0, onopen: undefined as (()=>void)|undefined, onclose: undefined as (()=>void)|undefined, onerror: undefined as (()=>void)|undefined, send(text: string) { state.commands.push({ ...JSON.parse(text), via: "dc" }); }, close() { dc.readyState = "closed"; } };
   queueMicrotask(() => dc.onopen?.());
   return dc;
  }
  async createOffer() { return { type: "offer", sdp: mockSdp("recvonly") }; }
  async setLocalDescription(v: RTCSessionDescriptionInit) { this.localDescription = v; }
  async setRemoteDescription() {
   if (audioOn) {
    queueMicrotask(() => this.ontrack?.({ track: { kind: "audio", muted: false }, streams: [] }));
   }
  }
  close() {}
  async getStats() {
   return new Map<string, Record<string, unknown>>([
    ["v", { type: "inbound-rtp", kind: "video", transportId: "t", codecId: "c", bytesReceived: 1024, framesDropped: 0 }],
    ["t", { dtlsState: "connected", selectedCandidatePairId: "p" }],
    ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
    ["l", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
    ["r", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
    ["c", { mimeType: "video/H264" }],
   ]);
  }
 }
 Object.defineProperty(window, "RTCPeerConnection", { configurable: true, value: MockPeer });
 Object.defineProperty(window, "RTCRtpReceiver", { configurable: true, value: { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1;profile-level-id=640034" }] }) } });
}
const mockRtcSignaling = {
 request: async (request: Record<string, unknown>) => {
  state.rtcRequestsLog.push(request);
  if (request.type === "audio") {
   return { allowed: true, active: request.enabled === true };
  }
  if (request.type === "close") {
   const hadFrames = mockRtcHadFrames;
   clearInterval(mockRtcTimer); mockRtcTimer = 0; mockRtcActiveNonce = ""; mockRtcHadFrames = false;
   if (hadFrames && state.active && state.port) {
    state.generation++;
    status(controlling && !query.has("no-handover"));
    stream();
   }
   return { ok: true };
  }
  if (state.rtcMockFail) throw new Error(request.mode === "relay" ? "screen_rtc_relay_unavailable" : "screen_test_direct_unavailable");
  if (request.type === "prepare") {
   mockRtcActiveNonce = String.fromCharCode(97 + ((++mockRtcNonce) % 26)).repeat(43);
   return { nonce: mockRtcActiveNonce, mode: request.mode };
  }
  const sdp = [
   "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly",
   `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`,
   "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
   ...(audioOn ? ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", "a=rtpmap:111 opus/48000/2"] : []),
  ].join("\n");
  clearInterval(mockRtcTimer);
  const emitRtc = () => {
   if (!state.active || !mockRtcActiveNonce || !state.port) return;
   mockRtcHadFrames = true;
   const seq = SCREEN_RTC_SEQUENCE_START + (++mockRtcFrameSeq);
   const rtpTimestamp = 100 * mockRtcFrameSeq;
   state.port.postMessage({ type: "rtc-frame", sessionId: session.id, generation: session.generation, nonce: mockRtcActiveNonce, streamGeneration: state.generation, frameSequence: seq, rtpTimestamp, captureMs: Date.now() });
   mockVideoCallback?.(performance.now(), { rtpTimestamp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: mockRtcFrameSeq, width: state.width, height: state.height } as VideoFrameCallbackMetadata);
  };
  setTimeout(emitRtc, 80);
  mockRtcTimer = window.setInterval(emitRtc, 300);
  return { sdp, signature: "A".repeat(86) + "==" };
 },
 signOffer: async () => "A".repeat(86) + "==",
 verifyAnswer: () => true,
};
const connection={state:{screenAvailable:true,screenQualityAvailable:true,screenQhdAvailable:!new URLSearchParams(location.search).has("old-host"),screenAdaptiveAvailable:!new URLSearchParams(location.search).has("old-host"),...(audioOn?{screenAudioAvailable:true}:{}),...(query.has("udp-outdated")?{screenUdpBoostAvailable:false}:{}),route:{name:"Direct" as "Direct"|"Tailscale"|"VPS",url:"http://127.0.0.1:8788"}},subscribe:(f:()=>void)=>{listeners.add(f);return()=>{listeners.delete(f);};},identity:{hubPublicKey:"h"},screenStatus:async()=>({supported:true,enabled:true,canManage:state.canManage,permission:"control",desktop:{desktopId:"desktop_mini",instanceId:"instance",loginSession:"login",platform:targetPlatform,capture:"granted",accessibility:true,locked:false,displays:[display,{...display,id:"second",name:"外接显示器"}]},sessions:[],serverTime:Date.now(),udpStatus:state.hostUdpStatus,...(audioOn?{audioStatus:{targetSupported:true,allowed:true,enabled:true,state:"ready" as const}}:{})}),screenOpen:async(input:any,localCursor=false)=>{state.requests.push(input);state.events.push("open:"+String(input.quality));if(state.rejectQuality&&input.quality)throw new Error("screen_quality_unsupported");const useMockRtc=state.rtcMockConnected||state.rtcMockFail;return({...(useMockRtc ? { rtcSignaling: mockRtcSignaling } : rtcFixture.holdRelayLease ? { rtcSignaling: rtcUnavailable } : {}),join:{...(localCursor&&query.has("cursor")?{localCursor:true}:{}),...(useMockRtc ? { rtc: true, rtcInput: true, ...(audioOn ? { rtcAudio: true } : {}), ...(!query.has("no-handover") ? { rtcHandover: true } : {}) } : rtcFixture.holdRelayLease ? { rtc: true } : {}),...(input.quality&&!state.unconfirmedQuality?{quality:input.quality}:{}),session,controlTicket:"a".repeat(43),mediaTicket:"b".repeat(43),expiresAt:Date.now()+30000,serverTime:Date.now()},network:{url:"https://example.invalid",publicKey:"x"}});},screenStop:async(id:string)=>{if(state.failStop)throw new Error("old_host_offline");state.events.push("stop:start");if(state.delayStop)await new Promise<void>(resolve=>state.resumeStop=resolve);state.stops.push(id);state.events.push("stop:done");}} as unknown as HubConnection;
const otherConnection={...connection,identity:{hubPublicKey:"h-other"},state:connection.state,screenStatus:async()=>{const result=await connection.screenStatus();return {...result,desktop:{...result.desktop!,desktopId:"desktop_other"}};},screenStop:async(id:string)=>{state.events.push("other:stop:"+id);},screenOpen:async(input:any)=>{const result=await connection.screenOpen(input);return {...result,join:{...result.join,session:{...result.join.session,desktopId:"desktop_other"}}};}} as HubConnection;
function App(){const[conn,setConn]=useState(connection);(window as any).screenSwitchHost=()=>setConn(otherConnection);(window as any).screenSwitchPrimaryHost=()=>setConn(connection);const[visible,setVisible]=useState(true),[opened,setOpened]=useState(true);const dialog=useRef<HTMLDialogElement>(null);const standalone=new URLSearchParams(location.search).has("standalone");const openSettings=query.has("settings")?()=>{state.settingsOpened++;}:undefined;useEffect(()=>{if(standalone)dialog.current?.showModal();},[standalone]);if(standalone)return <dialog className="screen-connection-dialog" ref={dialog} onCancel={()=>setOpened(false)}>{opened&&<RemoteScreenPanel connection={conn} hostName={conn===connection?"Mac mini":"Other Mac"} visible={visible} standalone close={()=>setOpened(false)} openSettings={openSettings}/>}</dialog>;return <div className="app-shell has-side-panel" style={{height:"100vh",position:"relative"}}><aside className="sidebar" style={{width:220,padding:20}}>TaroBot</aside><main className="conversation-main" style={{flex:1,minWidth:0}}><header className="conversation-header" style={{height:64}}>Mac mini · 工作对话</header><p style={{padding:20}}>对话与远程屏幕并排显示</p><textarea aria-label="本地聊天草稿" defaultValue="保留草稿"/><button onClick={()=>setVisible(v=>!v)}>切换面板</button></main>{opened&&<RemoteScreenPanel connection={conn} hostName={conn===connection?"Mac mini":"Other Mac"} visible={visible} close={()=>setOpened(false)} openSettings={openSettings}/>}</div>;}
Object.assign(window,{screenFixture:state,screenConnection:connection, screenSetRoute:(name:"Direct"|"Tailscale"|"VPS")=>{connection.state={...connection.state,route:{name,url:connection.state.route?.url??"http://127.0.0.1:8788"}};listeners.forEach(f=>f());}, screenReemitControlling:()=>status(true), screenControlPermission:(allowed:boolean)=>{session.controlAllowed=allowed;status(false,allowed?undefined:"screen_control_not_authorized");}, screenDenyControl:(reason:string)=>status(false,reason), screenGrant:(allowed:boolean)=>{session.controlAllowed=allowed;status();}, screenStream:(value:unknown)=>state.port?.postMessage(value),screenNativeVisibility:(visible:boolean)=>state.port?.postMessage({type:"native-visibility",visible})});createRoot(document.getElementById("root")!).render(<App/>);
