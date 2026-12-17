#!/usr/bin/env node
/**
 * 将资源仓库中的图片统一转换为 WebP（原地替换），并同步：
 *   - 书籍清单里的 cover 路径（.svg/.png/.jpg -> .webp）
 *   - 章节 Markdown 中的本地图片引用
 *
 * 用法：npm run optimize:images
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imageExt = /\.(png|jpe?g|gif|bmp|tiff?|avif|svg)$/i
const imageRoots = ['assets/images', 'content/books']

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

async function convertImage(file) {
  const rel = path.relative(root, file).split(path.sep).join('/')
  const ext = path.extname(file).toLowerCase()
  if (ext === '.webp') return null
  const destRel = rel.replace(imageExt, '.webp')
  const dest = path.join(root, destRel)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  let pipeline
  if (ext === '.svg') {
    const isCover = rel.startsWith('assets/images/books/')
    pipeline = sharp(fs.readFileSync(file), { density: 144 })
    if (isCover) {
      pipeline = pipeline.resize(600, 800, { fit: 'cover', position: 'centre' })
    } else {
      const meta = await sharp(fs.readFileSync(file)).metadata().catch(() => ({}))
      if (meta.width && meta.height) {
        pipeline = pipeline.resize(meta.width, meta.height, { fit: 'inside', withoutEnlargement: false })
      }
    }
  } else if (ext === '.gif') {
    pipeline = sharp(file, { animated: true }).rotate()
  } else {
    pipeline = sharp(file).rotate()
  }
  await pipeline.webp({ quality: 86, effort: 5 }).toFile(dest)
  fs.rmSync(file, { force: true })
  return { from: rel, to: destRel }
}

function rewriteMarkdownImages(bookId, baseDir, mapping) {
  const imagesDir = path.join(root, 'content', 'books')
  const mdFiles = walk(imagesDir).filter((f) => f.endsWith('.md') && path.relative(imagesDir, f).split(path.sep)[0] === bookId)
  const lookup = new Map()
  for (const { from, to } of mapping) {
    const relFromBook = path.posix.relative(`content/books/${bookId}`, from)
    const relToBook = path.posix.relative(`content/books/${bookId}`, to)
    lookup.set(relFromBook, relToBook)
    lookup.set(`./${relFromBook}`, relToBook)
    lookup.set(`/${from}`, `/${to}`)
    lookup.set(`/${to}`, `/${to}`)
  }
  const resolveRef = (ref) => {
    if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return ref
    const [rawPath, suffix = ''] = ref.split(/([?#].*)$/)
    const normalized = rawPath.replace(/^\.\//, '')
    const direct = lookup.get(rawPath) || lookup.get(normalized)
    if (direct) return direct + suffix
    const candidate = path.posix.join(`content/books/${bookId}`, rawPath)
    if (lookup.has(candidate)) return lookup.get(candidate) + suffix
    return ref
  }
  let changed = 0
  for (const file of mdFiles) {
    let text = fs.readFileSync(file, 'utf8')
    const before = text
    text = text.replace(/(!\[[^\]]*\]\()([^)\s]+)(\))/g, (m, a, ref, b) => `${a}${resolveRef(ref)}${b}`)
    text = text.replace(/(<img\b[^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi, (m, a, ref, b) => `${a}${resolveRef(ref)}${b}`)
    if (text !== before) {
      fs.writeFileSync(file, text, 'utf8')
      changed++
    }
  }
  return changed
}

async function main() {
  const files = imageRoots.flatMap((dir) => walk(path.join(root, dir)))
  const mapping = []
  for (const file of files) {
    if (!imageExt.test(file)) continue
    const result = await convertImage(file)
    if (result) {
      mapping.push(result)
      console.log(`[optimize-images] ${result.from} -> ${result.to}`)
    }
  }

  const manifestDir = path.join(root, 'api', 'books')
  let manifestsChanged = 0
  for (const file of fs.readdirSync(manifestDir).filter((f) => f.endsWith('.json'))) {
    const full = path.join(manifestDir, file)
    const book = JSON.parse(fs.readFileSync(full, 'utf8'))
    const originalCover = book.cover || `/assets/images/books/${book.id}.svg`
    const nextCover = originalCover.replace(imageExt, '.webp')
    if (book.cover !== nextCover) {
      book.cover = nextCover
      fs.writeFileSync(full, JSON.stringify(book, null, 2) + '\n', 'utf8')
      manifestsChanged++
    }
  }

  const bookIds = new Set(mapping.map((item) => item.from.match(/^content\/books\/([^/]+)\//)?.[1]).filter(Boolean))
  let mdChanged = 0
  for (const bookId of bookIds) {
    mdChanged += rewriteMarkdownImages(bookId, root, mapping)
  }

  console.log(`[optimize-images] converted ${mapping.length} image(s), updated ${manifestsChanged} manifest(s), ${mdChanged} markdown file(s)`)
}

main().catch((error) => {
  console.error('[optimize-images] failed:', error)
  process.exit(1)
})
