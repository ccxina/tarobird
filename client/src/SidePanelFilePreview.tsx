import { memo, useId } from "react";
import { FileText, Presentation, SquarePen } from "lucide-react";
import { Parser } from "htmlparser2";
import { decodeBase64 } from "../../src/client-protocol/base64.js";
import type { DesignDocument } from "./workbench-design.js";
import type { BoardDocument, WorkbenchTab } from "./workbench-model.js";
import "./SidePanelFilePreview.css";

export type SidePanelFilePreviewProps = {
  tab: WorkbenchTab;
  board?: BoardDocument;
  markdown?: string;
  design?: DesignDocument;
};

function shorten(value: string, width: number) {
  const text = value.slice(0, 180).replace(/\s+/g, " ").trim();
  let result = "";
  for (const char of text) {
    width -= /^[\x20-\x7e]$/.test(char) ? .57 : 1;
    if (width < 0) return result.trimEnd() + "…";
    result += char;
  }
  return result;
}

function markdownRows(source: string) {
  const rows: { text: string; heading: boolean; checked?: boolean; bullet: boolean }[] = [];
  let fence = "";
  for (const raw of source.slice(0, 4096).split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && /^[`~]+$/.test(line)) fence = "";
      else if (line) rows.push({ text: line, heading: false, bullet: false });
    } else {
      const marker = /^(`{3,}|~{3,})/.exec(line);
      if (marker) { fence = marker[1]; continue; }
      if (!line || /^(?:[-*_]\s*){3,}$/.test(line)) continue;
      const task = /^(?:[-+*]|\d+[.)])\s+\[([ xX])\](?:\s+|$)/.exec(line);
      const prefix = /^(#{1,6}|[-+*]|\d+[.)]|>)\s+/.exec(line);
      const text = line.slice(task?.[0].length ?? prefix?.[0].length ?? 0)
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, "$1$2").trim();
      if (text || task) rows.push({ text, heading: prefix?.[1].startsWith("#") ?? false,
        checked: task ? task[1] !== " " : undefined, bullet: Boolean(prefix && /^[-+*\d]/.test(prefix[1])) });
    }
    if (rows.length === 5) break;
  }
  return rows;
}

function NotePreview({ title, source }: { title: string; source?: string }) {
  const rows = markdownRows(source ?? "");
  const heading = rows[0]?.heading ? rows.shift()!.text : title;
  return <>
    <rect width="180" height="100" fill="var(--file-preview-bg)"/>
    <rect x="23" y="10" width="134" height="106" rx="5" fill="var(--surface, white)" stroke="var(--file-preview-rule)"/>
    <text x="35" y="30" fontSize="10" fontWeight="650" fill="var(--file-preview-ink)">{shorten(heading, 10)}</text>
    <path d="M35 39h108" stroke="var(--file-preview-rule)" opacity=".5"/>
    {rows.length === 0 && <FileText x="35" y="48" size={19} stroke="var(--file-preview-tone)" strokeWidth={1.5}/>}
    {rows.slice(0, 4).map((row, index) => <g key={index} transform={`translate(35 ${47 + 13 * index})`}>
      {row.checked !== undefined && <>
        <rect width="6" height="6" rx="1.5" fill={row.checked ? "var(--file-preview-tone)" : "none"} stroke="var(--file-preview-tone)" strokeWidth=".75"/>
        {row.checked && <path d="m1 3 1.4 1.4 2.5-3" fill="none" stroke="white" strokeWidth=".85"/>}
      </>}
      {row.checked === undefined && row.bullet && <circle cx="3" cy="3" r="1.35" fill="var(--file-preview-tone)"/>}
      <text x={row.bullet ? 11 : 0} y="5.5" fontSize="6.7" fontWeight={row.heading ? "650" : undefined}
        fill="var(--file-preview-ink)" opacity=".77">{shorten(row.text, row.bullet ? 13 : 15)}</text>
    </g>)}
  </>;
}

