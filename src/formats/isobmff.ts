import { ascii } from '../bytes.js';

/**
 * ISO Base Media File Format — the container behind HEIC, AVIF, MP4 and MOV.
 *
 * Two different strategies live here, because the format demands it:
 *
 *  - HEIC/AVIF store EXIF/XMP/C2PA as *items* whose byte ranges are recorded in
 *    an `iloc` table. Deleting those bytes would invalidate every offset in the
 *    file, so instead we overwrite the payloads in place with zeros. The file
 *    stays structurally valid, every offset still resolves, and the pixels are
 *    untouched.
 *
 *  - MP4/MOV keep metadata in `udta`/`meta` boxes inside `moov`, while `stco`
 *    chunk offsets point into `mdat`. Shrinking `moov` would shift all of them,
 *    so we swap the metadata boxes for `free` boxes of identical size. `free` is
 *    spec-defined padding that every demuxer skips.
 *
 * Both are byte-exact for pixel data. Neither ever decodes a frame.
 */

export interface Box { type: string; start: number; end: number; headerSize: number }

export function readBoxes(bytes: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = start;
  while (i + 8 <= end) {
    let size = dv.getUint32(i, false);
    const type = ascii(bytes, i + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (i + 16 > end) break;
      const hi = dv.getUint32(i + 8, false);
      const lo = dv.getUint32(i + 12, false);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (size < headerSize || i + size > end) break;
    boxes.push({ type, start: i, end: i + size, headerSize });
    i += size;
  }
  return boxes;
}

export function findBox(bytes: Uint8Array, path: string[], start = 0, end = bytes.length): Box | null {
  let boxes = readBoxes(bytes, start, end);
  let current: Box | null = null;
  for (let depth = 0; depth < path.length; depth++) {
    current = boxes.find((b) => b.type === path[depth]) ?? null;
    if (!current) return null;
    if (depth < path.length - 1) {
      // `meta` is a FullBox: 4 extra bytes before its children.
      const childStart = current.start + current.headerSize + (current.type === 'meta' ? 4 : 0);
      boxes = readBoxes(bytes, childStart, current.end);
    }
  }
  return current;
}

/* ── HEIC / AVIF ────────────────────────────────────────────────────────── */

export interface HeifItem { id: number; type: string; contentType: string; ranges: [number, number][] }

function parseIinf(bytes: Uint8Array, box: Box): Map<number, { type: string; contentType: string }> {
  const map = new Map<number, { type: string; contentType: string }>();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = box.start + box.headerSize;
  const version = bytes[p];
  p += 4;
  if (version === 0) p += 2; else p += 4;
  for (const infe of readBoxes(bytes, p, box.end)) {
    if (infe.type !== 'infe') continue;
    let q = infe.start + infe.headerSize;
    const v = bytes[q];
    q += 4;
    let id: number;
    if (v >= 3) { id = dv.getUint32(q, false); q += 4; } else { id = dv.getUint16(q, false); q += 2; }
    q += 2; // protection index
    const type = ascii(bytes, q, 4); q += 4;
    while (q < infe.end && bytes[q] !== 0) q++; // item_name
    q++;
    let contentType = '';
    if (type === 'mime' && q < infe.end) {
      const s = q;
      while (q < infe.end && bytes[q] !== 0) q++;
      contentType = ascii(bytes, s, q - s);
    }
    map.set(id, { type, contentType });
  }
  return map;
}

function parseIloc(bytes: Uint8Array, box: Box): Map<number, [number, number][]> {
  const out = new Map<number, [number, number][]>();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = box.start + box.headerSize;
  const version = bytes[p];
  p += 4;
  const offsetSize = bytes[p] >> 4, lengthSize = bytes[p] & 0x0f; p++;
  const baseOffsetSize = bytes[p] >> 4, indexSize = bytes[p] & 0x0f; p++;

  const readN = (n: number): number => {
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 256 + bytes[p + k];
    p += n;
    return v;
  };

  let count: number;
  if (version < 2) { count = dv.getUint16(p, false); p += 2; }
  else { count = dv.getUint32(p, false); p += 4; }

  for (let i = 0; i < count && p < box.end; i++) {
    let id: number;
    if (version < 2) { id = dv.getUint16(p, false); p += 2; }
    else { id = dv.getUint32(p, false); p += 4; }
    if (version === 1 || version === 2) p += 2; // construction_method
    p += 2; // data_reference_index
    const base = readN(baseOffsetSize);
    const extents = dv.getUint16(p, false); p += 2;
    const ranges: [number, number][] = [];
    for (let e = 0; e < extents; e++) {
      if ((version === 1 || version === 2) && indexSize > 0) readN(indexSize);
      const off = readN(offsetSize);
      const len = readN(lengthSize);
      ranges.push([base + off, len]);
    }
    out.set(id, ranges);
  }
  return out;
}

export interface HeifScan {
  items: HeifItem[];
  metadataBytes: number;
  hasC2PA: boolean;
  hasExif: boolean;
  hasXmp: boolean;
}

export function scanHeif(bytes: Uint8Array): HeifScan {
  const items: HeifItem[] = [];
  let metadataBytes = 0, hasC2PA = false, hasExif = false, hasXmp = false;

  const meta = findBox(bytes, ['meta']);
  if (meta) {
    const childStart = meta.start + meta.headerSize + 4;
    const children = readBoxes(bytes, childStart, meta.end);
    const iinfBox = children.find((b) => b.type === 'iinf');
    const ilocBox = children.find((b) => b.type === 'iloc');
    if (iinfBox && ilocBox) {
      const infos = parseIinf(bytes, iinfBox);
      const locs = parseIloc(bytes, ilocBox);
      for (const [id, info] of infos) {
        const isExif = info.type === 'Exif';
        const isXmp = info.type === 'mime' && /xmp|rdf/i.test(info.contentType);
        const isC2pa = info.type === 'jumb' || /c2pa/i.test(info.contentType);
        if (!isExif && !isXmp && !isC2pa) continue;
        const ranges = locs.get(id) ?? [];
        for (const [, len] of ranges) metadataBytes += len;
        if (isExif) hasExif = true;
        if (isXmp) hasXmp = true;
        if (isC2pa) hasC2PA = true;
        items.push({ id, type: info.type, contentType: info.contentType, ranges });
      }
    }
  }

  // Top-level uuid / jumb boxes are the other common XMP and C2PA hiding place.
  for (const b of readBoxes(bytes, 0, bytes.length)) {
    if (b.type === 'uuid' || b.type === 'jumb') {
      metadataBytes += b.end - b.start;
      if (b.type === 'jumb') hasC2PA = true; else hasXmp = true;
      items.push({
        id: -1,
        type: b.type,
        contentType: '',
        ranges: [[b.start + b.headerSize, b.end - b.start - b.headerSize]],
      });
    }
  }

  return { items, metadataBytes, hasC2PA, hasExif, hasXmp };
}

export function stripHeif(bytes: Uint8Array): { out: Uint8Array; removed: number } {
  const out = bytes.slice();
  const { items } = scanHeif(bytes);
  let removed = 0;
  for (const item of items) {
    for (const [off, len] of item.ranges) {
      if (off < 0 || len <= 0 || off + len > out.length) continue;
      out.fill(0, off, off + len);
      removed += len;
    }
  }
  return { out, removed };
}

/* ── MP4 / MOV ──────────────────────────────────────────────────────────── */

/** Metadata boxes that can be safely blanked to `free` without moving anything. */
const VIDEO_META_BOXES = new Set(['udta', 'meta', 'uuid', 'skip']);

const CONTAINERS = ['trak', 'mdia', 'minf', 'stbl', 'edts', 'moof', 'traf'];

function blankToFree(buf: Uint8Array, box: Box): number {
  // Keep the 4-byte size field, rewrite the type to 'free', zero the payload.
  buf[box.start + 4] = 0x66; // f
  buf[box.start + 5] = 0x72; // r
  buf[box.start + 6] = 0x65; // e
  buf[box.start + 7] = 0x65; // e
  buf.fill(0, box.start + box.headerSize, box.end);
  return box.end - box.start;
}

/** Zero the creation/modification timestamps in an mvhd/tkhd/mdhd FullBox. */
function zeroTimestamps(buf: Uint8Array, box: Box): void {
  const p = box.start + box.headerSize;
  const version = buf[p];
  const at = p + 4;
  if (version === 1) {
    if (at + 16 <= box.end) buf.fill(0, at, at + 16);
  } else {
    if (at + 8 <= box.end) buf.fill(0, at, at + 8);
  }
}

/** Recursively neutralise metadata inside a `moov` buffer, in place. */
export function cleanMoov(buf: Uint8Array, start: number, end: number): number {
  let removed = 0;
  for (const box of readBoxes(buf, start, end)) {
    if (VIDEO_META_BOXES.has(box.type)) {
      removed += blankToFree(buf, box);
      continue;
    }
    if (box.type === 'mvhd' || box.type === 'tkhd' || box.type === 'mdhd') {
      zeroTimestamps(buf, box);
      continue;
    }
    if (CONTAINERS.includes(box.type)) {
      removed += cleanMoov(buf, box.start + box.headerSize, box.end);
    }
  }
  return removed;
}

export interface MoovScan { metadataBytes: number; tags: { key: string; value: string }[] }

export function scanMoov(buf: Uint8Array, start: number, end: number): MoovScan {
  let metadataBytes = 0;
  const tags: { key: string; value: string }[] = [];
  for (const box of readBoxes(buf, start, end)) {
    if (VIDEO_META_BOXES.has(box.type)) {
      metadataBytes += box.end - box.start;
      collectAtomTags(buf, box.start + box.headerSize, box.end, tags);
      continue;
    }
    if (CONTAINERS.includes(box.type)) {
      const sub = scanMoov(buf, box.start + box.headerSize, box.end);
      metadataBytes += sub.metadataBytes;
      tags.push(...sub.tags);
    }
  }
  return { metadataBytes, tags };
}

const COPYRIGHT_SIGN = String.fromCharCode(0xa9);

const LABELS: Record<string, string> = {
  [COPYRIGHT_SIGN + 'xyz']: 'GPSCoordinates',
  [COPYRIGHT_SIGN + 'nam']: 'Title',
  [COPYRIGHT_SIGN + 'cmt']: 'Comment',
  [COPYRIGHT_SIGN + 'ART']: 'Artist',
  [COPYRIGHT_SIGN + 'too']: 'EncodingSoftware',
  [COPYRIGHT_SIGN + 'day']: 'CreationDate',
  [COPYRIGHT_SIGN + 'mak']: 'Make',
  [COPYRIGHT_SIGN + 'mod']: 'Model',
  [COPYRIGHT_SIGN + 'swr']: 'Software',
  'gps ': 'GPSCoordinates',
  loci: 'LocationInformation',
};

const utf8 = new TextDecoder('utf-8', { fatal: false });

/** mdta key names (QuickTime `keys` box) worth a readable label. */
function labelMdtaKey(key: string): string {
  if (/ISO6709$/i.test(key) || /^location(-\w+)?$/i.test(key)) return 'GPSCoordinates';
  const short = key.replace(/^com\.apple\.quicktime\./, '');
  const map: Record<string, string> = {
    make: 'Make', model: 'Model', software: 'Software', creationdate: 'CreationDate',
  };
  return map[short.toLowerCase()] ?? short;
}

/** `keys` box: FullBox, entry_count, then (size, namespace, name) entries. */
function parseKeys(buf: Uint8Array, box: Box): string[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const keys: string[] = [];
  let p = box.start + box.headerSize + 4;
  const count = p + 4 <= box.end ? dv.getUint32(p, false) : 0;
  p += 4;
  for (let i = 0; i < count && p + 8 <= box.end; i++) {
    const size = dv.getUint32(p, false);
    if (size < 8 || p + size > box.end) break;
    keys.push(utf8.decode(buf.subarray(p + 8, p + size)));
    p += size;
  }
  return keys;
}

/** Text of an `ilst` item: its `data` child is type(4) + locale(4) + value. */
function ilstValue(buf: Uint8Array, item: Box): string {
  const data = readBoxes(buf, item.start + item.headerSize, item.end).find((b) => b.type === 'data');
  if (!data) return '';
  const at = data.start + data.headerSize;
  if (at + 8 > data.end) return '';
  const kind = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, false);
  if (kind !== 1) return ''; // only UTF-8 text values
  return utf8.decode(buf.subarray(at + 8, Math.min(data.end, at + 8 + 512))).replace(/\0+$/, '');
}

