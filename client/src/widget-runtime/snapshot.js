// Runtime limits use UTF-16 code units. The original widget publication limit
// is a separate UTF-8 limit and never changes with the rendered DOM.
export const MAX_ELEMENTS = 2048;
export const MAX_RENDER_MESSAGE = 768 * 1024;
export const MAX_OTHER_MESSAGE = 256 * 1024;
const MAX_EXPANDED = 2 * 1024 * 1024;
const snapshotLimit = elements => 512 * 1024 + 32 * elements;

// Alternate literal markup and complete image strings or their earlier slot
// numbers. No placeholder in authored markup can be confused with a reference.
// The table is local to one frame, so dropped frames need no synchronization.
const imagePattern = 'data:image/(?:png|gif|jpeg|webp|svg\\+xml);base64,[A-Za-z0-9+/]+={0,2}';
const imageLiteral = new RegExp('^' + imagePattern + '$', 'i');
const referenceCost = 8;

export function packSnapshot(html, elements) {
  if (typeof html !== 'string' || html.length > MAX_EXPANDED) return;
  const limit = snapshotLimit(elements.length);
  if (!/data:image\//i.test(html)) return html.length <= limit ? html : undefined;

  // Count only actual image sources. A code sample or arbitrary data attribute
  // containing many copies of a data URL still pays its full text cost.
  const sources = new Map();
  for (const node of elements) {
    const image = node.localName === 'img' ? node.getAttribute('src')
      : node.localName === 'image' ? node.getAttribute('href') ?? node.getAttribute('xlink:href') : null;
    if (image && imageLiteral.test(image)) sources.set(image, (sources.get(image) ?? 0) + 1);
  }
  if (!sources.size) return html.length <= limit ? html : undefined;
  const seen = new Map(), parts = [];
  let size = html.length, start = 0;
  const sourceAttribute = new RegExp(' (?:src|href|xlink:href)="(' + imagePattern + ')"', 'gi');
  for (const match of html.matchAll(sourceAttribute)) {
    const image = match[1], remaining = sources.get(image);
    if (!remaining) continue;
    sources.set(image, remaining - 1);
    const previous = seen.get(image);
    const end = match.index + match[0].length - 1;
    parts.push(html.slice(start, end - image.length));
    if (previous === undefined) seen.set(image, parts.length);
    else size -= image.length - referenceCost;
    parts.push(previous ?? image);
    start = end;
  }
  if (size > limit) return;
  if (size === html.length) return html;
  parts.push(html.slice(start));
  return parts;
}

// Treat Worker output as untrusted. Bound both sizes before joining and allow
// only direct references to literal images. The result still goes through the
// viewer's usual HTML sanitizer and resource policy.
export function unpackSnapshot(value) {
  const limit = snapshotLimit(MAX_ELEMENTS);
  if (typeof value === 'string') return value.length <= limit ? value : undefined;
  if (!Array.isArray(value) || value.length % 2 !== 1 || value.length > 2 * MAX_ELEMENTS + 1) return;
  let size = 0, expanded = 0;
  const parts = [];
  for (let i = 0; i < value.length; i++) {
    const part = value[i];
    if (typeof part === 'string') {
      if (i % 2 && !imageLiteral.test(part)) return;
      size += part.length;
      parts.push(part);
    } else {
      if (!(i % 2) || !Number.isInteger(part) || part < 1 || part >= i || !(part % 2) || typeof value[part] !== 'string') return;
      size += referenceCost;
      parts.push(value[part]);
    }
    expanded += parts[i].length;
    if (size > limit || expanded > MAX_EXPANDED) return;
  }
  return parts.join('');
}