const boardShapes = new Set(["rectangle", "ellipse", "diamond", "text", "line", "arrow", "freedraw", "frame"]);
const boardLines = new Set(["line", "arrow", "freedraw"]);
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.max(-1e7, Math.min(1e7, value)) : 0;
const hex = (value: unknown) => typeof value === "string" && /^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(value) ? value.toLowerCase() : undefined;

function* boardMarks(board?: BoardDocument, background?: string) {
  let remaining = 80;
  for (const element of board?.scene.elements ?? []) {
    if (element.isDeleted === true || element.opacity === 0 || typeof element.type !== "string" || !boardShapes.has(element.type)) continue;
    const x = number(element.x), y = number(element.y), w = Math.max(0, number(element.width)), h = Math.max(0, number(element.height));
    const points: [number, number][] = [];
    if (boardLines.has(element.type) && Array.isArray(element.points) && element.points.length > 1) {
      const step = Math.max(1, Math.ceil(element.points.length / 48));
      for (let i = 0; i < element.points.length; i = Math.min(i + step, element.points.length - 1)) {
        const p = element.points[i];
        if (Array.isArray(p)) points.push([x + number(p[0]), y + number(p[1])]);
        if (i === element.points.length - 1) break;
      }
    }
    const text = typeof element.text === "string" ? element.text.slice(0, 160).split(/\r?\n/, 3) : [];
    const visible = boardLines.has(element.type) ? points.length > 1 : element.type === "text" ? text.some(line => line.trim()) : w > 0 && h > 0;
    if (!visible) continue;
    const angle = number(element.angle);
    const cx = x + w / 2, cy = y + h / 2;
    const corners = points.length ? points : [[x, y], [x + w, y], [x, y + h], [x + w, y + h]];
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const bounds = corners.map(([px, py]) => [cx + (px - cx) * cos - (py - cy) * sin, cy + (px - cx) * sin + (py - cy) * cos]);
    const defaultInk = background ? readableInk(background) : element.type === "text" ? "var(--file-preview-ink)" : "var(--file-preview-tone)";
    const ink = hex(element.strokeColor);
    yield { x, y, w, h, cx, cy, angle, points, text, bounds, type: element.type,
      stroke: ink && !["#000", "#000000", "#1e1e1e"].includes(ink) ? ink : defaultInk,
      fill: hex(element.backgroundColor) ?? "none", font: Math.max(1, number(element.fontSize ?? 20)), rounded: Boolean(element.roundness),
      arrowStart: Boolean(element.startArrowhead), arrowEnd: Boolean(element.endArrowhead), opacity: number(element.opacity ?? 100) / 100 };
    if (--remaining === 0) break;
  }
}

