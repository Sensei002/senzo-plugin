// Quick smoke test: GET the addon's own endpoints and summarise the results.
// Usage: node scripts/selftest.js [base-url]   (default http://127.0.0.1:7711)
const base = process.argv[2] || process.env.SELFTEST_URL || 'http://127.0.0.1:7711'

const CASES = [
  ['manifest', '/manifest.json'],
  ['healthz', '/healthz'],
  ['providers', '/providers'],
  ['movie', '/stream/movie/tt0137523.json'],
  ['series', '/stream/series/tt0903747:1:3.json'],
  ['catalog', '/catalog/movie/senzo_popular.json'],
  ['catalog search', '/catalog/movie/senzo_trending.json?search=batman'],
  ['config-path manifest', '/cHJvdmlkZXJzPW5vdmFoZCZleHRlcm5hbD1mYWxzZQ/manifest.json'],
  ['config-path stream', '/cHJvdmlkZXJzPW5vdmFoZCZleHRlcm5hbD1mYWxzZQ/stream/movie/tt0060196.json']
]

const fmt = n => String(n).padEnd(24)

async function run () {
  let failures = 0
  for (const [label, path] of CASES) {
    const t0 = Date.now()
    try {
      const res = await fetch(base + path, { headers: { Accept: 'application/json' } })
      const ct = res.headers.get('content-type') || ''
      const body = await res.text()
      const ms = Date.now() - t0
      if (!/json/.test(ct)) throw new Error(`unexpected content-type ${ct}`)
      const data = JSON.parse(body)
      if (data.streams) {
        const direct = data.streams.filter(s => s.url).length
        const ext = data.streams.filter(s => s.externalUrl).length
        const subs = data.streams.reduce((n, s) => n + (s.subtitles?.length || 0), 0)
        console.log(fmt(label), '200', `${ms}ms`, `streams=${data.streams.length} (hls/mp4=${direct}, external=${ext}, subs=${subs})`)
        for (const s of data.streams.slice(0, 4)) {
          console.log('   ', (s.name || '').padEnd(28), (s.url || s.externalUrl || '').slice(0, 78))
        }
        if (!data.streams.length) { failures++; console.log('    !! no streams') }
      } else if (data.metas) {
        console.log(fmt(label), '200', `${ms}ms`, `metas=${data.metas.length}`, data.metas[0]?.id || '')
        if (!data.metas.length) { failures++; console.log('    !! empty catalog') }
      } else if (data.providers) {
        const brief = Object.entries(data.providers).map(([k, v]) => `${k}:${v.ok ? 'up' : 'down'}${v.cloudflare ? '(cf)' : ''}`).join(' ')
        console.log(fmt(label), '200', `${ms}ms`, brief || JSON.stringify(data).slice(0, 90))
      } else {
        console.log(fmt(label), '200', `${ms}ms`, JSON.stringify(data).slice(0, 100))
      }
    } catch (err) {
      failures++
      console.log(fmt(label), 'FAIL', err?.message)
    }
  }

  // proxy round-trip using whatever novahd gave us
  try {
    const res = await fetch(base + '/stream/movie/tt0137523.json?providers=novahd')
    const data = await res.json()
    const target = data.streams?.find(s => s.url)?.url
    if (target) {
      const r2 = await fetch(target)
      const text = await r2.text()
      console.log(fmt('proxy playback'), r2.status, r2.headers.get('content-type'), `${text.length}b`, /#EXTM3U/.test(text) ? 'playlist ok' : '')
      // Nova/1flex serve *relative* segment URIs, so resolve them against the
      // playlist URL before fetching (that is what a player does).
      const segLine = text.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'))
      const seg = segLine ? new URL(segLine, target).href : null
      if (seg) {
        const r3 = await fetch(seg)
        console.log(fmt('proxy segment'), r3.status, r3.headers.get('content-type'), (await r3.arrayBuffer()).byteLength, 'bytes')
      }
    } else {
      console.log(fmt('proxy playback'), 'skipped (no proxied url in response)')
    }
  } catch (err) {
    console.log(fmt('proxy playback'), 'FAIL', err?.message)
  }

  console.log(failures ? `\n${failures} check(s) reported a problem` : '\nall checks passed')
  process.exit(failures ? 1 : 0)
}

run()
