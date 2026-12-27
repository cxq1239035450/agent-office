import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const resourcesDir = resolve(__dirname, '..', 'resources');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function pointInTri(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const invDen = 1 / (dot00 * dot11 - dot01 * dot01);
  const u = (dot11 * dot02 - dot01 * dot12) * invDen;
  const v = (dot00 * dot12 - dot01 * dot02) * invDen;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function pointInRoundedRect(x, y, x0, y0, w, h, r) {
  const cx = Math.max(x0 + r, Math.min(x, x0 + w - r));
  const cy = Math.max(y0 + r, Math.min(y, y0 + h - r));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

const pngPath = resolve(resourcesDir, 'icon.png');
const icoPath = resolve(resourcesDir, 'icon.ico');

/** Icons are tracked in git; regenerating them on every build would dirty the working tree. */
export function ensureIcons() {
  if (existsSync(pngPath) && existsSync(icoPath)) return;
  generateIcons();
}

function renderPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));

  // Scale 28x28 prism coordinates into 256x256
  const s = (v) => (v / 28) * 184 + 36;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter 0
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // 2x2 supersampling for clean anti-aliased edges
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;

      for (const ox of [0.25, 0.75]) {
        for (const oy of [0.25, 0.75]) {
          const px = ((x + ox) * 256) / size;
          const py = ((y + oy) * 256) / size;

          if (!pointInRoundedRect(px, py, 14, 14, 228, 228, 52)) {
            continue;
          }

          // Crisp white squircle tile background with subtle cool border
          let r = 255;
          let g = 255;
          let b = 255;
          if (!pointInRoundedRect(px, py, 18, 18, 220, 220, 48)) {
            r = 226;
            g = 232;
            b = 240;
          }

          // Hexagon prism outer body
          const inHex =
            pointInTri(px, py, s(14), s(2), s(25), s(8.5), s(14), s(14)) ||
            pointInTri(px, py, s(25), s(8.5), s(25), s(19.5), s(14), s(14)) ||
            pointInTri(px, py, s(25), s(19.5), s(14), s(26), s(14), s(14)) ||
            pointInTri(px, py, s(14), s(26), s(3), s(19.5), s(14), s(14)) ||
            pointInTri(px, py, s(3), s(19.5), s(3), s(8.5), s(14), s(14)) ||
            pointInTri(px, py, s(3), s(8.5), s(14), s(2), s(14), s(14));

          if (inHex) {
            r = 70;
            g = 68;
            b = 206; // #4644CE
          }
          if (pointInTri(px, py, s(14), s(2), s(25), s(8.5), s(14), s(15))) {
            r = 99;
            g = 102;
            b = 241; // #6366F1
          }
          if (pointInTri(px, py, s(3), s(8.5), s(14), s(2), s(14), s(15))) {
            r = 129;
            g = 140;
            b = 248; // #818CF8
          }
          if (
            pointInTri(px, py, s(14), s(7.5), s(20.5), s(19), s(7.5), s(19))
          ) {
            r = 248;
            g = 250;
            b = 255;
          }
          if (
            pointInTri(px, py, s(14), s(7.5), s(20.5), s(19), s(14), s(16.5))
          ) {
            r = 199;
            g = 210;
            b = 254; // #C7D2FE
          }

          rSum += r;
          gSum += g;
          bSum += b;
          aSum += 255;
        }
      }

      if (aSum > 0) {
        const samples = aSum / 255;
        raw[idx] = Math.round(rSum / samples);
        raw[idx + 1] = Math.round(gSum / samples);
        raw[idx + 2] = Math.round(bSum / samples);
        raw[idx + 3] = Math.round(aSum / 4);
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 9 });
  const pngBuf = Buffer.concat([
    pngSig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  return pngBuf;
}

export function generateIcons() {
  mkdirSync(resourcesDir, { recursive: true });
  // Electron Builder derives the macOS and Linux icon sets from this full-resolution artwork.
  writeFileSync(pngPath, renderPng(1024));
  const pngBuf = renderPng(256);

  // Wrap 256x256 PNG inside standard Windows .ico container
  const icoHeader = Buffer.alloc(6);
  icoHeader.writeUInt16LE(0, 0); // reserved
  icoHeader.writeUInt16LE(1, 2); // type = 1 (ICO)
  icoHeader.writeUInt16LE(1, 4); // count = 1 image

  const icoDir = Buffer.alloc(16);
  icoDir[0] = 0; // 256px width
  icoDir[1] = 0; // 256px height
  icoDir[2] = 0; // palette
  icoDir[3] = 0; // reserved
  icoDir.writeUInt16LE(1, 4); // color planes
  icoDir.writeUInt16LE(32, 6); // 32 bpp
  icoDir.writeUInt32LE(pngBuf.length, 8);
  icoDir.writeUInt32LE(6 + 16, 12);

  writeFileSync(icoPath, Buffer.concat([icoHeader, icoDir, pngBuf]));
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  generateIcons();
  console.log('Generated desktop icons in apps/desktop/resources/');
}
