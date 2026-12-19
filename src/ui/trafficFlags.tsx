/// <reference types="vite/client" />
import { useEffect, useState } from 'react';

// Regional indicator pairs can render as blank boxes even with an emoji font.
// Keep the artwork local. Load only the regions that appear on a visible path.
const icons = import.meta.glob<string>('/node_modules/flag-icons/flags/4x3/*.svg', { query: '?url', import: 'default' });
const ready = new Map<string, string>();
const pending = new Map<string, Promise<string>>();

export function regionCode(flag: string) {
  return [...flag].map(c => String.fromCharCode(c.codePointAt(0)! - 0x1f1e6 + 97)).join('');
}

function RegionFlag({ flag }: { flag: string }) {
  const code = regionCode(flag);
  const [src, setSrc] = useState(() => ready.get(code));
  useEffect(() => {
    const load = icons['/node_modules/flag-icons/flags/4x3/' + code + '.svg'];
    if (src || !load) return;
    let active = true;
    const request = pending.get(code) ?? load();
    pending.set(code, request);
    request.then(url => {
      ready.set(code, url);
      if (active) setSrc(url);
    }).catch(() => { if (active) setSrc(''); }).finally(() => pending.delete(code));
    return () => { active = false; };
  }, [code, src]);
  if (src === '') return code.toUpperCase();
  const style = { display: 'inline-block', verticalAlign: '-0.1em', width: '1.2em', height: '0.9em', borderRadius: '2px' };
  return src ? <img src={src} alt={flag} style={style} /> : <span aria-label={flag} style={style} />;
}

export function withFlags(label: string) {
  const parts = label.split(/(\p{Regional_Indicator}{2})/u);
  if (parts.length === 1) return label;
  return parts.map((part, i) => i % 2 ? <RegionFlag key={part + i} flag={part} /> : part);
}
