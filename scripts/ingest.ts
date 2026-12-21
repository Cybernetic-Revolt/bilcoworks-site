import * as dotenv from 'dotenv'
import * as path from 'path'

// Load environment variables from .env.local
dotenv.config({ path: path.resolve(__dirname, '../.env.local') })

import { PrismaClient } from '@prisma/client'
import Parser from 'rss-parser'
import pLimit from 'p-limit'
import {
  sources,
  Source,
  RSSSource,
  AdzunaSource,
  JoobleSource,
  CareerjetSource,
  KEYWORDS,
  BOOSTS,
  RATE_LIMIT,
} from './sources.config'
import { postingKey } from './posting-key'

const prisma = new PrismaClient()
const parser = new Parser()
const limit = pLimit(RATE_LIMIT.concurrency)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Job APIs (Adzuna especially) answer 429 and 503 in bursts. Retry those, and
// network failures, before giving up on a query.
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504])
const RETRY_DELAYS_MS = [3000, 10000]

async function fetchWithRetry(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, init)
      if (!RETRY_STATUSES.has(response.status) || attempt >= RETRY_DELAYS_MS.length) {
        return response
      }
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length) throw error
    }
    await sleep(RETRY_DELAYS_MS[attempt])
  }
}

// Error messages end up in SourceRun.errors, shown on /ops, and in the cron log. Node
// can quote the request URL in them ("Failed to parse URL from ...app_key=..."), and the
// API keys travel in those URLs, so every message is scrubbed of the key values.
const SECRET_ENV = ['ADZUNA_APP_ID', 'ADZUNA_APP_KEY', 'JOOBLE_API_KEY', 'CAREERJET_AFFID']

function redact(text: string): string {
  let out = text
  for (const name of SECRET_ENV) {
    const value = process.env[name]
    if (!value) continue
    for (const form of new Set([value, encodeURIComponent(value)])) {
      out = out.split(form).join(`[${name}]`)
    }
  }
  return out
}

const errorText = (error: unknown) => redact(error instanceof Error ? error.message : String(error))

interface RawOpportunity {
  title: string
  url: string
  buyer?: string
  summary?: string
  publishedAt?: Date
  closeAt?: Date
}

// Scoring function - HRIS focused
function calculateScore(text: string): { score: number; tags: string[] } {
  const normalizedText = text.toLowerCase()
  const tags: string[] = []
  let score = 0
  let hasHRKeyword = false

  // UKG-specific keywords - highest priority (50 points each)
  for (const keyword of KEYWORDS.ukgSpecific) {
    if (normalizedText.includes(keyword.toLowerCase())) {
      score += 50
      tags.push(keyword)
      hasHRKeyword = true
    }
  }

  // Primary keywords - direct HRIS/platform mentions (30 points each)
  for (const keyword of KEYWORDS.primary) {
    if (normalizedText.includes(keyword.toLowerCase())) {
      score += 30
      tags.push(keyword)
      hasHRKeyword = true
    }
  }

  // Secondary keywords - HR-related terms (20 points each)
  for (const keyword of KEYWORDS.secondary) {
    if (normalizedText.includes(keyword.toLowerCase())) {
      score += 20
      tags.push(keyword)
      hasHRKeyword = true
    }
  }

  // Technical keywords (10 points each)
  for (const keyword of KEYWORDS.technical) {
    if (normalizedText.includes(keyword.toLowerCase())) {
      score += 10
      tags.push(keyword)
    }
  }

  // Location boosts - only apply if we have HR relevance
  if (hasHRKeyword) {
    for (const [keyword, boost] of Object.entries(BOOSTS)) {
      if (normalizedText.includes(keyword.toLowerCase())) {
        score += boost
        if (!tags.includes(keyword)) {
          tags.push(keyword)
        }
      }
    }
  }

  // Cap at 100
  score = Math.min(score, 100)

  // Dedupe tags
  const uniqueTags = [...new Set(tags)]

  return { score, tags: uniqueTags }
}

