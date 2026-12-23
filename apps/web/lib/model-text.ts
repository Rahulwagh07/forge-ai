const CHANNEL_MARKER = /<\|channel>[^\r\n<]*\r?\n?|<channel\|>/g

export function stripChannelMarkers(text: string): string {
  return text.replace(CHANNEL_MARKER, '')
}
