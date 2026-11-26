import { expect, test, type Locator, type Page } from '@playwright/test'

const recoveredArticles = [
  { title: 'Making a Bastion Host', href: '/articles/making-a-bastion-host' },
  {
    title: 'The People In The Room: A Manifesto for AI Governance',
    href: '/articles/ai-governance-manifesto',
  },
]

async function findArticleImage(page: Page, title: string): Promise<Locator> {
  const card = page.locator('.article-hero, .article-card').filter({ hasText: title }).first()
  await expect(card).toBeVisible()
  const image = card.locator('picture img')
  await expect(image).toBeVisible()
  return image
}

async function expectResponsiveImage(image: Locator): Promise<void> {
  await image.scrollIntoViewIfNeeded()
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

  const details = await image.evaluate(element => {
    const img = element as HTMLImageElement
    const source = img.parentElement?.querySelector('source[type="image/webp"]')
    const candidates = source?.getAttribute('srcset')
      ?.split(',')
      .map(candidate => candidate.trim().split(/\s+/)[0])
      .map(candidate => new URL(candidate, document.baseURI).href)
    return {
      currentSrc: img.currentSrc,
      naturalWidth: img.naturalWidth,
      width: img.getAttribute('width'),
      height: img.getAttribute('height'),
      sizes: img.sizes,
      webpCandidates: candidates ?? [],
    }
  })

  expect(details.naturalWidth).toBeGreaterThan(0)
  expect(Number(details.width)).toBeGreaterThan(0)
  expect(Number(details.height)).toBeGreaterThan(0)
  expect(details.sizes).not.toBe('')
  expect(details.webpCandidates).toContain(details.currentSrc)
}

async function expectRecoveredSocialMetadata(page: Page, href: string): Promise<void> {
  await page.goto(href)
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', /.+/)
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute('content', 'summary_large_image')

  const imageMetadata = {
    image: page.locator('meta[property="og:image"]'),
    width: page.locator('meta[property="og:image:width"]'),
    height: page.locator('meta[property="og:image:height"]'),
    type: page.locator('meta[property="og:image:type"]'),
    alt: page.locator('meta[property="og:image:alt"]'),
  }
  await expect(imageMetadata.image).toHaveAttribute(
    'content',
    /^https:\/\/jt\.houk\.space\/images\/articles\/.+\.jpe?g$/,
  )
  await expect(imageMetadata.width).toHaveAttribute('content', '1200')
  await expect(imageMetadata.height).toHaveAttribute('content', '630')
  await expect(imageMetadata.type).toHaveAttribute('content', 'image/jpeg')
  await expect(imageMetadata.alt).toHaveAttribute('content', /.+/)

  const socialUrl = new URL((await imageMetadata.image.getAttribute('content'))!)
  await expect(page.locator('meta[name="twitter:image"]')).toHaveAttribute('content', socialUrl.href)
  await expect(page.locator('meta[name="twitter:image:alt"]')).toHaveAttribute('content', /.+/)
  expect(socialUrl.pathname).toMatch(/-[a-f0-9]{16}-social-[a-f0-9]{16}\.jpg$/)

  // Keep the canonical metadata URL assertion separate from the local asset request.
  const localPageUrl = new URL(page.url())
  expect(['localhost', '127.0.0.1']).toContain(localPageUrl.hostname)
  const localAssetUrl = new URL(socialUrl.pathname, localPageUrl)
  const response = await page.request.get(localAssetUrl.href)
  expect(response.status()).toBe(200)
  expect(response.headers()['content-type']).toMatch(/^image\/jpeg(?:;|$)/i)
}

test('responsive article images and social metadata render on desktop and mobile', async ({ page }) => {
  // The Playwright projects provide the desktop and mobile viewport configurations.
  await page.goto('/articles/')

  for (const article of recoveredArticles) {
    await expectResponsiveImage(await findArticleImage(page, article.title))
  }

  const externalTitle = 'Agile Cooking'
  const externalCard = page.locator('.article-hero, .article-card').filter({ hasText: externalTitle }).first()
  await expect(externalCard).toBeVisible()
  const externalImage = externalCard.locator('picture img')
  await expect(externalImage).toHaveAttribute('src', /^https:\/\/paper-attachments\.dropbox\.com\//)
  await expect(externalCard.locator('picture source')).toHaveCount(0)
  await expect(externalImage).not.toHaveAttribute('width', /.+/)
  await expect(externalImage).not.toHaveAttribute('height', /.+/)

  for (const article of recoveredArticles) {
    await expectRecoveredSocialMetadata(page, article.href)
  }

  await page.goto('/articles/agile-cooking')
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
    'content',
    /^https:\/\/paper-attachments\.dropbox\.com\//,
  )
})
