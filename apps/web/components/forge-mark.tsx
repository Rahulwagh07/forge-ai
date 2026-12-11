export function ForgeMark({
  size = 24,
  decorative = false,
}: {
  size?: number
  decorative?: boolean
}) {
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : 'Forge'}
      aria-hidden={decorative}
      className="inline-block shrink-0 bg-current [mask:url(/forge.svg)_center/contain_no-repeat]"
      style={{ width: size, height: size }}
    />
  )
}