/** 3GPP `loci`: lang, name\0, role, then 16.16 fixed-point lon, lat, alt. Returns an ISO 6709 string. */
function lociToIso6709(buf: Uint8Array, box: Box): string {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = box.start + box.headerSize + 4 + 2;
  while (p < box.end && buf[p] !== 0) p++;
  p += 2; // name terminator + role
  if (p + 8 > box.end) return '';
  const lon = dv.getInt32(p, false) / 65536;
  const lat = dv.getInt32(p + 4, false) / 65536;
  if (lat === 0 && lon === 0) return '';
  const sign = (n: number) => (n < 0 ? '-' : '+');
  return `${sign(lat)}${Math.abs(lat).toFixed(4).padStart(7, '0')}${sign(lon)}${Math.abs(lon).toFixed(4).padStart(8, '0')}/`;
}

/**
 * ISO 6709 "+DD.DDDD+DDD.DDDD[+alt]/" (also DDMM.MM and DDMMSS.S forms) to decimal degrees.
 */
export function parseIso6709(s: string): { lat: number; lon: number; altitude?: number } | null {
  // Lat 1+ and lon 2+ integer digits: some writers drop ISO 6709's zero padding ("-74.0060"),
  // which the previous parser accepted; padded DDMM/DDMMSS forms still parse by length.
  const m = s.match(/([+-])(\d{1,6})(\.\d+)?([+-])(\d{2,7})(\.\d+)?(?:([+-]\d+(?:\.\d+)?))?/);
  if (!m) return null;
  const conv = (sign: string, int: string, frac = '', degDigits: number) => {
    const deg = Number(int.slice(0, degDigits));
    const min = int.length > degDigits ? Number(int.slice(degDigits, degDigits + 2)) : 0;
    const sec = int.length > degDigits + 2 ? Number(int.slice(degDigits + 2)) : 0;
    const f = frac ? Number('0' + frac) : 0;
    // The fraction belongs to the last unit present.
    const v = int.length > degDigits + 2 ? deg + min / 60 + (sec + f) / 3600
      : int.length > degDigits ? deg + (min + f) / 60 : deg + f;
    return sign === '-' ? -v : v;
  };
  const lat = conv(m[1], m[2], m[3], 2);
  const lon = conv(m[4], m[5], m[6], 3);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return m[7] ? { lat, lon, altitude: Number(m[7]) } : { lat, lon };
}

