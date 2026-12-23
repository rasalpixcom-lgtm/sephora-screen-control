import type { CSSProperties } from "react";

// A fixed seed gives the flakes different paths without moving or recreating
// them whenever the monitoring wall refreshes its screen data.
const snowflakes = (() => {
  let seed = 20261225;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  return Array.from({ length: 64 }, (_, index) => {
    const crystal = index % 9 === 0;
    const duration = 11 + random() * 22;
    const size = crystal ? 8 + random() * 5 : 1.5 + random() * 4;
    const style = {
      left: `${random() * 100}%`,
      "--snow-size": `${size}px`,
      "--snow-duration": `${duration}s`,
      "--snow-delay": `${-random() * duration}s`,
      "--snow-drift": `${(random() - 0.5) * 120}px`,
      "--snow-rest": `${random() * 100}%`,
      "--snow-opacity": 0.22 + random() * 0.4,
    } as CSSProperties;
    return { crystal, style };
  });
})();

export default function MonitorChristmasDecorations() {
  return <>
    <div className="monitor-christmas-snow" aria-hidden="true">
      {snowflakes.map(({ crystal, style }, index) => (
        <span key={index} className={`monitor-snowflake${crystal ? " monitor-snowflake-crystal" : ""}`} style={style}/>
      ))}
    </div>
    <div className="monitor-christmas-lights" aria-hidden="true">
      <span className="monitor-christmas-lights-top"/>
      <span className="monitor-christmas-lights-bottom"/>
      <span className="monitor-christmas-lights-left"/>
      <span className="monitor-christmas-lights-right"/>
    </div>
  </>;
}