// RSS Connector
async function fetchRSS(source: RSSSource): Promise<RawOpportunity[]> {
  try {
    const feed = await parser.parseURL(source.url)
    return feed.items.map((item) => ({
      title: item.title || 'Untitled',
      url: item.link || item.guid || '',
      summary: item.contentSnippet || item.content || '',
      publishedAt: item.pubDate ? new Date(item.pubDate) : undefined,
      buyer: item.creator || undefined,
    }))
  } catch (error) {
    console.error(`RSS fetch error for ${source.name}: ${errorText(error)}`)
    throw error
  }
}

// Adzuna API Connector
async function fetchAdzuna(source: AdzunaSource, errors: string[]): Promise<RawOpportunity[]> {
  const appId = process.env.ADZUNA_APP_ID
  const appKey = process.env.ADZUNA_APP_KEY

  if (!appId || !appKey) {
    throw new Error('ADZUNA_APP_ID and ADZUNA_APP_KEY environment variables required')
  }

  const opportunities: RawOpportunity[] = []

  // One search; returns an error message, or null when it succeeded.
  const runSearch = async (searchQuery: string): Promise<string | null> => {
    try {
      const url = `https://api.adzuna.com/v1/api/jobs/${source.country}/search/1?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}&results_per_page=50&what=${encodeURIComponent(searchQuery)}&content-type=application/json`

      const response = await fetchWithRetry(url, {
        headers: {
          'Accept': 'application/json',
        },
      })

      if (!response.ok) {
        return `Adzuna "${searchQuery}": HTTP ${response.status}`
      }

      const data = await response.json() as {
        results?: Array<{
          title?: string
          redirect_url?: string
          id?: string
          company?: { display_name?: string }
          description?: string
          created?: string
        }>
      }

      if (data.results && Array.isArray(data.results)) {
        for (const job of data.results) {
          opportunities.push({
            title: job.title || 'Untitled',
            url: job.redirect_url || job.id || '',
            buyer: job.company?.display_name || undefined,
            summary: job.description?.slice(0, 2000) || undefined,
            publishedAt: job.created ? new Date(job.created) : undefined,
          })
        }
      }
      return null
    } catch (error) {
      return `Adzuna "${searchQuery}": ${errorText(error)}`
    } finally {
      // Pause between searches, including after a failed one
      await sleep(RATE_LIMIT.searchDelayMs)
    }
  }

  // During the 06:00 UTC run Adzuna answers 503 to some searches, at any position in
  // the list, for longer than the per-request retries wait. Searches that fail get one
  // more try at the end of the pass. Only a search that fails both times is recorded as
  // an error.
  const failed: string[] = []
  for (const searchQuery of source.searches) {
    const message = await runSearch(searchQuery)
    if (message) {
      console.error(`${message} (will try again at the end of the pass)`)
      failed.push(searchQuery)
    }
  }

  if (failed.length > 0) {
    await sleep(RATE_LIMIT.secondPassDelayMs)
    let recovered = 0
    for (const searchQuery of failed) {
      const message = await runSearch(searchQuery)
      if (message) {
        console.error(message)
        errors.push(message)
      } else {
        recovered++
      }
    }
    console.log(`  Adzuna second pass: ${recovered} of ${failed.length} failed searches recovered`)
  }

  return opportunities
}

