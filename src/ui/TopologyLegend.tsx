import React, { useMemo, useState } from 'react';
import { useReactFlow, useViewportStore, useOptionsStore, type Edge } from '@xyflow/react';
import { Eye, EyeOff, Minus, Plus, RotateCcw } from 'lucide-react';
import { useLineStyles } from './LineStylePanel';
import { lineStroke } from './edgeAppearance';
import { topologyLineStyles, type TopologyLineKind } from './topologyLines';

const names = {
  filter: '节点来源', front: '链路', chain: '经另一条链路', main: '流量走向',
  optional: '可切换（备选）', direct: '直连', reject: '拦截',
} satisfies Record<TopologyLineKind, string>;
const descriptions = {
  filter: '这个组的节点从哪个订阅里挑出来',
  front: '先经过前置节点，再连接落地节点',
  chain: '先走一条已有的链路，再连接下一条链路的落地节点',
  main: '流量按当前配置实际走的路径',
  optional: '选中卡片时显示可以切换到的其他线路',
  direct: '通过本地网络直接连接目标',
  reject: '在本地阻止匹配的请求',
} satisfies Record<TopologyLineKind, string>;
const kinds = Object.keys(names) as TopologyLineKind[];

// Subscribe only to the rounded percentage. Panning shouldn't redraw the canvas controls.
function ZoomControls() {
  const { zoomTo, getZoom } = useReactFlow();
  const percent = useViewportStore(s => Math.round(s.transform[2] * 100));
  const min = useOptionsStore(s => s.minZoom);
  const max = useOptionsStore(s => s.maxZoom);
  const change = (direction: number) => {
    const next = Math.round(getZoom() * 100) + direction * 25;
    void zoomTo(Math.max(min, Math.min(max, next / 100)), { duration: 130 });
  };
  return <div role="group" className="topology-zoom" aria-label="画布缩放">
    <button type="button" title="缩小" aria-label="缩小" disabled={percent <= min * 100}
      onClick={() => change(-1)}><Minus size={15} /></button>
    <button type="button" title="恢复到 100%" aria-label={'当前缩放 ' + percent + '%，恢复到 100%'}
      onClick={() => void zoomTo(1, { duration: 150 })}>{percent}%</button>
    <button type="button" title="放大" aria-label="放大" disabled={percent >= max * 100}
      onClick={() => change(1)}><Plus size={15} /></button>
  </div>;
}

// A line within a single VPS card cannot be routed around the card without
// obscuring its endpoints. Show the same direction and style inline.
export function ChainDirection({ from, to }: { from: string; to: string }) {
  const { settings } = useLineStyles();
  const style = { ...topologyLineStyles.chain, ...lineStroke(settings.defaults) };
  return <span className="chain-direction">
    <span>{from}</span>
    <svg aria-hidden="true" width="22" height="10" viewBox="0 0 22 10">
      <path d="M1 5H18" style={style} fill="none" />
      <path d="M15 1L21 5L15 9Z" fill={style.stroke} />
    </svg>
    <span>{to}</span>
  </span>;
}

export function useTopologyLegend(edges: Edge[]) {
  const [focus, setFocus] = useState<TopologyLineKind | null>(null);
  const [hidden, setHidden] = useState<TopologyLineKind[]>([]);
  const { settings } = useLineStyles();
  const visible = useMemo(() => {
    if (!focus && !hidden.length) return edges;
    return edges.map(e => {
      const kind = e.data?.lineKind as TopologyLineKind | undefined;
      if (!kind || e.hidden) return e;
      if (hidden.includes(kind)) return { ...e, hidden: true };
      if (!focus) return e;
      const lit = kind === focus;
      return { ...e, style: { ...e.style, opacity: lit ? 1 : 0.08 },
        className: (e.className ?? '') + (lit ? ' topology-lit' : ' legend-dimmed') };
    });
  }, [edges, focus, hidden]);
  const inlineClass = hidden.includes('chain') ? 'hide-chain-direction'
    : focus === 'chain' ? 'focus-chain-direction' : focus ? 'dim-chain-direction' : '';

  const legend = <div className="topology-legend nodrag nopan" role="group" aria-label="连线图例">
    {kinds.map(kind => {
      const name = names[kind];
      const muted = hidden.includes(kind);
      const style = { ...topologyLineStyles[kind], ...lineStroke(settings.defaults) };
      const hint = name + '：' + descriptions[kind];
      return <div key={kind} data-hidden={muted} data-highlight={focus === kind}>
        <button type="button" aria-pressed={focus === kind} title={hint} aria-description={descriptions[kind]}
          onClick={() => {
            if (muted) setHidden(old => old.filter(k => k !== kind));
            setFocus(focus === kind ? null : kind);
          }}>
          <svg width="20" height="10" aria-hidden="true"><path d="M1 5H19" style={style} /></svg>
          {name}
        </button>
        <button type="button" className="legend-toggle" aria-label={(muted ? '显示' : '隐藏') + name}
          title={hint + '\n' + (muted ? '显示' : '隐藏') + name} onClick={() => {
            if (focus === kind) setFocus(null);
            setHidden(old => muted ? old.filter(k => k !== kind) : [...old, kind]);
          }}>
          {muted ? <EyeOff size={13} /> : <Eye size={13} />}
        </button>
      </div>;
    })}
    <button type="button" title="重置图例" aria-label="重置图例" disabled={!focus && !hidden.length}
      style={{ visibility: focus || hidden.length ? 'visible' : 'hidden' }}
      onClick={() => { setFocus(null); setHidden([]); }}><RotateCcw size={14} /></button>
  </div>;
  const footer = <div className="topology-footer"><ZoomControls />{legend}</div>;
  return { visible, footer, inlineClass };
}
