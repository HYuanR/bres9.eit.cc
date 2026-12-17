#!/usr/bin/env node
/**
 * Build the static resource site output into ./dist.
 *
 * Source layout (tracked in git):
 *   api/books/<bookId>.json       书籍清单（章节元数据）
 *   content/books/<bookId>/*.md   章节正文（图片放在章节同目录或 images/ 下）
 *   assets/images/books/*.webp    封面（统一 WebP）
 *   resources.json                书站全站配置
 *
 * Generated into dist/ and served by GitHub Pages:
 *   api/books.json                全部书籍摘要目录
 *   api/books/<bookId>.json       书籍清单
 *   api/search-index.json         全文搜索索引（深度搜索）
 *   api/search-index-lite.json    轻量搜索索引（模糊/精确搜索）
 *   downloads/<bookId>.txt        全书 TXT
 *   site.json                     资源站元数据（多资源站发现契约）
 *   index.html                    资源站首页
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import sharp from 'sharp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const manifestsDir = path.join(root, 'api', 'books')
const contentRoot = path.join(root, 'content', 'books')

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function copyFileToDist(rel) {
  const src = path.join(root, rel)
  if (!fs.existsSync(src)) return
  const dest = path.join(dist, rel)
  ensureDir(path.dirname(dest))
  fs.copyFileSync(src, dest)
}

const imageExt = /\.(png|jpe?g|gif|bmp|tiff?|avif|svg)$/i

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

// 将 assets/ 与 content/books/ 下所有图片输出为 WebP；非 WebP 图片在构建期自动转换
async function prepareMediaIntoDist() {
  const mapping = []
  for (const relRoot of ['assets', 'content/books']) {
    const baseDir = path.join(root, relRoot)
    for (const file of walkFiles(baseDir)) {
      const rel = path.relative(root, file).split(path.sep).join('/')
      const ext = path.extname(file).toLowerCase()
      const isMarkdown = rel.startsWith('content/books/') && ext === '.md'
      if (isMarkdown) continue
      let destRel = rel
      if (imageExt.test(ext)) {
        destRel = rel.replace(imageExt, '.webp')
        const dest = path.join(dist, destRel)
        ensureDir(path.dirname(dest))
        if (ext === '.webp') {
          fs.copyFileSync(file, dest)
        } else {
          let pipeline
          if (ext === '.svg') {
            pipeline = sharp(fs.readFileSync(file), { density: 144 })
            if (rel.startsWith('assets/images/books/')) {
              pipeline = pipeline.resize(600, 800, { fit: 'cover', position: 'centre' })
            }
          } else if (ext === '.gif') {
            pipeline = sharp(file, { animated: true }).rotate()
          } else {
            pipeline = sharp(file).rotate()
          }
          await pipeline.webp({ quality: 86, effort: 5 }).toFile(dest)
          mapping.push({ from: rel, to: destRel })
        }
      } else {
        const dest = path.join(dist, destRel)
        ensureDir(path.dirname(dest))
        fs.copyFileSync(file, dest)
      }
    }
  }
  return mapping
}

function createImageRefRewriter(mapping) {
  const absoluteLookup = new Map()
  const bookLookup = new Map()
  for (const { from, to } of mapping) {
    absoluteLookup.set(`/${from}`, `/${to}`)
    const match = /^content\/books\/([^/]+)\/(.+)$/.exec(from)
    if (!match) continue
    const [, bookId, relFrom] = match
    const relTo = to.slice(`content/books/${bookId}/`.length)
    if (!bookLookup.has(bookId)) bookLookup.set(bookId, new Map())
    const map = bookLookup.get(bookId)
    map.set(relFrom, relTo)
    map.set(`./${relFrom}`, relTo)
  }
  return (markdown, bookId) => {
    const relMap = bookLookup.get(bookId)
    const resolveRef = (ref) => {
      if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return ref
      const [rawPath, suffix = ''] = ref.split(/([?#].*)$/)
      const abs = absoluteLookup.get(rawPath)
      if (abs) return abs + suffix
      if (!relMap) return ref
      if (relMap.has(rawPath)) return relMap.get(rawPath) + suffix
      const normalized = rawPath.replace(/^\.\//, '')
      if (relMap.has(normalized)) return relMap.get(normalized) + suffix
      return ref
    }
    return markdown
      .replace(/(!\[[^\]]*\]\()([^)\s]+)(\))/g, (m, a, ref, b) => `${a}${resolveRef(ref)}${b}`)
      .replace(/(<img\b[^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi, (m, a, ref, b) => `${a}${resolveRef(ref)}${b}`)
  }
}

function markdownToText(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, ''))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch] || ch))
}

// 将搜索索引切分为多个可并行请求的 JSON 分片，供书站 Web Worker 线程池检索
function writeSearchShards(entries, folder, targetBytes) {
  const dir = path.join(dist, 'api', 'search', folder)
  ensureDir(dir)
  const shards = []
  let current = []
  let currentBytes = 0
  const flush = () => {
    if (!current.length) return
    const num = String(shards.length).padStart(3, '0')
    const rel = `api/search/${folder}/${num}.json`
    const data = JSON.stringify(current)
    fs.writeFileSync(path.join(dist, rel), data, 'utf8')
    shards.push({ id: `${folder}-${num}`, url: `/${rel}`, count: current.length, bytes: Buffer.byteLength(data) })
    current = []
    currentBytes = 0
  }
  for (const entry of entries) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry))
    if (current.length && currentBytes + entryBytes > targetBytes) flush()
    current.push(entry)
    currentBytes += entryBytes
  }
  flush()
  const totalBytes = shards.reduce((sum, shard) => sum + shard.bytes, 0)
  return { count: entries.length, bytes: totalBytes, shards }
}

async function main() {
  fs.rmSync(dist, { recursive: true, force: true })
  ensureDir(dist)
  ensureDir(path.join(dist, 'api', 'books'))
  ensureDir(path.join(dist, 'downloads'))

  for (const file of ['CNAME', '.nojekyll', 'resources.json']) copyFileToDist(file)
  const imageMapping = await prepareMediaIntoDist()
  const rewriteImageRefs = createImageRefRewriter(imageMapping)

  const resources = readJson(path.join(root, 'resources.json'))
  const manifestFiles = fs.readdirSync(manifestsDir).filter((f) => f.endsWith('.json') && f !== 'books.json').sort()
  const books = manifestFiles
    .map((file) => readJson(path.join(manifestsDir, file)))
    .sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999) || a.title.localeCompare(b.title, 'zh-CN'))

  const fullIndex = []
  const liteIndex = []
  const libraryBundle = []
  const seenIds = new Set()

  for (const book of books) {
    if (!book.id || seenIds.has(book.id)) throw new Error(`invalid or duplicate book id: ${book.id}`)
    seenIds.add(book.id)
    if (!book.cover) book.cover = `/assets/images/books/${book.id}.webp`
    book.cover = book.cover.replace(imageExt, '.webp')
    const coverPath = path.join(root, book.cover.replace(/^\//, ''))
    if (!fs.existsSync(coverPath)) throw new Error(`missing cover for ${book.id}: ${book.cover}`)
    if (!Array.isArray(book.chapters) || !book.chapters.length) throw new Error(`no chapters for ${book.id}`)
    ensureDir(path.join(dist, 'api', 'books'))
    fs.writeFileSync(path.join(dist, 'api', 'books', `${book.id}.json`), JSON.stringify(book, null, 2) + '\n', 'utf8')
    libraryBundle.push(book)

    const sections = [`《${book.title}》`, `作者：${book.author}`, '']
    for (const chapter of book.chapters) {
      const chapterFile = path.join(contentRoot, book.id, `${chapter.slug}.md`)
      if (!fs.existsSync(chapterFile)) throw new Error(`missing chapter file: ${book.id}/${chapter.slug}.md`)
      const rawSource = fs.readFileSync(chapterFile, 'utf8')
      const source = rewriteImageRefs(rawSource, book.id)
      const distChapter = path.join(dist, 'content', 'books', book.id, `${chapter.slug}.md`)
      ensureDir(path.dirname(distChapter))
      fs.writeFileSync(distChapter, source, 'utf8')
      const heading = chapter.label ? `${chapter.label} ${chapter.title}` : chapter.title
      sections.push(`\n\n========================================\n${heading}\n========================================\n\n${source.trim()}`)

      const base = {
        bookId: book.id,
        bookTitle: book.title,
        author: book.author,
        category: book.category ?? '未分类',
        tags: book.tags ?? [],
        year: book.year ?? '',
        rating: book.rating ?? null,
        language: book.language ?? 'zh-CN',
        slug: chapter.slug,
        title: chapter.title,
        label: chapter.label ?? '',
        part: chapter.part ?? '',
        description: chapter.description ?? '',
        highlights: book.highlights ?? [],
      }
      fullIndex.push({ ...base, content: markdownToText(source), comments: [] })
      liteIndex.push(base)
    }
    ensureDir(path.join(dist, 'downloads'))
    fs.writeFileSync(path.join(dist, 'downloads', `${book.id}.txt`), sections.join('\n'), 'utf8')
  }

  const summaries = books.map((book) => ({
    id: book.id,
    title: book.title,
    author: book.author,
    description: book.description,
    cover: book.cover,
    tags: book.tags ?? [],
    category: book.category ?? '未分类',
    year: book.year ?? '',
    rating: book.rating ?? null,
    language: book.language ?? 'zh-CN',
    updatedAt: book.updatedAt,
    chapterCount: book.chapters.length,
  }))

  fs.writeFileSync(path.join(dist, 'api', 'books.json'), JSON.stringify(summaries), 'utf8')
  // 全部书籍清单打包，供书站构建时一次请求同步全部元数据（避免海量单文件请求触发限流）
  fs.writeFileSync(path.join(dist, 'api', 'library.json'), JSON.stringify(libraryBundle), 'utf8')
  const fullIndexJson = JSON.stringify(fullIndex)
  const liteIndexJson = JSON.stringify(liteIndex)
  // 只输出分片索引与清单，不再重复输出完整单体索引文件（节省大量仓库与 Pages 空间）
  const searchVersion = createHash('sha256')
    .update(fullIndexJson)
    .update(liteIndexJson)
    .digest('hex')
    .slice(0, 12)
  const searchManifest = {
    schemaVersion: 1,
    version: searchVersion,
    generatedAt: new Date().toISOString(),
    lite: writeSearchShards(liteIndex, 'lite', 300 * 1024),
    full: writeSearchShards(fullIndex, 'full', 400 * 1024),
  }
  fs.writeFileSync(path.join(dist, 'api', 'search-manifest.json'), JSON.stringify(searchManifest), 'utf8')

  const cnameFile = path.join(root, 'CNAME')
  const cname = fs.existsSync(cnameFile) ? fs.readFileSync(cnameFile, 'utf8').trim() : ''
  const siteHost = cname || 'bres.eit.cc'
  const siteId = process.env.RESOURCE_SITE_ID || siteHost.split('.')[0]
  const baseUrl = (process.env.RESOURCE_SITE_URL || `https://${siteHost}`).replace(/\/+$/, '')
  const chapterCount = books.reduce((sum, book) => sum + book.chapters.length, 0)
  const siteMeta = {
    schemaVersion: 1,
    contract: 'book-resource-site/v1',
    id: siteId,
    name: `${siteHost} 资源站`,
    baseUrl,
    bookSite: resources.site?.url || 'https://book.eit.cc',
    description: 'book.eit.cc 的静态资源与书籍数据资源站',
    resourcesUrl: '/resources.json',
    catalogUrl: '/api/books.json',
    libraryUrl: '/api/library.json',
    searchLiteUrl: '/api/search-index-lite.json',
    searchIndexUrl: '/api/search-index.json',
    searchManifestUrl: '/api/search-manifest.json',
    coversBase: '/assets/images/books',
    contentBase: '/content/books',
    downloadsBase: '/downloads',
    bookCount: books.length,
    chapterCount,
    updatedAt: resources.site?.updatedAt || new Date().toISOString().slice(0, 10),
    generatedAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(dist, 'site.json'), JSON.stringify(siteMeta, null, 2) + '\n', 'utf8')

  const bookLinks = books
    .map((book) => `        <li><a href="${escapeHtml(siteMeta.bookSite.replace(/\/$/, ''))}/books/${encodeURIComponent(book.id)}/">${escapeHtml(book.title)}</a><span>${escapeHtml(book.author)} · ${book.chapters.length} 章</span></li>`)
    .join('\n')
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>bres.eit.cc 资源站</title>
  <style>
    :root { color-scheme: light dark; --bg: #fbfaf6; --fg: #23211b; --muted: #6f695f; --border: #ddd6c8; --accent: #2f5d50; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0f1211; --fg: #e9e5db; --muted: #a09b90; --border: #2c3430; --accent: #84b8a6; } }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--fg); font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; line-height: 1.7; }
    main { max-width: 56rem; margin: 0 auto; padding: 3rem 1.25rem; }
    h1 { font-size: 1.8rem; margin: 0 0 .4rem; }
    .muted { color: var(--muted); }
    .links { display: flex; flex-wrap: wrap; gap: .75rem; margin: 1.5rem 0 2rem; }
    .links a { color: var(--accent); border: 1px solid var(--border); padding: .45rem .8rem; border-radius: 8px; text-decoration: none; }
    ul { list-style: none; padding: 0; display: grid; gap: .5rem; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); }
    li { border: 1px solid var(--border); border-radius: 8px; padding: .65rem .8rem; }
    li a { font-weight: 600; color: var(--fg); text-decoration: none; }
    li span { display: block; margin-top: .2rem; color: var(--muted); font-size: .85rem; }
  </style>
</head>
<body>
  <main>
    <h1>bres.eit.cc 资源站</h1>
    <p class="muted">book.eit.cc 的静态资源与书籍数据资源库 · 共 ${books.length} 部 / ${chapterCount} 章 · 更新于 ${escapeHtml(siteMeta.updatedAt)}</p>
    <div class="links">
      <a href="${escapeHtml(siteMeta.bookSite)}">前往书站 book.eit.cc</a>
      <a href="/site.json">site.json</a>
      <a href="/api/books.json">api/books.json</a>
      <a href="/resources.json">resources.json</a>
      <a href="/api/search-manifest.json">搜索索引清单</a>
    </div>
    <ul>
${bookLinks}
    </ul>
  </main>
</body>
</html>
`
  fs.writeFileSync(path.join(dist, 'index.html'), html, 'utf8')
  fs.writeFileSync(path.join(dist, '404.html'), html.replace('<meta name="robots" content="noindex">', '<meta name="robots" content="noindex">\n  <base href="/">'), 'utf8')

  console.log(`[bres build] ${books.length} books, ${chapterCount} chapters`)
  console.log(`[bres build] search index full=${(searchManifest.full.bytes / 1048576).toFixed(2)} MB, lite=${(searchManifest.lite.bytes / 1048576).toFixed(2)} MB`)
  console.log(`[bres build] search shards: full=${searchManifest.full.shards.length}, lite=${searchManifest.lite.shards.length}`)
  console.log(`[bres build] dist ready: ${dist}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