// Jooble API Connector
async function fetchJooble(source: JoobleSource, errors: string[]): Promise<RawOpportunity[]> {
  const apiKey = process.env.JOOBLE_API_KEY

  if (!apiKey) {
    throw new Error('JOOBLE_API_KEY environment variable required')
  }

  const opportunities: RawOpportunity[] = []

  for (const search of source.searches) {
    try {
      const response = await fetchWithRetry(`https://jooble.org/api/${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          keywords: search.keywords,
          location: search.location || '',
          page: 1,
        }),
      })

      if (!response.ok) {
        const message = `Jooble "${search.keywords}": HTTP ${response.status}`
        console.error(message)
        errors.push(message)
        continue
      }

      const data = await response.json() as {
        jobs?: Array<{
          title?: string
          link?: string
          company?: string
          snippet?: string
          updated?: string
        }>
      }

      if (data.jobs && Array.isArray(data.jobs)) {
        for (const job of data.jobs) {
          opportunities.push({
            title: job.title || 'Untitled',
            url: job.link || '',
            buyer: job.company || undefined,
            summary: job.snippet?.slice(0, 2000) || undefined,
            publishedAt: job.updated ? new Date(job.updated) : undefined,
          })
        }
      }
    } catch (error) {
      const message = `Jooble "${search.keywords}": ${errorText(error)}`
      console.error(message)
      errors.push(message)
    } finally {
      // Pause between searches, including after a failed one
      await sleep(RATE_LIMIT.searchDelayMs)
    }
  }

  return opportunities
}

// Careerjet API Connector
async function fetchCareerjet(source: CareerjetSource, errors: string[]): Promise<RawOpportunity[]> {
  const affid = process.env.CAREERJET_AFFID || 'e8dde25e692cf0c12c55e7781356c73a' // Default demo affid

  const opportunities: RawOpportunity[] = []

  // Map locale to Careerjet domain
  const localeDomains: Record<string, string> = {
    'en_US': 'www.careerjet.com',
    'en_CA': 'www.careerjet.ca',
    'en_GB': 'www.careerjet.co.uk',
    'en_AU': 'www.careerjet.com.au',
  }

  const domain = localeDomains[source.locale] || 'www.careerjet.com'

  for (const search of source.searches) {
    try {
      const params = new URLSearchParams({
        affid: affid,
        keywords: search.keywords,
        location: search.location || '',
        page: '1',
        pagesize: '50',
        sort: 'date',
      })

      const url = `https://public.api.careerjet.net/search?${params.toString()}&locale_code=${source.locale}`

      const response = await fetchWithRetry(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'BilcoWorks-OpportunityFinder/1.0',
        },
      })

      if (!response.ok) {
        const message = `Careerjet "${search.keywords}": HTTP ${response.status}`
        console.error(message)
        errors.push(message)
        continue
      }

      const data = await response.json() as {
        jobs?: Array<{
          title?: string
          url?: string
          company?: string
          description?: string
          date?: string
          salary?: string
          locations?: string
        }>
      }

      if (data.jobs && Array.isArray(data.jobs)) {
        for (const job of data.jobs) {
          opportunities.push({
            title: job.title || 'Untitled',
            url: job.url || '',
            buyer: job.company || undefined,
            summary: job.description?.slice(0, 2000) || undefined,
            publishedAt: job.date ? new Date(job.date) : undefined,
          })
        }
      }
    } catch (error) {
      const message = `Careerjet "${search.keywords}": ${errorText(error)}`
      console.error(message)
      errors.push(message)
    } finally {
      // Pause between searches, including after a failed one
      await sleep(RATE_LIMIT.searchDelayMs)
    }
  }

  return opportunities
}

