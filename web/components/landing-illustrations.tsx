/** Decorative drawings for the capability list. Each one is drawn in its finished state. */
export function EncryptIllustration() {
  return <svg className="landing-illustration" viewBox="0 0 88 88" aria-hidden="true">
    <rect className="paper" x="22" y="15" width="36" height="48" rx="7"/>
    <g className="cipher"><path d="M31 28h18M31 37h18M31 46h11"/></g>
    <g className="plain"><path d="M31 28h18M31 37h18M31 46h11"/></g>
    <g className="lock">
      <path className="shackle" d="M50 55v-5a7 7 0 0 1 14 0v5"/>
      <rect className="solid" x="45" y="54" width="24" height="19" rx="6"/>
    </g>
  </svg>;
}

export function ScheduleIllustration() {
  return <svg className="landing-illustration" viewBox="0 0 88 88" aria-hidden="true">
    <circle className="paper" cx="44" cy="44" r="27"/>
    <circle className="sweep" cx="44" cy="44" r="27" pathLength="100" transform="rotate(-90 44 44)"/>
    <path className="line" d="M44 44l9 6"/>
    <path className="hand" d="M44 44V27"/>
    <circle className="solid run" cx="44" cy="17" r="6"/>
  </svg>;
}

export function CutoverIllustration() {
  return <svg className="landing-illustration" viewBox="0 0 88 88" aria-hidden="true">
    <path className="old-route" d="M24 44h8c10 0 8 20 18 20h8"/>
    <path className="new-route" pathLength="100" d="M24 44h8c10 0 8-20 18-20h8"/>
    <circle className="paper" cx="19" cy="44" r="7"/>
    <circle className="paper old-target" cx="66" cy="64" r="8"/>
    <circle className="solid new-target" cx="66" cy="24" r="8"/>
  </svg>;
}
