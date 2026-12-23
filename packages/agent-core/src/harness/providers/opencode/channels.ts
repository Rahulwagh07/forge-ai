const CHANNEL_OPEN = '<|channel>'
const CHANNEL_CLOSE = '<channel|>'
const CHANNEL_MARKER = /<\|channel>[^\r\n<]*\r?\n?|<channel\|>/g

export function stripChannelMarkers(text: string): string {
  return text.replace(CHANNEL_MARKER, '')
}

function partialMarkerLength(text: string): number {
  let longest = 0
  for (const marker of [CHANNEL_OPEN, CHANNEL_CLOSE]) {
    for (let length = Math.min(text.length, marker.length - 1); length > longest; length -= 1) {
      if (text.endsWith(marker.slice(0, length))) {
        longest = length
        break
      }
    }
  }
  return longest
}

export class ChannelMarkerFilter {
  private pending = ''

  push(chunk: string): string {
    this.pending += chunk
    return this.drain(false)
  }

  flush(): string {
    const output = this.drain(true)
    this.pending = ''
    return output
  }

  private drain(final: boolean): string {
    let output = ''
    while (this.pending.length > 0) {
      const openIndex = this.pending.indexOf(CHANNEL_OPEN)
      const closeIndex = this.pending.indexOf(CHANNEL_CLOSE)
      const markerIndex =
        openIndex === -1
          ? closeIndex
          : closeIndex === -1
            ? openIndex
            : Math.min(openIndex, closeIndex)

      if (markerIndex === -1) {
        if (final) {
          output += this.pending
          break
        }
        const keep = partialMarkerLength(this.pending)
        output += this.pending.slice(0, this.pending.length - keep)
        this.pending = this.pending.slice(this.pending.length - keep)
        break
      }

      if (markerIndex > 0) {
        output += this.pending.slice(0, markerIndex)
        this.pending = this.pending.slice(markerIndex)
        continue
      }

      if (this.pending.startsWith(CHANNEL_CLOSE)) {
        this.pending = this.pending.slice(CHANNEL_CLOSE.length)
        continue
      }

      const afterOpen = this.pending.slice(CHANNEL_OPEN.length)
      const terminator = afterOpen.search(/[\r\n<]/)
      if (terminator === -1) {
        if (final) this.pending = ''
        break
      }

      const next = afterOpen[terminator]
      if (next === '\r' && terminator === afterOpen.length - 1 && !final) break

      let consumed = CHANNEL_OPEN.length + terminator
      if (next === '\r') consumed += afterOpen[terminator + 1] === '\n' ? 2 : 1
      else if (next === '\n') consumed += 1
      this.pending = this.pending.slice(consumed)
    }
    if (final) this.pending = ''
    return output
  }
}
