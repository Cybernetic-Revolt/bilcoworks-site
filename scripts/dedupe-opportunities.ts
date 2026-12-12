import * as dotenv from 'dotenv'
import * as path from 'path'

dotenv.config({ path: path.resolve(__dirname, '../.env.local') })

import { PrismaClient } from '@prisma/client'
import { postingKey } from './posting-key'

// One-off cleanup for postings stored many times under different URLs (see
// posting-key.ts for what counts as the same posting). Dry run by default; pass
// --apply to delete.
//
// Within each group of rows that are the same posting, keep one row: the one with
// the most decided status (interested > applied > seen > ignored > new), then the
// oldest. The kept row takes the newest link in its group, because boards retire
// old links. Rows whose link cannot be parsed and have no employer are left alone.

const prisma = new PrismaClient()
const apply = process.argv.includes('--apply')

const STATUS_RANK: Record<string, number> = { interested: 0, applied: 1, seen: 2, ignored: 3, new: 4 }

async function main() {
  const rows = await prisma.opportunity.findMany({
    select: { id: true, source: true, title: true, buyer: true, url: true, status: true, createdAt: true },
  })

  const groups = new Map<string, typeof rows>()
  let unkeyed = 0
  for (const row of rows) {
    const key = postingKey(row.title, row.buyer, row.url)
    if (!key) {
      unkeyed++
      continue
    }
    const groupKey = `${row.source}|${key}`
    const group = groups.get(groupKey)
    if (group) group.push(row)
    else groups.set(groupKey, [row])
  }

  const toDelete: string[] = []
  const relink: Array<{ id: string; url: string }> = []
  const removedByStatus = new Map<string, number>()
  let byEmployer = 0
  let byLink = 0
  for (const [groupKey, group] of groups) {
    if (group.length < 2) continue
    const newestUrl = group.reduce((a, b) => (b.createdAt > a.createdAt ? b : a)).url
    group.sort(
      (a, b) =>
        (STATUS_RANK[a.status] ?? 5) - (STATUS_RANK[b.status] ?? 5) ||
        a.createdAt.getTime() - b.createdAt.getTime()
    )
    const [kept, ...extras] = group
    for (const extra of extras) {
      toDelete.push(extra.id)
      removedByStatus.set(extra.status, (removedByStatus.get(extra.status) ?? 0) + 1)
    }
    if (groupKey.includes('|employer:')) byEmployer += extras.length
    else byLink += extras.length
    if (kept.url !== newestUrl) relink.push({ id: kept.id, url: newestUrl })
  }

  const before = new Map<string, number>()
  for (const row of rows) before.set(row.status, (before.get(row.status) ?? 0) + 1)
  const after = new Map(before)
  for (const [status, n] of removedByStatus) after.set(status, (after.get(status) ?? 0) - n)

  console.log(`Rows now: ${rows.length}`)
  console.log(`Postings (distinct by source + title + employer, or title + link when no employer): ${groups.size}`)
  console.log(`Rows that cannot be keyed (no employer, unparseable link), left alone: ${unkeyed}`)
  console.log(`Duplicate rows to delete: ${toDelete.length} (${byEmployer} matched by employer, ${byLink} by link)`)
  console.log(`Rows after: ${rows.length - toDelete.length}`)
  console.log(`Kept rows given their group's newest link: ${relink.length}`)
  console.log(`Status counts before: ${JSON.stringify(Object.fromEntries(before))}`)
  console.log(`Status counts after:  ${JSON.stringify(Object.fromEntries(after))}`)

  if (!apply) {
    console.log('Dry run. Nothing changed. Re-run with --apply to delete.')
    return
  }

  for (let i = 0; i < toDelete.length; i += 500) {
    await prisma.opportunity.deleteMany({ where: { id: { in: toDelete.slice(i, i + 500) } } })
  }
  // After the deletes, the newest links are free to move onto the kept rows
  let relinked = 0
  for (const { id, url } of relink) {
    try {
      await prisma.opportunity.update({ where: { id }, data: { url } })
      relinked++
    } catch (error) {
      // A row in another group already holds that exact link: keep the old one
      if ((error as { code?: string }).code !== 'P2002') throw error
    }
  }
  console.log(`Deleted ${toDelete.length} rows; relinked ${relinked} of ${relink.length}.`)
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
