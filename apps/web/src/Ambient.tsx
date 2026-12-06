/** Fixed backdrop: a flat base colour, nothing behind the app. */
export function Ambient({ bg }: { bg: string }) {
  return <div className="ambient" aria-hidden="true">
    <div className="ambient-base" style={{ backgroundColor: bg }} />
  </div>;
}
