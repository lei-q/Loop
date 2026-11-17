/** Loop logo (doc/loop.html `logo()`): dotted outer ring, inner ring, mint dot. */
export function Logo({ size = 20, color = "currentColor" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none">
      <circle cx="10" cy="10" r="8.6" stroke={color} strokeWidth="1.2" strokeDasharray="1.2 1.6" />
      <circle cx="10" cy="10" r="4.8" stroke={color} strokeWidth="1.3" />
      <circle cx="10" cy="5.2" r="1.7" fill="#7FE0B5" />
    </svg>
  );
}
