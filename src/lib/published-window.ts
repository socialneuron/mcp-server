/** What mcp-data returns for `window: 'published'`. */
export interface PublishedWindowReply {
  /** Absent when the answering backend predates the option. */
  basis?: string;
  /** Every post published in the window, including those with no numbers yet. */
  published_posts?: number;
}

/**
 * Rows of posts published in the last `days` days. The backend applies the window
 * itself; an older one selects by capture time, so its older posts are dropped here.
 */
export function publishedInWindow<Row extends { posts?: unknown }>(
  reply: PublishedWindowReply & { rows?: Row[] },
  days: number
): Row[] {
  const rows = reply.rows ?? [];
  if (reply.basis === 'published') return rows;
  const since = Date.now() - days * 86_400_000;
  return rows.filter(({ posts }) => {
    const publishedAt = (posts as { published_at?: unknown } | null | undefined)?.published_at;
    return typeof publishedAt === 'string' && Date.parse(publishedAt) >= since;
  });
}
