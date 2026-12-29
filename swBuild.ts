// Writes the build into dist/sw.js for offline start: the SHA-256 and the
// response headers of every file the service worker may serve. The worker trusts nothing it
// reads back from Cache Storage (the page can write there), only what is listed here.
//
// Deterministic (sorted, no timestamps or machine values): scripts/verify-deploy.mjs compares
// sw.js byte for byte. Every deploy that changes a file or a header changes sw.js, so the
// browser installs a new worker for it.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SW_BUILD_PLACEHOLDER = 'const BUILD = null;'

export interface SwBuild {
  version: string
  headers: Record<string, string>[]
  files: Record<string, [sha256: string, headers: number]>
}

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  wasm: 'application/wasm',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  png: 'image/png',
  svg: 'image/svg+xml',
  json: 'application/json',
}

// The part of Cloudflare's _headers this repo uses: rules apply in file order, "*" matches
// anything, "! Name" drops what an earlier rule set, a repeated name is joined.
export function headersFor(headersFile: string, path: string): Record<string, string> {
  const out = new Map<string, string>()
  let matches = false
  for (const raw of headersFile.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (!/^\s/.test(raw)) {
      const pattern = line.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
      matches = new RegExp(`^${pattern}$`).test(path)
    } else if (matches) {
      if (line.startsWith('! ')) {
        out.delete(line.slice(2).trim().toLowerCase())
        continue
      }
      const colon = line.indexOf(':')
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      const before = out.get(name)
      out.set(name, before === undefined ? value : `${before}, ${value}`)
    }
  }
  // Cache-Control is for the HTTP cache, which a worker's answer does not go through.
  out.delete('cache-control')
  return Object.fromEntries(out)
}

export function collectSwBuild(dir: string): SwBuild {
  const list = (sub: string, keep: (f: string) => boolean) => {
    const full = join(dir, sub)
    return existsSync(full)
      ? readdirSync(full)
          .filter(keep)
          .sort()
          .map((f) => `/${sub}/${f}`)
      : []
  }
  const paths = [
    '/',
    '/fetch-guard.js',
    // The tip page's own chunks are not part of the wallet.
    ...list('assets', (f) => !f.startsWith('tip-')),
    ...list('fonts', (f) => /\.(woff2|ttf)$/.test(f)),
  ]
  const headersFile = readFileSync(join(dir, '_headers'), 'utf8')
  const headers: Record<string, string>[] = []
  const seen = new Map<string, number>()
  const files: SwBuild['files'] = {}
  for (const path of paths) {
    const file = path === '/' ? 'index.html' : path.slice(1)
    const type = CONTENT_TYPES[file.slice(file.lastIndexOf('.') + 1)]
    if (!type) throw new Error(`sw-build: no content type for ${path}`)
    const set = { 'content-type': type, ...headersFor(headersFile, path) }
    const key = JSON.stringify(set)
    let index = seen.get(key)
    if (index === undefined) {
      index = headers.push(set) - 1
      seen.set(key, index)
    }
    files[path] = [createHash('sha256').update(readFileSync(join(dir, file))).digest('hex'), index]
  }
  const version = createHash('sha256').update(JSON.stringify({ headers, files })).digest('hex').slice(0, 16)
  return { version, headers, files }
}

// A deploy that changes only fetch-guard.js or a header would leave index.html as it was, and the older worker would
// take the new release's page for its own. So the page names them.
export function stampShell(dir: string): void {
  const shellPath = join(dir, 'index.html')
  const id = createHash('sha256')
    .update(readFileSync(join(dir, 'fetch-guard.js')))
    .update(readFileSync(join(dir, '_headers')))
    .digest('hex')
    .slice(0, 16)
  const shell = readFileSync(shellPath, 'utf8')
  if (!shell.includes('</head>')) throw new Error('sw-build: index.html has no </head>')
  writeFileSync(shellPath, shell.replace('</head>', `<meta name="build-id" content="${id}">\n  </head>`))
}

export function writeSwBuild(dir: string): void {
  const swPath = join(dir, 'sw.js')
  const parts = readFileSync(swPath, 'utf8').split(SW_BUILD_PLACEHOLDER)
  if (parts.length !== 2) throw new Error(`sw-build: expected one "${SW_BUILD_PLACEHOLDER}" in sw.js`)
  writeFileSync(swPath, `${parts[0]}const BUILD = ${JSON.stringify(collectSwBuild(dir))};${parts[1]}`)
}
