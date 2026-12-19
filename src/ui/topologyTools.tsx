import React, { useEffect, useRef } from 'react';
import { Focus, LayoutGrid, Maximize } from 'lucide-react';
import { useReactFlow } from '@xyflow/react';
import { LineStyleButton, useLineStyles } from './LineStylePanel';

export type TopologyCommand = { action: string; tick: number };

interface CanvasTools {
  command?: TopologyCommand;
  onLayout: () => void;
  onFocus: () => void;
  onPanel?: (name: 'layers' | 'cards' | 'search') => void;
}

export function TopologyTools({ command, onLayout, onFocus, onPanel }: CanvasTools) {
  const { fitView } = useReactFlow();
  const { open } = useLineStyles();
  const bar = useRef<HTMLDivElement>(null);
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (!command || seen.current === command.tick) return;
    seen.current = command.tick;
    const { action } = command;
    if (action === 'layout') onLayout();
    if (action === 'focus') onFocus();
    if (action === 'layers' || action === 'cards' || action === 'search') onPanel?.(action);
    if (action === 'style') {
      const box = bar.current?.getBoundingClientRect();
      open({ id: null, x: (box?.right ?? window.innerWidth) - 290, y: (box?.bottom ?? 40) + 8 });
    }
  }, [command, onLayout, onFocus, onPanel, open]);
  return (
    <div ref={bar} className="topology-tools" role="group" aria-label="画布工具">
      <LineStyleButton />
      <button type="button" onClick={onLayout} title="清除手动位置并重新排版"><LayoutGrid size={14}/>自动排版</button>
      <button type="button" onClick={onFocus} title="聚焦选中卡片或默认线路"><Focus size={14}/>聚焦</button>
      <button type="button" onClick={() => void fitView({ padding: { top: 64, left: 24, bottom: 56, right: 24 }, duration: 240, maxZoom: 1 })} title="适应画布"><Maximize size={14}/>适应</button>
    </div>
  );
}
