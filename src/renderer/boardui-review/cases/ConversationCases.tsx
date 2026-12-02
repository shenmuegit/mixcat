import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ReviewCase } from '../types';
import './conversation-cases.css';

type ComposerStage = 'running' | 'waiting' | 'ready';
const composerWidths = [420, 320] as const;
type ComposerWidth = typeof composerWidths[number];

const composerStatuses: Record<ComposerStage, string> = {
  running: '运行中，发送后排队',
  waiting: '等待中，发送后排队',
  ready: '空闲，可发送',
};

function ComposerSample({ width, stage, animate, onActivate }: {
  width: ComposerWidth;
  stage: ComposerStage;
  animate: boolean;
  onActivate(): void;
}) {
  const headingId = useId();
  const wide = width === 420;
  const [draft, setDraft] = useState(wide ? '整理刚才的核对结果。' : '补充交付检查清单。');
  const [receipt, setReceipt] = useState('');
  const motion = animate ? 'running' : stage === 'ready' ? 'idle' : 'static';

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.trim()) return;
    setReceipt(stage === 'ready' ? '已发送样例消息' : '已排队样例消息');
    setDraft('');
  }

  return (
    <section
      aria-labelledby={headingId}
      className="review-composer-sample"
      data-width={width}
      data-testid={`review-composer-${width}`}
      data-stage={stage}
      data-motion={motion}
      onFocus={onActivate}
      onPointerDown={onActivate}
    >
      <h3 id={headingId}>{width} px</h3>
      <form className="review-composer-frame" onSubmit={send}>
        <div aria-hidden="true" className="review-composer-outline">
          <svg className="review-composer-orbit" focusable="false">
            <rect x="0.5" y="0.5" rx="11.5" pathLength="100" />
          </svg>
        </div>
        <textarea
          aria-label={`${width} px 消息输入`}
          rows={2}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          placeholder="输入样例消息"
        />
        <div className="review-composer-footer">
          <div role="status" className="review-composer-status">
            <span>{composerStatuses[stage]}</span>
            {receipt && <span>{receipt}</span>}
          </div>
          <button type="submit" className="review-conversation-button" data-primary disabled={!draft.trim()}>发送</button>
        </div>
      </form>
    </section>
  );
}

function ComposerLoader({ reducedMotion }: { reducedMotion: boolean }) {
  const [simulation, setSimulation] = useState<{ width: ComposerWidth; running: boolean }>({ width: 420, running: true });
  const [selectedWidth, setSelectedWidth] = useState<ComposerWidth>(420);
  const [foreground, setForeground] = useState(false);

  useEffect(() => {
    const updateForeground = () => setForeground(document.hasFocus() && !document.hidden);
    const blur = () => setForeground(false);
    updateForeground();
    window.addEventListener('focus', updateForeground);
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', updateForeground);
    return () => {
      window.removeEventListener('focus', updateForeground);
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', updateForeground);
    };
  }, []);

  const motionAllowed = foreground && !reducedMotion;

  return (
    <div className="review-conversation-case review-composer-case" data-motion-allowed={motionAllowed}>
      <div className="review-composer-controls">
        <label className="review-composer-target">
          运行宽度
          <select aria-label="运行宽度" value={selectedWidth} onChange={event => setSelectedWidth(event.target.value === '320' ? 320 : 420)}>
            {composerWidths.map(width => <option key={width} value={width}>{width} px</option>)}
          </select>
        </label>
        <button type="button" className="review-conversation-button" data-primary onClick={() => setSimulation({ width: selectedWidth, running: true })}>模拟运行</button>
        <button type="button" className="review-conversation-button" disabled={!simulation.running} onClick={() => setSimulation({ ...simulation, running: false })}>结束模拟</button>
      </div>
      <div className="review-composer-samples">
        {composerWidths.map(width => {
          const stage = width === simulation.width ? (simulation.running ? 'running' : 'ready') : 'waiting';
          return (
            <ComposerSample
              key={width}
              width={width}
              stage={stage}
              animate={motionAllowed && stage === 'running' && width === selectedWidth}
              onActivate={() => setSelectedWidth(width)}
            />
          );
        })}
      </div>
    </div>
  );
}

const reviewOrders = ['优先处理失败项', '优先核对已完成项', '按原顺序逐项核对'];

function Questionnaire({ reducedMotion }: { reducedMotion: boolean }) {
  const topicId = useId();
  const orderName = useId();
  const topic = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState<{ step: 1 | 2; direction?: 'next' | 'previous' }>();
  const [order, setOrder] = useState('');
  const [requirements, setRequirements] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const step = view?.step ?? 1;
  const answered = Number(Boolean(order)) + Number(Boolean(requirements.trim()));

  useLayoutEffect(() => {
    if (view) topic.current?.focus();
  }, [view]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (answered === 2 && !submitted) setSubmitted(true);
  }

  function reset() {
    setOrder('');
    setRequirements('');
    setSubmitted(false);
    setView({ step: 1 });
  }

  return (
    <form
      className="review-conversation-case review-questionnaire"
      data-testid="review-questionnaire"
      data-reduced-motion={reducedMotion}
      onSubmit={submit}
    >
      <div className="review-question-page" data-direction={view?.direction} key={step}>
        <h3 id={topicId} ref={topic} tabIndex={-1}>
          {step === 1 ? '本轮先核对哪些结果？' : '需要补充哪些交付要求？'}
        </h3>
        {step === 1 ? (
          <fieldset aria-labelledby={topicId} className="review-question-options" disabled={submitted}>
            {reviewOrders.map(option => (
              <label className="review-question-option" key={option}>
                <input
                  type="radio"
                  name={orderName}
                  value={option}
                  checked={order === option}
                  onChange={() => setOrder(option)}
                  required
                />
                <span>{option}</span>
              </label>
            ))}
          </fieldset>
        ) : (
          <textarea
            aria-labelledby={topicId}
            rows={4}
            value={requirements}
            onChange={event => setRequirements(event.target.value)}
            placeholder="例如：附上失败项复核结果"
            required
            readOnly={submitted}
          />
        )}
      </div>

      <div className="review-question-pagination">
        <span className="review-question-step">第 {step} / 2 题</span>
        <div className="review-question-controls">
          <button type="button" className="review-conversation-button" disabled={step === 1} onClick={() => setView({ step: 1, direction: 'previous' })}>上一步</button>
          <button type="button" className="review-conversation-button" disabled={step === 2} onClick={() => setView({ step: 2, direction: 'next' })}>下一步</button>
        </div>
      </div>

      <div className="review-question-submit">
        <span role="status" data-submitted={submitted}>{submitted ? '已提交回答' : `已填写 ${answered} / 2`}</span>
        <div className="review-question-controls">
          {submitted && <button type="button" className="review-conversation-button" onClick={reset}>重新填写</button>}
          <button type="submit" className="review-conversation-button" data-primary disabled={answered < 2 || submitted}>提交回答</button>
        </div>
      </div>
    </form>
  );
}

export const conversationCases: ReviewCase[] = [
  { entryId: 79, caseId: 'composer-loader', title: '输入区运行描边', render: ({ reducedMotion }) => <ComposerLoader reducedMotion={reducedMotion} /> },
  { entryId: 98, caseId: 'questionnaire', title: '逐题问答', render: ({ reducedMotion }) => <Questionnaire reducedMotion={reducedMotion} /> },
];