function BoardPreview({ title, board }: { title: string; board?: BoardDocument }) {
  const id = useId(), dots = `preview-dots-${id}`, arrow = `preview-arrow-${id}`;
  const color = hex(board?.scene.appState.viewBackgroundColor);
  const background = color === "#fff" || color === "#ffffff" ? undefined : color;
  const marks = [...boardMarks(board, background)];
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { bounds } of marks) for (const [x, y] of bounds) {
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  const w = Math.max(1, right - left), h = Math.max(1, bottom - top);
  const scale = Math.min(152 / w, 78 / h, 1.6);
  return <>
    <defs>
      <pattern id={dots} width="9" height="9" patternUnits="userSpaceOnUse"><circle cx="5" cy="5" r=".65" fill="var(--file-preview-rule)"/></pattern>
      <marker id={arrow} viewBox="0 0 6 6" markerWidth="5" markerHeight="5" refX="5" refY="3" orient="auto-start-reverse">
        <path d="m1 1 4 2-4 2" fill="none" stroke="var(--file-preview-tone)" strokeWidth=".9"/>
      </marker>
    </defs>
    <rect width="180" height="100" fill={background ?? "var(--file-preview-bg)"}/>
    <rect width="180" height="100" fill={`url(#${dots})`}/>
    {marks.length ? <g transform={`translate(${90 - (left + w / 2) * scale} ${50 - (top + h / 2) * scale}) scale(${scale})`}>
      {marks.map(({ x, y, w, h, cx, cy, angle, points, text, type, stroke, fill, font, rounded, arrowStart, arrowEnd, opacity }, index) => {
        const paint = { vectorEffect: "non-scaling-stroke", stroke, strokeWidth: 1, fill };
        const radius = rounded ? Math.min(w, h) / 5 : 0;
        let shape;
        if (points.length > 1) shape = <polyline {...paint} fill="none" strokeLinecap="round" strokeLinejoin="round"
          markerStart={arrowStart ? `url(#${arrow})` : undefined} markerEnd={arrowEnd ? `url(#${arrow})` : undefined}
          points={points.map(([px, py]) => `${px},${py}`).join(" ")}/>;
        else if (type === "text") shape = <text x={x} y={y + font * .8} fontSize={font} fill={stroke}>
          {text.map((line, row) => <tspan key={row} x={x} dy={row ? font * 1.2 : 0}>{shorten(line, 28)}</tspan>)}
        </text>;
        else if (type === "ellipse") shape = <ellipse {...paint} cx={cx} cy={cy} rx={w / 2} ry={h / 2}/>;
        else if (type === "diamond") shape = <polygon {...paint} points={`${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}`}/>;
        else shape = <rect {...paint} x={x} y={y} width={w} height={h} rx={radius} strokeDasharray={type === "frame" ? "3 2" : undefined}/>;
        return <g key={index} opacity={opacity} transform={angle ? `rotate(${angle * 180 / Math.PI} ${cx} ${cy})` : undefined}>{shape}</g>;
      })}
    </g> : <FallbackTitle title={title} Icon={SquarePen} ink={background ? readableInk(background) : undefined}/>}
  </>;
}

function deckFile(design: DesignDocument, path: string, maxBytes: number, prefix = false) {
  const file = design.files[path];
  const limit = Math.ceil(maxBytes / 3) * 4;
  if (!file || (!prefix && file.base64.length > limit)) return "";
  return new TextDecoder().decode(decodeBase64(file.base64.slice(0, limit)));
}

