import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { generateImages, processingDigest } from './image-optimizer.ts'

async function fixture(t: { after(fn: () => void | Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'article-images-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = path.join(root, 'sources')
  const outputDir = path.join(root, 'public')
  const generatedManifestPath = path.join(root, 'generated/article-images.json')
  const manifestPath = path.join(sourceDir, 'manifest.json')
  await mkdir(sourceDir, { recursive: true })
  return { root, sourceDir, outputDir, generatedManifestPath, manifestPath }
}

async function generateFor(f: Awaited<ReturnType<typeof fixture>>) {
  return generateImages({
    manifestPath: f.manifestPath,
    sourceDir: f.sourceDir,
    outputDir: f.outputDir,
    generatedManifestPath: f.generatedManifestPath,
  })
}

test('caps widths at 1440, applies EXIF orientation, and strips metadata', async t => {
  const f = await fixture(t)
  const imageDir = path.join(f.sourceDir, 'wide-image')
  await mkdir(imageDir)
  const source = path.join(imageDir, 'cover.jpg')
  await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#224466' } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toFile(source)
  await writeFile(f.manifestPath, JSON.stringify({
    version: 1,
    images: [{ slug: 'wide-image', source: 'wide-image/cover.jpg', alt: 'A blue test image.' }],
  }))

  const generated = await generateFor(f)
  const metadata = Object.values(generated.images)[0]
  assert.deepEqual(metadata.fallback.map(item => item.width), [480, 960, 1440])
  assert.deepEqual(metadata.webp.map(item => item.width), [480, 960, 1440])
  assert.equal(metadata.width, 1440)
  assert.equal(metadata.height, 2160)
  const outputPath = path.join(f.outputDir, path.basename(metadata.src))
  const outputMetadata = await sharp(outputPath).metadata()
  assert.equal(outputMetadata.orientation, undefined)
  assert.equal(outputMetadata.exif, undefined)
  assert.equal(outputMetadata.icc, undefined)
})

test('deduplicates capped widths and never upscales small images', async t => {
  const f = await fixture(t)
  const imageDir = path.join(f.sourceDir, 'tiny')
  await mkdir(imageDir)
  await sharp({ create: { width: 320, height: 200, channels: 3, background: '#336699' } })
    .jpeg()
    .toFile(path.join(imageDir, 'cover.jpg'))
  const mediumDir = path.join(f.sourceDir, 'medium')
  await mkdir(mediumDir)
  await sharp({ create: { width: 1280, height: 800, channels: 3, background: '#663399' } })
    .jpeg()
    .toFile(path.join(mediumDir, 'cover.jpg'))
  await writeFile(f.manifestPath, JSON.stringify({
    version: 1,
    images: [
      { slug: 'tiny', source: 'tiny/cover.jpg', alt: 'A small blue image.' },
      { slug: 'medium', source: 'medium/cover.jpg', alt: 'A medium purple image.' },
    ],
  }))

  const generated = await generateFor(f)
  const small = Object.values(generated.images).find(image => image.alt.startsWith('A small'))!
  const medium = Object.values(generated.images).find(image => image.alt.startsWith('A medium'))!
  assert.deepEqual(small.fallback.map(item => item.width), [320])
  assert.deepEqual(small.webp.map(item => item.width), [320])
  assert.deepEqual(medium.fallback.map(item => item.width), [480, 960, 1280])
  assert.deepEqual(medium.webp.map(item => item.width), [480, 960, 1280])
  assert.equal(small.social.width, 1200)
  assert.equal(small.social.height, 630)
  const socialBuffer = await readFile(path.join(f.outputDir, path.basename(small.social.src)))
  const { data: pixels, info } = await sharp(socialBuffer).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const sample = (x: number, y: number) => {
    const offset = (y * info.width + x) * info.channels
    return [pixels[offset], pixels[offset + 1], pixels[offset + 2]]
  }
  assert.ok(sample(300, 315)[0] > 200, 'small social image is padded instead of enlarged')
  assert.ok(sample(600, 315)[2] > sample(600, 315)[0], 'source pixels remain visible within the padded canvas')
})

test('uses transparent PNG fallbacks and always emits padded 1200x630 social JPEG', async t => {
  const f = await fixture(t)
  const imageDir = path.join(f.sourceDir, 'transparent')
  await mkdir(imageDir)
  await sharp({ create: { width: 640, height: 640, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } })
    .png()
    .toFile(path.join(imageDir, 'cover.png'))
  await writeFile(f.manifestPath, JSON.stringify({
    version: 1,
    images: [{ slug: 'transparent', source: 'transparent/cover.png', alt: 'A translucent blue square.' }],
  }))

  const generated = await generateFor(f)
  const metadata = Object.values(generated.images)[0]
  assert.ok(metadata.fallback.every(item => item.src.endsWith('.png')))
  assert.equal(metadata.social.width, 1200)
  assert.equal(metadata.social.height, 630)
  assert.equal(metadata.social.type, 'image/jpeg')
  assert.match(metadata.social.src, /\.jpg$/)
})

test('hash is stable for identical inputs and changes when processing configuration changes', () => {
  const source = Buffer.from('synthetic image input')
  const settings = { format: 'webp', quality: 80 }
  assert.equal(processingDigest(source, settings), processingDigest(source, settings))
  assert.notEqual(processingDigest(source, settings), processingDigest(source, { ...settings, quality: 81 }))
})

test('generated manifest has canonical largest fallback and references produced files', async t => {
  const f = await fixture(t)
  const imageDir = path.join(f.sourceDir, 'manifest-check')
  await mkdir(imageDir)
  await sharp({ create: { width: 1500, height: 1000, channels: 3, background: '#123456' } })
    .jpeg()
    .toFile(path.join(imageDir, 'cover.jpg'))
  await writeFile(f.manifestPath, JSON.stringify({
    version: 1,
    images: [{ slug: 'manifest-check', source: 'manifest-check/cover.jpg', alt: 'A test image.' }],
  }))

  const generated = await generateFor(f)
  assert.deepEqual(await generateFor(f), generated)
  const written = JSON.parse(await readFile(f.generatedManifestPath, 'utf8'))
  assert.deepEqual(written, generated)
  assert.equal(generated.version, 1)
  for (const [canonical, image] of Object.entries(generated.images)) {
    assert.equal(image.src, canonical)
    assert.equal(image.src, image.fallback.at(-1)?.src)
    for (const rendition of [...image.webp, ...image.fallback, image.social]) {
      await readFile(path.join(f.outputDir, path.basename(rendition.src)))
      assert.match(rendition.src, /^\/images\/articles\/[a-z0-9-]+-[a-f0-9]{16}-(?:w\d+|social-[a-f0-9]{16})\.(?:webp|jpg|png)$/)
    }
  }
})

test('rejects unsafe slugs, paths, and unsupported animated sources', async t => {
  const f = await fixture(t)
  await writeFile(f.manifestPath, JSON.stringify({
    version: 1,
    images: [{ slug: '../escape', source: '../escape/cover.jpg', alt: 'Invalid.' }],
  }))
  await assert.rejects(generateFor(f), /slug must be a lowercase safe slug/)

  const imageDir = path.join(f.sourceDir, 'animated')
  await mkdir(imageDir)
  const animated = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  await writeFile(path.join(imageDir, 'cover.webp'), animated)
  await writeFile(f.manifestPath, JSON.stringify({
    version: 1,
    images: [{ slug: 'animated', source: 'animated/cover.webp', alt: 'A test image.' }],
  }))
  await assert.rejects(generateFor(f), /unsupported image format|animated or multi-page/)
})
