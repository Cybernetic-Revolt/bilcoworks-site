import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { MetadataRoute } from 'next'

const baseUrl = 'https://bilcoworks.com'

// A page's words live in its page.tsx and in the src/content modules it
// reaches through '@/' imports (directly, or through a component such as
// ContactForm). Its lastModified is the newest git commit date across those
// files, read once at build time. Components and styles are followed to find
// content modules but do not count as content themselves. If git history is
// not available, lastModified is left out rather than set to the build time.
const IMPORT = /from\s+['"]@\/([^'"]+)['"]/g

function resolveAlias(spec: string): string | undefined {
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = `src/${spec}${ext}`
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function contentFiles(pageFile: string): string[] {
  const seen = new Set<string>()
  const content = new Set<string>([pageFile])
  const queue = [pageFile]
  while (queue.length) {
    const file = queue.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of Array.from(source.matchAll(IMPORT))) {
      const resolved = resolveAlias(match[1])
      if (!resolved) continue
      if (resolved.startsWith('src/content/')) content.add(resolved)
      queue.push(resolved)
    }
  }
  return Array.from(content)
}

function lastCommitDate(files: string[]): Date | undefined {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cI', '--', ...files], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out ? new Date(out) : undefined
  } catch {
    return undefined
  }
}

const pages: {
  path: string
  file: string
  changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency']
  priority: number
}[] = [
  { path: '', file: 'src/app/(site)/page.tsx', changeFrequency: 'monthly', priority: 1 },
  { path: '/services', file: 'src/app/(site)/services/page.tsx', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/approach', file: 'src/app/(site)/approach/page.tsx', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/about', file: 'src/app/(site)/about/page.tsx', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/contact', file: 'src/app/(site)/contact/page.tsx', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/faq', file: 'src/app/(site)/faq/page.tsx', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/hris', file: 'src/app/(site)/hris/page.tsx', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/ai', file: 'src/app/(site)/ai/page.tsx', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/ai/tworing', file: 'src/app/(site)/ai/tworing/page.tsx', changeFrequency: 'monthly', priority: 0.6 },
  { path: '/ai/knee-ledger', file: 'src/app/(site)/ai/knee-ledger/page.tsx', changeFrequency: 'weekly', priority: 0.6 },
  { path: '/ai/allspark', file: 'src/app/(site)/ai/allspark/page.tsx', changeFrequency: 'monthly', priority: 0.5 },
  { path: '/research', file: 'src/app/(site)/research/page.tsx', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/infrastructure', file: 'src/app/(site)/infrastructure/page.tsx', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/rill/privacy', file: 'src/app/(site)/rill/privacy/page.tsx', changeFrequency: 'yearly', priority: 0.3 },
]

export default function sitemap(): MetadataRoute.Sitemap {
  return pages.map(({ path, file, changeFrequency, priority }) => {
    const lastModified = lastCommitDate(contentFiles(file))
    return {
      url: `${baseUrl}${path}`,
      ...(lastModified ? { lastModified } : {}),
      changeFrequency,
      priority,
    }
  })
}
