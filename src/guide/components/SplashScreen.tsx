import * as React from "react";
import { GuideStyle } from "../skins/SkinRoot";

// The startup splash and channel ident share Chiba's twelve-petal geometry.
export function ChibaMandala() {
  return <div className="splash-mandala" aria-hidden="true"><div className="splash-mandala-spin">
    {Array.from({ length: 12 }, (_, index) => <span key={index} className="splash-petal" style={{ "--i": index } as React.CSSProperties} />)}
    <div className="splash-burst">{Array.from({ length: 12 }, (_, index) => <span key={index} className="splash-burst-dot" style={{ "--i": index } as React.CSSProperties} />)}</div>
    <div className="splash-ring" /><div className="splash-core" />
  </div></div>;
}

export function SplashScreen({ active }: { active: boolean }) {
  const style = React.useContext(GuideStyle);
  const splashStyle = React.useMemo<React.CSSProperties>(() => {
    const maxViewport = Math.max(window.innerWidth, window.innerHeight);
    const mandalaSize = Math.min(420, Math.max(1, window.innerWidth * 0.7));
    return { "--splash-expand": String(Math.max(1, (maxViewport / mandalaSize) * 1.1)) } as React.CSSProperties;
  }, []);
  if (!active || style?.skin.id !== "classic") return null;
  return <div className="splash-screen is-active" style={splashStyle}>
    <div className="splash-scanlines" aria-hidden="true" />
    <div className="splash-inner">
      <ChibaMandala />
      <div className="splash-text"><div className="splash-title">Chiba Cable Television</div></div>
    </div>
  </div>;
}
