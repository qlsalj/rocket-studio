import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight } from 'lucide-react';
import type { TrafficHop } from './trafficPath';
import { withFlags } from './trafficFlags';

export function TrafficTooltip({ hops, children }: { hops: TrafficHop[]; children: React.ReactNode }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const id = useId();
  useEffect(() => {
    if (!anchor) return;
    const close = () => setAnchor(null);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [anchor]);
  if (!hops.length) return <span>{children}</span>;
  return <button type="button" className="domain-path w-full text-left" aria-describedby={anchor ? id : undefined}
    onMouseEnter={e => setAnchor(e.currentTarget.getBoundingClientRect())} onMouseLeave={() => setAnchor(null)}
    onFocus={e => setAnchor(e.currentTarget.getBoundingClientRect())} onBlur={() => setAnchor(null)}>
    {children}
    {anchor && createPortal(
      <div role="tooltip" id={id} className="traffic-tooltip" style={{
        right: Math.max(12, window.innerWidth - anchor.right),
        ...(anchor.top < 130 ? { top: anchor.bottom + 6 } : { bottom: window.innerHeight - anchor.top + 6 }),
      }}>
        {hops.map((step, i) => <div key={i}>
          {i > 0 && <ArrowRight aria-hidden="true" size={14} />}
          <span>{withFlags(step.flag ? step.flag + ' ' + step.label : step.label)}</span>
        </div>)}
      </div>, document.body)}
  </button>;
}
