import { structuredPatch, formatPatch } from 'diff'

const MAX_REVIEW_BYTES = 256 * 1024
const MAX_REVIEW_FILES = 32

export function buildReview(files: { path: string; data: Buffer; original?: Buffer }[]) {
  let budget = MAX_REVIEW_BYTES
  return files
    .filter(({ original, data }) => !original?.equals(data))
    .map(({ path, data, original }) => {
      budget -= data.length + (original?.length ?? 0)
      const status = original ? 'modified' : 'created'
      const binary = !!(data.includes(0) || original?.includes(0))
      const unavailable = {
        path,
        status,
        binary,
        contentTooLarge: !binary,
        patch: '',
        additions: 0,
        deletions: 0,
      }
      if (binary || budget < 0 || files.length > MAX_REVIEW_FILES) return unavailable
      const oldContent = original?.toString('utf8') ?? ''
      const newContent = data.toString('utf8')
      if (
        (original && !Buffer.from(oldContent).equals(original)) ||
        !Buffer.from(newContent).equals(data)
      )
        return unavailable
      const patch = structuredPatch(
        original ? 'a/' + path : '/dev/null',
        'b/' + path,
        oldContent,
        newContent,
        '',
        '',
        { context: 3, maxEditLength: 1000, timeout: 50 },
      )
      if (!patch) return unavailable
      let additions = 0,
        deletions = 0
      for (const hunk of patch.hunks)
        for (const line of hunk.lines) {
          if (line.startsWith('+')) additions++
          if (line.startsWith('-')) deletions++
        }
      return {
        path,
        status,
        binary,
        contentTooLarge: false,
        oldContent,
        newContent,
        patch: formatPatch(patch),
        additions,
        deletions,
      }
    })
}
