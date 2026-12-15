export const HISTORY_PAGE_SIZE = 100
export const historyOrder = [
  { stepNumber: 'desc' as const },
  { createdAt: 'desc' as const },
  { id: 'desc' as const },
]
export function historyPage<
  T extends { id: string; type: string; content: unknown; createdAt: Date },
>(rows: T[]) {
  const page = rows.slice(0, HISTORY_PAGE_SIZE).reverse()
  return {
    before: rows.length > HISTORY_PAGE_SIZE ? page[0]?.id : null,
    steps: page.map(({ type, content, createdAt }) => ({
      type,
      content: content ?? {},
      createdAt: createdAt.toISOString(),
    })),
  }
}