const skippedTags = new Set(["aside", "audio", "canvas", "head", "iframe", "math", "noembed", "noframes", "noscript", "object", "script", "style", "svg", "template", "video", "x-notes"]);
const textBlocks = new Set(["blockquote", "br", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "p", "section", "td"]);
const styleColor = (style: string, name: string) => hex(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*(#[a-f\\d]+)\\s*(?:;|$)`, "i").exec(style)?.[1]);

function slideCover(design?: DesignDocument) {
  if (!design || design.format !== "slides") return;
  try {
    const deck = JSON.parse(deckFile(design, "project/deck.json", 48_000));
    const first = Array.isArray(deck?.order) ? deck.order[0] : undefined;
    if (typeof first !== "string" || !/^[a-z\d_-]{1,64}$/i.test(first)) return;
    const html = deckFile(design, `project/slides/${first}.html`, 48_000, true);
    const lines: string[] = [];
    let text = "", ignored = 0, depth = 0, rootFound = false;
    let background: string | undefined, color: string | undefined, headingColor: string | undefined;
    const flush = () => {
      if (text.trim() && lines.length < 2) lines.push(text.trim());
      text = "";
    };
    // SAX callbacks receive only strings. Never construct a browser DOM, load assets or apply project CSS.
    const parser = new Parser({
      onopentag(tag, attrs) {
        depth++;
        if (ignored) return;
        const style = attrs.style ?? "";
        if (skippedTags.has(tag) || Object.hasOwn(attrs, "hidden") || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|$)/i.test(style)) {
          ignored = depth;
          return;
        }
        if (tag === "section" && !rootFound) {
          rootFound = true;
          background = styleColor(style, "background(?:-color)?");
          color = styleColor(style, "color");
        }
        if (textBlocks.has(tag)) flush();
        if (lines.length === 0 && /^h[1-6]$/.test(tag)) headingColor = styleColor(style, "color");
      },
      ontext(value) {
        if (!ignored && lines.length < 2 && text.length < 180) text += value.slice(0, 180 - text.length);
      },
      onclosetag(tag) {
        if (depth === ignored) ignored = 0;
        else if (!ignored && textBlocks.has(tag)) flush();
        depth--;
      },
    });
    parser.end(html);
    flush();
    return { lines, background, color: headingColor ?? color };
  } catch {
    return undefined;
  }
}

function luminance(hex: string) {
  const rgb = hex.length === 4 ? [...hex.slice(1)].map(value => value + value) : hex.slice(1).match(/../g)!;
  const [r, g, b] = rgb.map(value => {
    const channel = Number.parseInt(value, 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

function readableInk(background?: string, color?: string) {
  if (!background) return "var(--file-preview-ink)";
  const light = luminance(background);
  if (color) {
    const ink = luminance(color);
    if ((Math.max(light, ink) + .05) / (Math.min(light, ink) + .05) >= 4.5) return color;
  }
  return light > .18 ? "#171310" : "#fff6ec";
}

function FallbackTitle({ title, Icon, ink }: { title: string; Icon: typeof SquarePen; ink?: string }) {
  return <>
    <Icon x="78" y="23" size={24} stroke={ink ?? "var(--file-preview-tone)"} strokeWidth={1.5}/>
    <text x="90" y="67" fontSize="10" fontWeight="650" textAnchor="middle" fill={ink ?? "var(--file-preview-ink)"}>{shorten(title, 14)}</text>
  </>;
}

function SlidesPreview({ title, design }: { title: string; design?: DesignDocument }) {
  const cover = slideCover(design);
  const [heading, subtitle] = cover?.lines ?? [];
  const background = cover?.background ?? "var(--file-preview-bg)";
  const ink = readableInk(cover?.background, cover?.color);
  const ornament = cover?.background && luminance(cover.background) < .65
    ? `color-mix(in srgb, ${ink} 40%, ${cover.background})` : "var(--file-preview-tone)";
  return <>
    <rect width="180" height="100" fill={background}/>
    <path d="M60 100Q128 78 162 0H180V100" fill={ornament} opacity=".24"/>
    <path d="M92 100Q149 70 180 22V100" fill={ornament} opacity=".38"/>
    <path d="M135 100Q160 80 180 62V100" fill={ornament} opacity=".7"/>
    {heading ? <>
      <text x="16" y={subtitle ? 46 : 55} fontSize="16" fontWeight="650" fill={ink}>{shorten(heading, 8.5)}</text>
      {subtitle && <text x="17" y="61" fontSize="8" fill={ink} opacity=".83">{shorten(subtitle, 16)}</text>}
    </> : <FallbackTitle title={title} Icon={Presentation} ink={cover?.background ? ink : undefined}/>}
  </>;
}

export const SidePanelFilePreview = memo(function SidePanelFilePreview({ tab, board, markdown, design }: SidePanelFilePreviewProps) {
  const kind = tab.kind === "markdown" ? "note" : tab.kind === "whiteboard" ? "board" : "slides";
  return <svg className={`side-panel-file-preview side-panel-file-preview--${kind}`} viewBox="0 0 180 100"
    width="100%" height="100%" aria-hidden="true" focusable="false">
    {kind === "note" ? <NotePreview title={tab.title} source={markdown}/>
      : kind === "board" ? <BoardPreview title={tab.title} board={board}/>
      : <SlidesPreview title={tab.title} design={design}/>}
  </svg>;
});
