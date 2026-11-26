import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import sharp from 'sharp'

const VERSION = 1
const TARGET_WIDTHS = [480, 960, 1440]
const SOCIAL_SIZE = { width: 1200, height: 630 }
const SETTINGS = {
  version: VERSION,
  widths: TARGET_WIDTHS,
  webp: { quality: 80, effort: 5 },
  jpeg: { quality: 82, mozjpeg: true },
  png: { compressionLevel: 9, adaptiveFiltering: true },
  social: { ...SOCIAL_SIZE, format: 'jpeg', quality: 84, background: '#f1f3f5', fit: 'contain', withoutEnlargement: true },
  colourspace: 'srgb',
  metadata: 'stripped',
  autorotate: true,
}

const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_SOURCE = /^[a-z0-9]+(?:-[a-z0-9]+)*\/cover\.(?:jpg|jpeg|png|webp|avif)$/
const IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp', 'avif'])

type SourceImage = {
  slug: string
  source: string
  alt: string
  socialPosition?: 'left' | 'centre' | 'right'
}

type SourceManifest = { version: 1; images: SourceImage[] }
type Rendition = { src: string; width: number; height: number }
type GeneratedImage = {
  src: string
  width: number
  height: number
  webp: Rendition[]
  fallback: Rendition[]
  social: { src: string; width: number; height: number; type: string }
  alt: string
}

export type GenerateOptions = {
  manifestPath: string
  sourceDir: string
  outputDir: string
  generatedManifestPath: string
}

function fail(message: string): never {
  throw new Error(`Image generation: ${message}`)
}

function validateSourceImage(image: SourceImage, index: number): void {
  if (!image || typeof image !== 'object') fail(`images[${index}] must be an object`)
  if (typeof image.slug !== 'string' || !SAFE_SLUG.test(image.slug)) {
    fail(`images[${index}].slug must be a lowercase safe slug`)
  }
  if (typeof image.source !== 'string' || !SAFE_SOURCE.test(image.source) || !image.source.startsWith(`${image.slug}/`)) {
    fail(`images[${index}].source must be a safe cover image path inside its slug directory`)
  }
  if (typeof image.alt !== 'string' || !image.alt.trim()) fail(`images[${index}].alt must be non-empty editorial text`)
  if (image.socialPosition !== undefined && !['left', 'centre', 'right'].includes(image.socialPosition)) {
    fail(`images[${index}].socialPosition must be left, centre, or right`)
  }
}

function validateManifest(manifest: SourceManifest): void {
  if (!manifest || manifest.version !== VERSION || !Array.isArray(manifest.images)) {
    fail(`source manifest must have version ${VERSION} and an images array`)
  }
  const slugs = new Set<string>()
  for (const [index, image] of manifest.images.entries()) {
    validateSourceImage(image, index)
    if (slugs.has(image.slug)) fail(`duplicate image slug: ${image.slug}`)
    slugs.add(image.slug)
  }
}

function digest(buffer: Buffer, settings: unknown = SETTINGS): string {
  return createHash('sha256').update(buffer).update(JSON.stringify(settings)).digest('hex').slice(0, 16)
}

async function assertContainedFile(root: string, relativePath: string): Promise<string> {
  const rootReal = await realpath(root)
  const fileReal = await realpath(path.join(rootReal, relativePath))
  if (!fileReal.startsWith(`${rootReal}${path.sep}`)) fail(`source escapes image-sources directory: ${relativePath}`)
  return fileReal
}

async function writeOwnedFile(filePath: string, contents: Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  try {
    await writeFile(filePath, contents, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = await readFile(filePath)
      if (!existing.equals(contents)) fail(`refusing to overwrite an unexpected file: ${filePath}`)
      return
    }
    throw error
  }
}

async function readSource(sourcePath: string): Promise<{ buffer: Buffer; metadata: sharp.Metadata }> {
  const buffer = await readFile(sourcePath)
  let metadata: sharp.Metadata
  try {
    metadata = await sharp(buffer, { animated: true, failOn: 'error' }).metadata()
  } catch (error) {
    fail(`cannot decode ${sourcePath}: ${(error as Error).message}`)
  }
  if (!metadata.format || !IMAGE_FORMATS.has(metadata.format)) fail(`unsupported image format in ${sourcePath}`)
  if ((metadata.pages ?? 1) !== 1) fail(`animated or multi-page images are not supported: ${sourcePath}`)
  if (!metadata.width || !metadata.height) fail(`image has invalid dimensions: ${sourcePath}`)
  return { buffer, metadata }
}

async function renderRendition(input: Buffer, width: number, format: 'webp' | 'jpeg' | 'png'): Promise<{ buffer: Buffer; width: number; height: number }> {
  let pipeline = sharp(input, { failOn: 'error' })
    .rotate()
    .resize({ width, withoutEnlargement: true })
    .toColourspace('srgb')

  if (format === 'webp') pipeline = pipeline.webp(SETTINGS.webp)
  else if (format === 'jpeg') pipeline = pipeline.jpeg(SETTINGS.jpeg)
  else pipeline = pipeline.png(SETTINGS.png)

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true })
  return { buffer: data, width: info.width, height: info.height }
}