// Process a single source
async function processSource(source: Source): Promise<{ itemCount: number; errors: string[] }> {
  const errors: string[] = []
  let rawOpportunities: RawOpportunity[] = []

  try {
    switch (source.type) {
      case 'rss':
        rawOpportunities = await fetchRSS(source)
        break
      case 'adzuna':
        rawOpportunities = await fetchAdzuna(source, errors)
        break
      case 'jooble':
        rawOpportunities = await fetchJooble(source, errors)
        break
      case 'careerjet':
        rawOpportunities = await fetchCareerjet(source, errors)
        break
    }
  } catch (error) {
    errors.push(`Fetch error: ${errorText(error)}`)
    return { itemCount: 0, errors }
  }

  console.log(`  Found ${rawOpportunities.length} raw opportunities`)

  let itemCount = 0
  let refreshed = 0
  let skippedLowScore = 0

  const known = await prisma.opportunity.findMany({
    where: { source: source.name },
    select: { id: true, title: true, buyer: true, url: true, status: true },
  })
  // Where duplicates already exist, attach to the row Billy acted on, so his status sticks
  const idByKey = new Map<string, string>()
  const actedOn = new Set<string>()
  for (const o of known) {
    const key = postingKey(o.title, o.buyer, o.url)
    if (!key || actedOn.has(key)) continue
    idByKey.set(key, o.id)
    if (o.status !== 'new') actedOn.add(key)
  }

  for (const raw of rawOpportunities) {
    if (!raw.url) continue

    const textToScore = [raw.title, raw.summary, raw.buyer].filter(Boolean).join(' ')
    const { score, tags } = calculateScore(textToScore)

    // Skip opportunities without HR relevance (need at least one HR keyword = 15+ points)
    if (score < 15) {
      skippedLowScore++
      continue
    }

    const title = raw.title.slice(0, 500) // Truncate long titles
    const buyer = raw.buyer?.slice(0, 255)
    const key = postingKey(title, buyer, raw.url)

    try {
      const knownId = key ? idByKey.get(key) : undefined
      if (knownId) {
        // Already have this posting under another URL: refresh it, keep its status, and
        // take the newest link, since boards retire old ones (Adzuna answers 410 Gone).
        const data = {
          summary: raw.summary?.slice(0, 2000),
          closeAt: raw.closeAt,
          matchScore: score,
          tags: JSON.stringify(tags),
        }
        try {
          await prisma.opportunity.update({ where: { id: knownId }, data: { ...data, url: raw.url } })
        } catch (error) {
          // Another stored duplicate already holds this exact link (source + url is
          // unique): keep the old link on this row rather than fail.
          if ((error as { code?: string }).code !== 'P2002') throw error
          await prisma.opportunity.update({ where: { id: knownId }, data })
        }
        refreshed++
        itemCount++
        continue
      }

      const saved = await prisma.opportunity.upsert({
        where: {
          source_url: {
            source: source.name,
            url: raw.url,
          },
        },
        create: {
          title,
          buyer,
          source: source.name,
          url: raw.url,
          summary: raw.summary?.slice(0, 2000),
          publishedAt: raw.publishedAt,
          closeAt: raw.closeAt,
          matchScore: score,
          tags: JSON.stringify(tags),
          status: 'new',
        },
        update: {
          title,
          buyer,
          summary: raw.summary?.slice(0, 2000),
          closeAt: raw.closeAt,
          matchScore: score,
          tags: JSON.stringify(tags),
        },
      })
      if (key && !idByKey.has(key)) idByKey.set(key, saved.id)
      itemCount++
    } catch (error) {
      errors.push(`DB error: ${errorText(error)}`)
    }
  }

  console.log(
    `  Saved ${itemCount} relevant opportunities, ${refreshed} of them matched to a posting already stored under another URL (skipped ${skippedLowScore} low-score)`
  )

  return { itemCount, errors }
}

// Main ingestion function
async function runIngestion() {
  console.log('Starting ingestion...')
  console.log(`Processing ${sources.length} sources\n`)

  const results = await Promise.all(
    sources.map((source) =>
      limit(async () => {
        console.log(`Processing: ${source.name}`)
        const startedAt = new Date()

        const { itemCount, errors } = await processSource(source)

        // Log the run
        await prisma.sourceRun.create({
          data: {
            source: source.name,
            startedAt,
            finishedAt: new Date(),
            itemCount,
            errorCount: errors.length,
            errors: errors.length > 0 ? JSON.stringify(errors) : null,
          },
        })

        if (errors.length > 0) {
          console.log(`  Errors: ${errors.join(', ')}`)
        }
        console.log('')

        // Rate limit delay
        await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT.delayMs))

        return { source: source.name, itemCount, errors }
      })
    )
  )

  const totalItems = results.reduce((sum, r) => sum + r.itemCount, 0)
  const totalErrors = results.reduce((sum, r) => sum + r.errors.length, 0)

  console.log(`Ingestion complete: ${totalItems} relevant items saved, ${totalErrors} errors`)

  await prisma.$disconnect()
}

// Run if called directly
runIngestion().catch((error) => {
  console.error(`Ingestion failed: ${errorText(error)}`)
  process.exit(1)
})
