import * as dotenv from 'dotenv'
import * as path from 'path'

dotenv.config({ path: path.resolve(__dirname, '../.env.local') })

import { PrismaClient } from '@prisma/client'

// One-off cleanup for postings stored many times under different URLs (see the
// postingKey note in ingest.ts). Dry run by default; pass --apply to delete.
//
// Within each group of rows sharing source + title + employer, keep one row:
// the one with the most decided status (interested > applied > seen > ignored > new),
// then the oldest. Rows with no employer are never merged.

const prisma = new PrismaClient()
const apply = process.argv.includes('--apply')

const STATUS_RANK: Record<string, number> = { interested: 0, applied: 1, seen: 2, ignored: 3, new: 4 }
const normalize = (text?: string | null) => (text ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

async function main() {
  const rows = await prisma.opportunity.findMany({
    select: { id: true, source: true, title: true, buyer: true, status: true, createdAt: true },
  })

  const groups = new Map<string, typeof rows>()
  for (const row of rows) {
    if (!normalize(row.buyer)) continue
    const key = `${row.source}|${normalize(row.title)}|${normalize(row.buyer)}`
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }

  const toDelete: string[] = []
  const statusesLost = new Map<string, number>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    group.sort(
      (a, b) =>
        (STATUS_RANK[a.status] ?? 5) - (STATUS_RANK[b.status] ?? 5) ||
        a.createdAt.getTime() - b.createdAt.getTime()
    )
    for (const extra of group.slice(1)) {
      toDelete.push(extra.id)
      if (extra.status !== 'new') statusesLost.set(extra.status, (statusesLost.get(extra.status) ?? 0) + 1)
    }
  }

  console.log(`Rows: ${rows.length}`)
  console.log(`Duplicate rows to remove: ${toDelete.length}`)
  console.log(`Rows left: ${rows.length - toDelete.length}`)
  console.log(
    `Non-new duplicates removed (a kept row in the same group has an equal or more decided status): ${
      JSON.stringify(Object.fromEntries(statusesLost))
    }`
  )

  if (!apply) {
    console.log('Dry run. Nothing deleted. Re-run with --apply to delete.')
    return
  }

  for (let i = 0; i < toDelete.length; i += 500) {
    await prisma.opportunity.deleteMany({ where: { id: { in: toDelete.slice(i, i + 500) } } })
  }
  console.log(`Deleted ${toDelete.length} rows.`)
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
