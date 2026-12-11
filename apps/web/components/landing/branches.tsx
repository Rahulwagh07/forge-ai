import styles from './branches.module.css'

// Each strand follows the same two junctions. Varying the control points
// folds the linework over itself like the engraved curves on a banknote.
function strand(index: number) {
  const t = index / 95
  const spread = t * 150
  const branch = Math.sin(t * Math.PI * 2) * 104
  return `M -20 ${46 + spread}
    C 180 ${-50 + spread}, 240 ${305 - spread}, 448 ${150 + 12 * t}
    S 695 ${140 + branch * 2}, 835 ${141 + branch * 0.55}
    S 1010 ${130 - spread * 0.35}, 1140 ${133 + t * 9}
    S 1390 ${298 - spread * 2}, 1620 ${82 + spread}`
}

export function Branches() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 1600 300"
      preserveAspectRatio="none"
      className="block h-[clamp(10rem,20vw,24rem)] w-full"
      fill="none"
      strokeWidth="0.85"
    >
      <defs>
        <linearGradient id="copper">
          <stop stopColor="#892c12" />
          <stop offset=".32" stopColor="#ed6225" />
          <stop offset=".56" stopColor="#ff9038" />
          <stop offset=".78" stopColor="#bd3910" />
          <stop offset="1" stopColor="#ed7234" />
        </linearGradient>
      </defs>
      <g stroke="url(#copper)">
        {Array.from({ length: 96 }, (_, index) => (
          <path
            key={index}
            d={strand(index)}
            className={styles.strand}
            style={{ animationDelay: `${-index * 0.034}s` }}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </g>
    </svg>
  )
}
