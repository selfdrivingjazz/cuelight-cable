import type { Skin } from "../../server/shared/manifest";

export function StationMark({ skin }: { skin: Skin }) {
  if (skin.assets?.logo) return <img className="station-mark" src={skin.assets.logo} alt={skin.name} />;
  if (skin.id !== "mars-cable") return <strong className="station-mark">{skin.name}</strong>;
  return <svg className="station-mark" viewBox="0 0 344 44" role="img" aria-label="Mars Cable">
    <g transform="translate(9 2) skewX(-12)" fillRule="evenodd">
      <path fill="currentColor" d="M0 40V0h16l9 21L34 0h16v40H38V16L29 37h-9l-8-21v24zm51 0L67 0h17l16 40H86l-2-6H67l-2 6zm19-15h11l-5.5-15zM101 0h29q13 0 13 13 0 10-8 13l10 14h-15l-8-12h-8v12h-13zm13 10v9h11q5 0 5-5t-5-4zM187 0v10h-24q-4 0-4 2.5t4 2.5h10q15 0 15 12t-15 13h-27V30h25q4 0 4-2.5t-4-2.5h-10q-15 0-15-12t15-13z" />
      <path fill="var(--skin-focus)" d="M222 0v7h-12q-5 0-5 5v16q0 5 5 5h12v7h-13q-12 0-12-12V12q0-12 12-12zm1 40 10-40h10l10 40h-8l-2-9h-10l-2 9zm11-16h8l-4-17zM255 0h15q11 0 11 10 0 7-5 9 6 2 6 10 0 11-11 11h-16zm8 7v9h6q4 0 4-5 0-4-4-4zm0 16v10h6q5 0 5-5t-5-5zM286 0h8v33h13v7h-21zm24 0h23v7h-15v9h13v7h-13v10h15v7h-23z" />
    </g>
  </svg>;
}
