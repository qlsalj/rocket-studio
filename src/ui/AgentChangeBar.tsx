import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Bot, ChevronDown, ChevronUp, History, LocateFixed, Redo2, Undo2, X } from 'lucide-react';
import type { AgentChanges, ChangeState } from '../lib/agentChanges';
import './agentChanges.css';

const Spotlight = createContext<ChangeState>({ groups: [], locate: 0 });
const Dismiss = createContext<() => void>(() => {});
export const useDismissAgentSpotlight = () => useContext(Dismiss);
export const useAgentSpotlight = () => useContext(Spotlight);

export function AgentWorkspace({ changes, projectId, children, onLocate }: {
  changes: AgentChanges;
  projectId: string;
  children: ReactNode;
  onLocate: () => void;
}) {
  const state = useSyncExternalStore(changes.subscribe, changes.snapshot, changes.snapshot);
  const { active, groups } = state;
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState(false);
  const [feedback, setFeedback] = useState<ReturnType<AgentChanges['reverse']>>({});
  const dismiss = useCallback(() => {
    setExpanded(false);
    setHistory(false);
    setFeedback({});
  }, []);
  useEffect(dismiss, [active?.id, projectId, dismiss]);
  useEffect(() => {
    if (!active || active.open || expanded || history) return;
    const timer = window.setTimeout(() => changes.select(), 12000);
    return () => window.clearTimeout(timer);
  }, [active, expanded, history, changes]);
  const canShow = groups[0]?.projectId === projectId;
  const action = active?.undone ? '重做' : '撤销整组';
  function reverse() {
    if (active) setFeedback(changes.reverse(active, feedback.expected));
  }
  return <Spotlight.Provider value={state}>
    {canShow && <section aria-label="Agent 改动" className="agent-review">
      <div className="agent-review-box">
        <div className="agent-review-bar">
          <span className="agent-review-by"><Bot size={16} /> Agent</span>
          {active && <>
            <strong aria-live="polite">{active.intent || active.title}</strong>
            <span className="agent-review-count">{active.undone ? '已撤销 · ' : active.open ? '进行中 · ' : ''}{active.steps.length} 处改动</span>
            {!active.undone && active.steps.length > 0 &&
              <button onClick={() => { changes.select(active, true); onLocate(); }}><LocateFixed />定位</button>}
            <button aria-expanded={expanded} onClick={() => {setExpanded(!expanded); setHistory(false); setFeedback({});}}>
              {expanded ? <><ChevronUp />收起</> : <><ChevronDown />展开</>}
            </button>
          </>}
          {(!active || groups.length > 1) && <button aria-expanded={history}
            onClick={() => { setHistory(!history); setExpanded(false); setFeedback({}); }}>
            <History />改动历史 {groups.length}
          </button>}
          {active && <button aria-label="折叠改动卡" onClick={() => changes.select()}><X /></button>}
        </div>
        {history && <div className="agent-review-list">{groups.map(g =>
          <button key={g.id} onClick={() => {changes.select(g); setHistory(false);}}>
            <strong>{g.intent || g.title}</strong>
            <span>{g.undone ? '已撤销 · ' : g.open ? '进行中 · ' : ''}{g.steps.length} 处改动</span>
          </button>)}</div>}
        {active && expanded && <div className="agent-review-details">
          {active.explicit && active.intent !== active.title && <b>{active.title}</b>}
          <ol>{active.steps.map((step, i) => <li key={i}>
            {step.summary}
            {!!step.details?.length && <details>
              <summary>筛选详情</summary>
              {step.details.map((line, n) => <p key={n}>{line}</p>)}
            </details>}
          </li>)}</ol>
          {feedback.error && <div role="alert">{feedback.error}</div>}
          {feedback.warnings?.length ? <>
            <div role="alert">以下手动修改将被覆盖</div>
            <ul>{feedback.warnings.map(text => <li key={text}>{text}</li>)}</ul>
            <footer><button onClick={() => setFeedback({})}>取消</button>
              <button className="agent-review-danger" onClick={reverse}>确认{active.undone ? '重做' : '撤销'}</button>
            </footer>
          </> : active.steps.length > 0 && !active.open &&
            <footer><button onClick={reverse}>{active.undone ? <Redo2 /> : <Undo2 />}{action}</button></footer>}
        </div>}
      </div>
    </section>}
    <Dismiss.Provider value={dismiss}>{children}</Dismiss.Provider>
  </Spotlight.Provider>;
}
