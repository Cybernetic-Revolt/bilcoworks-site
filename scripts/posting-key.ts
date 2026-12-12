// Identity of a job posting, shared by ingest.ts and dedupe-opportunities.ts.
//
// Job boards re-issue the same posting under a new URL: Jooble changes the tracking
// query string, and sometimes the job id, every day. With (source, url) as the only
// identity, one posting came back as a fresh "new" row daily, and a posting Billy had
// dismissed reappeared. So a posting is identified (within one source) by:
//   - title + employer, when the employer is known;
//   - title + link without its query string, when it is not. A title alone
//     ("Payroll Processor") is too generic to merge on.

const normalize = (text?: string | null) => (text ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

function linkWithoutQuery(url: string): string | null {
  try {
    const parsed = new URL(url)
    return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

export function postingKey(title: string, buyer: string | null | undefined, url: string): string | null {
  if (normalize(buyer)) return `${normalize(title)}|employer:${normalize(buyer)}`
  const link = linkWithoutQuery(url)
  return link ? `${normalize(title)}|link:${link}` : null
}