export async function generateImages(options: GenerateOptions): Promise<{ version: 1; images: Record<string, GeneratedImage> }> {
  const [manifestText, sourceRoot] = await Promise.all([
    readFile(options.manifestPath, 'utf8'),
    realpath(options.sourceDir),
  ])
  let manifest: SourceManifest
  try {
    manifest = JSON.parse(manifestText) as SourceManifest
  } catch (error) {
    fail(`invalid JSON in source manifest: ${(error as Error).message}`)
  }
  validateManifest(manifest)

  const images: Record<string, GeneratedImage> = {}
  for (const image of manifest.images) {
    const sourcePath = await assertContainedFile(sourceRoot, image.source)
    const { buffer, metadata } = await readSource(sourcePath)
    const orientedWidth = metadata.orientation && metadata.orientation >= 5 && metadata.orientation <= 8
      ? metadata.height!
      : metadata.width!
    const widths = [...new Set(TARGET_WIDTHS.map(width => Math.min(width, orientedWidth)))].sort((a, b) => a - b)
    const identity = digest(buffer)
    const hasAlpha = metadata.hasAlpha === true
    const fallbackFormat = hasAlpha ? 'png' : 'jpeg'
    const fallbackExtension = hasAlpha ? 'png' : 'jpg'
    const webp: Rendition[] = []
    const fallback: Rendition[] = []

    for (const width of widths) {
      for (const [format, collection, extension] of [
        ['webp', webp, 'webp'],
        [fallbackFormat, fallback, fallbackExtension],
      ] as const) {
        const rendered = await renderRendition(buffer, width, format)
        const filename = `${image.slug}-${identity}-w${rendered.width}.${extension}`
        const url = `/images/articles/${filename}`
        await writeOwnedFile(path.join(options.outputDir, filename), rendered.buffer)
        collection.push({ src: url, width: rendered.width, height: rendered.height })
      }
    }

    const socialPosition = image.socialPosition ?? 'centre'
    const orientedSocial = await sharp(buffer, { failOn: 'error' }).rotate().toBuffer()
    const socialDimensions = await sharp(orientedSocial).metadata()
    const sourceWidth = socialDimensions.width!
    const sourceHeight = socialDimensions.height!
    const containScale = Math.min(1, SOCIAL_SIZE.width / sourceWidth, SOCIAL_SIZE.height / sourceHeight)
    const scaledWidth = Math.max(1, Math.round(sourceWidth * containScale))
    const scaledHeight = Math.max(1, Math.round(sourceHeight * containScale))
    const resizedSocial = await sharp(orientedSocial, { failOn: 'error' })
      .resize(scaledWidth, scaledHeight, { fit: 'fill', withoutEnlargement: true })
      .toColourspace('srgb')
      .png()
      .toBuffer()

    const alignOffset = (available: number, target: number, anchor: 'start' | 'centre' | 'end'): number => {
      if (anchor === 'start') return 0
      if (anchor === 'end') return Math.max(0, available - target)
      return Math.max(0, Math.floor((available - target) / 2))
    }
    const horizontalAnchor = socialPosition === 'left' ? 'start' : socialPosition === 'right' ? 'end' : 'centre'
    const canvasLeft = alignOffset(SOCIAL_SIZE.width, scaledWidth, horizontalAnchor)
    const canvasTop = alignOffset(SOCIAL_SIZE.height, scaledHeight, 'centre')
    const socialBuffer = await sharp({
      create: {
        width: SOCIAL_SIZE.width,
        height: SOCIAL_SIZE.height,
        channels: 3,
        background: SETTINGS.social.background,
      },
    })
      .composite([{ input: resizedSocial, left: canvasLeft, top: canvasTop }])
      .toColourspace('srgb')
      .jpeg({ quality: SETTINGS.social.quality, mozjpeg: true })
      .toBuffer()
    const socialSettings = socialPosition === 'centre'
      ? SETTINGS.social
      : { ...SETTINGS.social, position: socialPosition }
    const socialFilename = `${image.slug}-${identity}-social-${digest(socialBuffer, socialSettings)}.jpg`
    const socialUrl = `/images/articles/${socialFilename}`
    await writeOwnedFile(path.join(options.outputDir, socialFilename), socialBuffer)
    const socialMetadata = await sharp(socialBuffer).metadata()
    const canonical = fallback.at(-1)!
    images[canonical.src] = {
      src: canonical.src,
      width: canonical.width,
      height: canonical.height,
      webp,
      fallback,
      social: { src: socialUrl, width: socialMetadata.width!, height: socialMetadata.height!, type: 'image/jpeg' },
      alt: image.alt.trim(),
    }
  }

  const generated = { version: VERSION as 1, images }
  await mkdir(path.dirname(options.generatedManifestPath), { recursive: true })
  await writeFile(options.generatedManifestPath, `${JSON.stringify(generated, null, 2)}\n`)
  return generated
}

export function processingDigest(input: Buffer, settings: unknown = SETTINGS): string {
  return digest(input, settings)
}

async function main(): Promise<void> {
  const root = process.cwd()
  const output = await generateImages({
    manifestPath: path.join(root, 'image-sources/manifest.json'),
    sourceDir: path.join(root, 'image-sources'),
    outputDir: path.join(root, 'content/.vuepress/public/images/articles'),
    generatedManifestPath: path.join(root, 'src/generated/article-images.json'),
  })
  console.log(`Generated article image metadata for ${Object.keys(output.images).length} image(s).`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