/** QuickTime-style atoms, iTunes `ilst` entries, mdta keyed items and 3GPP `loci`. */
function collectAtomTags(
  buf: Uint8Array,
  start: number,
  end: number,
  out: { key: string; value: string }[],
): void {
  const boxes = readBoxes(buf, start, end);
  const keys = boxes.filter((b) => b.type === 'keys').flatMap((b) => parseKeys(buf, b));
  for (const box of boxes) {
    const name = box.type;
    if (name === 'meta') { collectAtomTags(buf, box.start + box.headerSize + 4, box.end, out); continue; }
    if (name === 'ilst') {
      for (const item of readBoxes(buf, box.start + box.headerSize, box.end)) {
        const idx = new DataView(buf.buffer, buf.byteOffset + item.start + 4, 4).getUint32(0, false);
        const value = ilstValue(buf, item);
        if (!value) continue;
        // mdta items are keyed by a 1-based index into `keys`; others by their own four-character code.
        const key = keys.length && idx >= 1 && idx <= keys.length
          ? labelMdtaKey(keys[idx - 1])
          : LABELS[item.type] ?? item.type.replace(new RegExp(COPYRIGHT_SIGN, 'g'), '');
        out.push({ key, value: value.slice(0, 200) });
      }
      continue;
    }
    if (name === 'keys' || name === 'hdlr' || name === 'free') continue;
    if (name === 'loci') {
      const iso = lociToIso6709(buf, box);
      if (iso) out.push({ key: 'GPSCoordinates', value: iso });
      continue;
    }

    const payload = buf.subarray(
      box.start + box.headerSize,
      Math.min(box.end, box.start + box.headerSize + 512),
    );
    // Atom payloads carry small binary prefixes; keep only printable runs.
    const decoded = utf8.decode(payload);
    const text = (decoded.match(/[\x20-\x7e][\x20-\x7e\s]{2,}/g) ?? []).join(' ').trim();
    if (text.length > 2) {
      out.push({
        key: LABELS[name] ?? name.replace(new RegExp(COPYRIGHT_SIGN, 'g'), ''),
        value: text.slice(0, 200),
      });
    }
  }
}
