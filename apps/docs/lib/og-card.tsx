import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { readOgFont } from '@bloxwap/hig/og-fonts/node';
import { tokens } from '@bloxwap/hig/tokens';
import { ImageResponse } from 'next/og';
import { socialImageSize } from './social';

const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(type: Buffer, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < type.length; i++) c = CRC_TABLE[(c ^ type[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeName: string, data: Uint8Array): Buffer {
  const type = Buffer.from(typeName, 'ascii');
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  type.copy(out, 4);
  out.set(data, 8);
  out.writeUInt32BE(crc32(type, data), 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Losslessly re-encodes an opaque 8-bit RGBA PNG (color_type=6) as an 8-bit RGB PNG (color_type=2)
 * using adaptive row filtering and zlib level-9 compression. Falls back to the original bytes if
 * any pixel is non-opaque or the input is not a standard 8-bit non-interlaced RGBA PNG.
 */
function optimizeOpaquePng(png: Buffer): Buffer {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return png;
  let width = 0;
  let height = 0;
  let ihdrValid = false;
  const idatParts: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) return png;
    if (type === 'IHDR') {
      if (length !== 13) return png;
      width = png.readUInt32BE(dataStart);
      height = png.readUInt32BE(dataStart + 4);
      const bitDepth = png[dataStart + 8];
      const colorType = png[dataStart + 9];
      const compression = png[dataStart + 10];
      const filter = png[dataStart + 11];
      const interlace = png[dataStart + 12];
      if (bitDepth !== 8 || colorType !== 6 || compression !== 0 || filter !== 0 || interlace !== 0) return png;
      ihdrValid = true;
    } else if (type === 'IDAT') {
      idatParts.push(png.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!ihdrValid || !width || !height || !idatParts.length) return png;

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatParts));
  } catch {
    return png;
  }
  const rgbaStride = width * 4;
  if (inflated.length !== height * (1 + rgbaStride)) return png;

  const rgbStride = width * 3;
  const rgb = Buffer.allocUnsafe(height * rgbStride);
  let prevRgba = Buffer.alloc(rgbaStride);
  let curRgba = Buffer.allocUnsafe(rgbaStride);

  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + rgbaStride);
    const filter = inflated[rowOff];
    const srcOff = rowOff + 1;
    for (let x = 0; x < rgbaStride; x++) {
      const raw = inflated[srcOff + x];
      const a = x >= 4 ? curRgba[x - 4] : 0;
      const b = prevRgba[x];
      const c = x >= 4 ? prevRgba[x - 4] : 0;
      if (filter === 0) curRgba[x] = raw;
      else if (filter === 1) curRgba[x] = (raw + a) & 0xff;
      else if (filter === 2) curRgba[x] = (raw + b) & 0xff;
      else if (filter === 3) curRgba[x] = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) curRgba[x] = (raw + paeth(a, b, c)) & 0xff;
      else return png;
    }
    const dstRow = y * rgbStride;
    for (let px = 0; px < width; px++) {
      const si = px * 4;
      if (curRgba[si + 3] !== 255) return png;
      const di = dstRow + px * 3;
      rgb[di] = curRgba[si];
      rgb[di + 1] = curRgba[si + 1];
      rgb[di + 2] = curRgba[si + 2];
    }
    const tmp = prevRgba;
    prevRgba = curRgba;
    curRgba = tmp;
  }

  const filtered = Buffer.allocUnsafe(height * (1 + rgbStride));
  const c0 = Buffer.allocUnsafe(rgbStride);
  const c1 = Buffer.allocUnsafe(rgbStride);
  const c2 = Buffer.allocUnsafe(rgbStride);
  const c3 = Buffer.allocUnsafe(rgbStride);
  const c4 = Buffer.allocUnsafe(rgbStride);
  const candidates = [c0, c1, c2, c3, c4];
  const emptyRow = Buffer.alloc(rgbStride);

  for (let y = 0; y < height; y++) {
    const cur = rgb.subarray(y * rgbStride, (y + 1) * rgbStride);
    const prev = y > 0 ? rgb.subarray((y - 1) * rgbStride, y * rgbStride) : emptyRow;
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    for (let x = 0; x < rgbStride; x++) {
      const val = cur[x];
      const a = x >= 3 ? cur[x - 3] : 0;
      const b = prev[x];
      const c = x >= 3 ? prev[x - 3] : 0;

      const d0 = val;
      c0[x] = d0;
      s0 += d0 < 128 ? d0 : 256 - d0;

      const d1 = (val - a) & 0xff;
      c1[x] = d1;
      s1 += d1 < 128 ? d1 : 256 - d1;

      const d2 = (val - b) & 0xff;
      c2[x] = d2;
      s2 += d2 < 128 ? d2 : 256 - d2;

      const d3 = (val - ((a + b) >> 1)) & 0xff;
      c3[x] = d3;
      s3 += d3 < 128 ? d3 : 256 - d3;

      const p = a + b - c;
      const pa = p >= a ? p - a : a - p;
      const pb = p >= b ? p - b : b - p;
      const pc = p >= c ? p - c : c - p;
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const d4 = (val - pr) & 0xff;
      c4[x] = d4;
      s4 += d4 < 128 ? d4 : 256 - d4;
    }
    let bestFilter = 0;
    let bestScore = s0;
    if (s1 < bestScore) { bestScore = s1; bestFilter = 1; }
    if (s2 < bestScore) { bestScore = s2; bestFilter = 2; }
    if (s3 < bestScore) { bestScore = s3; bestFilter = 3; }
    if (s4 < bestScore) { bestFilter = 4; }
    const dst = y * (1 + rgbStride);
    filtered[dst] = bestFilter;
    candidates[bestFilter].copy(filtered, dst + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB (no alpha)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(filtered, { level: 9 });
  const optimized = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return optimized.length < png.length ? optimized : png;
}

// The glass artwork and wordmark are baked once. Each route supplies its own copy at build time.
const assets = Promise.all([
  readOgFont('BloxwapSans-Bold.ttf'),
  readOgFont('BloxwapSans-Black.ttf'),
  readFile(join(process.cwd(), 'assets', 'og', 'glass.jpg')).then(
    (bytes) => 'data:image/jpeg;base64,' + bytes.toString('base64'),
  ),
]);

function clamp(text: string, max: number) {
  const points = [...text.trim()];
  return points.length > max
    ? points
        .slice(0, max - 1)
        .join('')
        .trimEnd() + '…'
    : text.trim();
}

export async function renderSocialCard(options: {
  title: string;
  description: string;
  category?: string;
  home?: boolean;
}): Promise<Response> {
  const [bold, black, image] = await assets;
  const title = clamp(options.title, 66);
  const accent = '#ffbb32';
  const longest = Math.max(...title.split(/\s+/).map((word) => word.length));
  const size = Math.min(
    title.length <= 14 ? 108 : title.length <= 33 ? 81 : title.length <= 46 ? 68 : 57,
    Math.max(42, Math.floor(1040 / longest)),
  );
  const description = clamp(options.description, 130);
  const response = new ImageResponse(
    <div
      style={{
        display: 'flex',
        width: '100%',
        height: '100%',
        color: tokens.colors.text.srgb,
        fontFamily: 'Bloxwap Sans',
        background: tokens.colors.background.srgb,
      }}
    >
      <img alt="" src={image} width={1200} height={630} style={{ position: 'absolute', top: 0, left: 0 }} />
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          position: 'absolute',
          top: 128,
          left: 60,
          width: 598,
          height: 460,
          justifyContent: 'center',
        }}
      >
        {!options.home && options.category && (
          <div style={{ color: accent, fontSize: 23, fontWeight: 700, letterSpacing: 2, marginBottom: 18 }}>
            {options.category.toUpperCase()}
          </div>
        )}
        <div
          style={{
            fontSize: size,
            lineHeight: 1.04,
            letterSpacing: -1.5,
            fontWeight: 900,
            lineClamp: 3,
            wordBreak: 'break-word',
          }}
        >
          {title}
        </div>
        <div style={{ marginTop: 24, color: '#c5c6c8', fontSize: 28, fontWeight: 700, lineHeight: 1.24, lineClamp: 4 }}>
          {description}
        </div>
      </div>
    </div>,
    {
      ...socialImageSize,
      fonts: [
        { name: 'Bloxwap Sans', data: bold, weight: 700 },
        { name: 'Bloxwap Sans', data: black, weight: 900 },
      ],
    },
  );
  const raw = Buffer.from(await response.arrayBuffer());
  const optimized = optimizeOpaquePng(raw);
  return new Response(new Uint8Array(optimized), {
    headers: { 'Content-Type': 'image/png' },
  });
}
