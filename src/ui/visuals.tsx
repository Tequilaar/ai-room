import type { Actor } from '../room/contract'

const paths = {
  chat: 'M20 14a3 3 0 0 1-3 3H9l-5 4v-4a3 3 0 0 1-2-3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3z M6 8h10 M6 12h6',
  room: 'M3 8l9-5 9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5',
  play: 'm8 5 11 7-11 7z',
  pause: 'M8 5v14 M16 5v14',
  chevron: 'm8 10 4 4 4-4',
  right: 'm9 6 6 6-6 6',
  plus: 'M12 5v14 M5 12h14',
  arrow: 'M12 19V5 M6 11l6-6 6 6',
  forward: 'M4 12h15m-6-6 6 6-6 6',
  scripts: 'M5 5h14v14H5z M5 9h14 M10 5 8 9 M15 5l-2 4 M10 12l4 2-4 2z',
  stack: 'm3 7 9-4 9 4-9 4-9-4z M3 12l9 4 9-4 M3 17l9 4 9-4',
  inspect: 'M3 5h18v14H3z M14 5v14',
  hash: 'M10 3 6 21 M17 3l-4 18 M4 9h16 M3 15h16',
  lock: 'M6 10h12v10H6z M8 10V7a4 4 0 0 1 8 0v3 M12 14v2',
  terminal: 'm4 7 5 5-5 5 M12 17h7',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16',
  file: 'M5 2h9l5 5v15H5z M14 2v6h5 M8 12h8 M8 16h6',
  attach: 'm9 14 6-6a2 2 0 0 1 3 3l-8 8a4.2 4.2 0 0 1-6-6l9-9a5.6 5.6 0 0 1 8 8l-8 8',
  handoff: 'M3 7h15m-4-4 4 4-4 4 M21 17H6m4-4-4 4 4 4',
  download: 'M12 3v12m-5-5 5 5 5-5 M4 16v5h16v-5',
  doc: 'M6 3h12v18H6z M9 7h6 M9 11h6 M9 15h4',
  close: 'm6 6 12 12M6 18 18 6',
  bell: 'M5 17h14l-2-3v-4a5 5 0 0 0-10 0v4z M10 20h4',
  shield: 'm12 2 8 3v6c0 5-3 8-8 11-5-3-8-6-8-11V5z M9 11l2 2 4-4',
  settings: 'M3 7h8m4 0h6M3 17h3m5 0h10 M11 4v6 M7 14v6',
  check: 'm4 12 5 5L20 6',
  grid: 'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z',
  history: 'M4 6v5h5 M4 11a8 8 0 1 1 2 7 M12 7v5l3 2',
  at: 'M16 8v6c0 4 5 3 5-3a9 9 0 1 0-5 9 M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  menu: 'M3 6h18 M3 12h18 M3 18h18',
  cut: 'm4 6 5-3 11 6-5 3z M4 12l11 6 5-3 M4 17l11 6 5-3',
  help: 'M12 7a3 3 0 0 1 3 3c0 2-3 2-3 5 M12 18v.1 M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  cpu: 'M6 6h12v12H6z M10 10h4v4h-4z M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3',
} as const
export type IconName = keyof typeof paths
export function Icon({ name, size = 17 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  )
}
export function Avatar({ actor, small = false }: { actor: Actor; small?: boolean }) {
  return (
    <span aria-hidden="true" className={'avatar avatar-' + actor + (small ? ' small' : '')}>
      {actor === 'yan' ? (
        <b>Y</b>
      ) : actor === 'neon' ? (
        <svg viewBox="0 0 32 32">
          <path
            fill="currentColor"
            d="M16 2c1.4 8.8 5.2 12.6 14 14-8.8 1.4-12.6 5.2-14 14C14.6 21.2 10.8 17.4 2 16 10.8 14.6 14.6 10.8 16 2Z"
          />
        </svg>
      ) : actor === 'claude' ? (
        <svg viewBox="0 0 32 32" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round">
          {Array.from({ length: 11 }, (_, i) => (
            <path key={i} d={'M16 5v7'} transform={'rotate(' + (i * 360) / 11 + ' 16 16)'} />
          ))}
          <circle cx="16" cy="16" r="3" fill="currentColor" />
        </svg>
      ) : (
        <Icon name={actor === 'codex' ? 'terminal' : 'cpu'} size={18} />
      )}
    </span>
  )
}
export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 36 36" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinejoin="round">
        <path d="m18 4 13 7.5L18 19 5 11.5 18 4Z M5 17l13 7.5L31 17 M5 22.5 18 30 31 22.5" />
      </svg>
    </span>
  )
}
