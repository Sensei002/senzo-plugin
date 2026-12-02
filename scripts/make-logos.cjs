// Regenerates assets/<id>.png for the scraper manifest (no dependencies).
//   node scripts/make-logos.js
// Each logo is a 128x128 rounded tile with a 5x7 glyph scaled to fit, because
// the app only fetches repo-hosted images for the "logo" field.
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const SIZE = 128
// 5 wide x 7 tall bitmaps (rows top->bottom), '1' = ink
const FONTS = {
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  1: ['01100', '11100', '00100', '00100', '00100', '00100', '11110']
}

function crc32 (buf) {
  let c, crc = ~0
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    crc = crc >>> 8 ^ (c & 0xff)
  }
  return ~crc >>> 0
}

function chunk (type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function png (pixels) {
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
  let o = 0
  for (let y = 0; y < SIZE; y++) {
    raw[o++] = 0
    pixels.copy(raw, o, y * SIZE * 4, (y + 1) * SIZE * 4)
    o += SIZE * 4
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)
  ihdr.writeUInt32BE(SIZE, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function tile (letter, rgb) {
  const px = Buffer.alloc(SIZE * SIZE * 4)
  const rows = FONTS[letter]
  const scale = 14
  const gw = rows[0].length * scale
  const gh = rows.length * scale
  const ox = Math.round((SIZE - gw) / 2)
  const oy = Math.round((SIZE - gh) / 2)
  const radius = 26
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4
      // rounded square mask
      const cx = Math.min(Math.max(x, radius), SIZE - radius)
      const cy = Math.min(Math.max(y, radius), SIZE - radius)
      const inside = Math.hypot(x - cx, y - cy) <= radius
      let c = inside ? [rgb[0], rgb[1], rgb[2]] : [0, 0, 0]
      const gx = x - ox
      const gy = y - oy
      if (inside && gx >= 0 && gy >= 0 && gx < gw && gy < gh) {
        if (rows[Math.floor(gy / scale)][Math.floor(gx / scale)] === '1') c = [255, 255, 255]
      }
      px[i] = c[0]
      px[i + 1] = c[1]
      px[i + 2] = c[2]
      px[i + 3] = inside ? 255 : 0
    }
  }
  return px
}

const LOGOS = [
  { id: 'novahd', letter: 'N', rgb: [124, 58, 237] },
  { id: 'flexplay', letter: '1', rgb: [14, 165, 233] },
  { id: 'hollymoviehd', letter: 'H', rgb: [245, 158, 11] }
]

const out = path.join(__dirname, '..', 'assets')
fs.mkdirSync(out, { recursive: true })
for (const l of LOGOS) {
  if (!FONTS[l.letter]) throw new Error('no glyph for ' + l.letter)
  const file = path.join(out, l.id + '.png')
  fs.writeFileSync(file, png(tile(l.letter, l.rgb)))
  console.log(file, fs.statSync(file).size, 'bytes')
}
