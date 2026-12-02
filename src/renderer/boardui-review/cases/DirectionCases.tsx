import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import './direction-cases.css';

const workspaceTabs = [
  { id: 'overview', label: '概览', description: '核对交付材料，按工作流从资料整理交接到交付核对。' },
  { id: 'conversation', label: '节点会话', description: '资料整理已汇总本次交付说明。' },
  { id: 'handoff', label: '任务流转', description: 'A 发起交接，交付核对节点 B 接收。' },
  { id: 'runs', label: '运行记录', description: '最近一次整理已完成，交付说明已生成。' },
  { id: 'review', label: '人工核对', description: '交付核对将检查说明中的发布范围。' },
  { id: 'attachments', label: '成果附件', description: '本次交接包含一份发布说明。' },
  { id: 'materials', label: '项目资料', description: '发布说明保存在样例项目目录。' },
  { id: 'activity', label: '活动档案', description: '资料整理节点已生成并登记本次交付说明。' },
];

const directionOptions = [
  { value: 'ltr', label: '从左到右' },
  { value: 'rtl', label: '从右到左' },
] as const;
const samplePath = 'C:\\Projects\\交付核对\\release notes.md';
const sampleCode = 'handoff({ from: "A", to: "B" });';
const playbackTime = 560;

function revealTab(rail: HTMLDivElement, tab: HTMLButtonElement) {
  const left = rail.getBoundingClientRect().left + rail.clientLeft;
  const right = left + rail.clientWidth;
  const target = tab.getBoundingClientRect();
  if (target.left < left) rail.scrollBy({ left: target.left - left, behavior: 'instant' });
  else if (target.right > right) rail.scrollBy({ left: target.right - right, behavior: 'instant' });
}

function DirectionReview({ reducedMotion }: { reducedMotion: boolean }) {
  const id = useId();
  const [readingDirection, setReadingDirection] = useState<'ltr' | 'rtl'>('ltr');
  const [activeTab, setActiveTab] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [playback, setPlayback] = useState<'ready' | 'playing' | 'received'>('ready');
  const rail = useRef<HTMLDivElement>(null);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const detailsTrigger = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const detailsDismiss = useRef<HTMLButtonElement>(null);
  const detailsId = id + '-details';
  const sidebarId = id + '-sidebar';
  const sidebarAction = sidebarOpen ? '收起侧栏' : '展开侧栏';

  useLayoutEffect(() => {
    const currentTab = tabs.current[activeTab];
    if (rail.current && currentTab) revealTab(rail.current, currentTab);
  }, [activeTab, readingDirection, sidebarOpen]);

  useLayoutEffect(() => {
    if (detailsOpen) detailsDismiss.current?.focus({ preventScroll: true });
  }, [detailsOpen]);

  useEffect(() => {
    if (playback !== 'playing') return;
    if (reducedMotion) {
      setPlayback('received');
      return;
    }
    const timer = window.setTimeout(() => setPlayback('received'), playbackTime);
    return () => window.clearTimeout(timer);
  }, [playback, reducedMotion]);

  function focusTab(index: number) {
    setActiveTab(index);
    const target = tabs.current[index];
    target?.focus({ preventScroll: true });
    if (rail.current && target) revealTab(rail.current, target);
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = workspaceTabs.length - 1; break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const step = (event.key === 'ArrowRight' ? 1 : -1) * (readingDirection === 'rtl' ? -1 : 1);
        next = (index + step + workspaceTabs.length) % workspaceTabs.length;
        break;
      }
      default: return;
    }
    event.preventDefault();
    focusTab(next);
  }

  function dismissDetails() {
    details.current?.hidePopover();
    detailsTrigger.current?.focus({ preventScroll: true });
  }

  return <section className="review-direction-case" aria-label="双向工作区样例" data-reduced-motion={reducedMotion}>
    <div className="review-direction-control" role="group" aria-label="样例阅读方向">
      {directionOptions.map(option => <label key={option.value}>
        <input type="radio" name={id + '-direction'} checked={readingDirection === option.value}
          onChange={() => setReadingDirection(option.value)} />
        <strong>{option.value.toUpperCase()}</strong> {option.label}
      </label>)}
    </div>

    <div className="review-direction-stage" dir={readingDirection}>
      <header className="review-direction-toolbar">
        <button ref={detailsTrigger} type="button" className="review-button review-direction-button"
          aria-haspopup="dialog" aria-controls={detailsId} aria-expanded={detailsOpen} popoverTarget={detailsId}>
          页签详情 <Icon name="chevronDown" size={14} />
        </button>
        <div ref={details} id={detailsId} popover="auto" role="dialog" aria-labelledby={detailsId + '-title'}
          className="review-direction-popover" dir={readingDirection}
          onToggle={event => setDetailsOpen(event.newState === 'open')}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            dismissDetails();
          }}>
          <h2 id={detailsId + '-title'}>页签详情</h2>
          <p>当前页签 <strong>{workspaceTabs[activeTab].label}</strong></p>
          <button ref={detailsDismiss} type="button" className="review-button" onClick={dismissDetails}>收起详情</button>
        </div>
        <div className="review-direction-toolbar-actions">
          <button type="button" className="review-button review-direction-button review-direction-navigation"
            aria-label="返回概览" onClick={() => focusTab(0)}>
            <Icon name="back" size={16} /> 返回概览
          </button>
          <button type="button" className="review-button review-direction-button review-direction-navigation"
            aria-controls={sidebarId} aria-expanded={sidebarOpen} aria-label={sidebarAction}
            onClick={() => setSidebarOpen(open => !open)}>
            <Icon name="panel" size={16} /> {sidebarAction}
          </button>
        </div>
      </header>

      <div className="review-direction-workspace" data-sidebar-open={sidebarOpen}>
        <div className="review-direction-main">
          <div className="review-direction-tabs" ref={rail} role="tablist" aria-label="工作区页签"
            aria-describedby={id + '-tab-instruction'}>
            {workspaceTabs.map((tab, index) => <button key={tab.id}
              ref={element => { tabs.current[index] = element; }}
              type="button" role="tab" id={id + '-tab-' + tab.id} aria-controls={id + '-panel-' + tab.id}
              aria-selected={index === activeTab} tabIndex={index === activeTab ? 0 : -1}
              onClick={() => focusTab(index)} onKeyDown={event => moveTab(event, index)}>
              {tab.label}
            </button>)}
          </div>

          <div className="review-direction-content">
            <p className="review-direction-instruction" id={id + '-tab-instruction'}>
              <bdi>← / →</bdi> 按屏幕方向切换，<bdi>Home / End</bdi> 跳到首末页签。
            </p>
            {workspaceTabs.map((tab, index) => <div key={tab.id} role="tabpanel"
              id={id + '-panel-' + tab.id} aria-labelledby={id + '-tab-' + tab.id}
              tabIndex={0} hidden={index !== activeTab}>{tab.description}</div>)}

            <section className="review-direction-flow" aria-label="任务连线" data-playback={playback}>
              <div className="review-direction-flow-heading">
                <h2>任务连线</h2>
                <button type="button" className="review-button review-direction-button" aria-label="播放交接"
                  disabled={playback === 'playing'} onClick={() => setPlayback(reducedMotion ? 'received' : 'playing')}>
                  <Icon name="play" size={16} /> 播放交接
                </button>
              </div>
              <div className="review-direction-flow-nodes" dir="ltr" role="img" aria-label="由 A 发起，B 接收">
                <span><strong>A</strong> 资料整理</span>
                <Icon name="arrow" size={19} />
                <span><strong>B</strong> 交付核对</span>
              </div>
              <p className="review-direction-playback" role="status">
                {playback === 'received' ? 'B 已接收' : playback === 'playing' ? '正在交接' : '等待播放'}
              </p>
            </section>

            <dl className="review-direction-artifacts">
              <div><dt>文件路径</dt><dd><code dir="ltr">{samplePath}</code></dd></div>
              <div><dt>代码片段</dt><dd><code dir="ltr">{sampleCode}</code></dd></div>
            </dl>
          </div>
        </div>
        <aside id={sidebarId} className="review-direction-sidebar" hidden={!sidebarOpen} aria-label="项目侧栏">
          <h2>交付核对</h2>
          <ul>
            <li><Icon name="nodes" size={15} /> 2 个协作节点</li>
            <li><Icon name="folder" size={15} /> 1 份发布说明</li>
          </ul>
        </aside>
      </div>
    </div>
  </section>;
}

const cases = [
  { entryId: 2, caseId: 'direction', title: '文字与界面方向' },
  { entryId: 3, caseId: 'scroll-direction', title: '横向滚动方向' },
  { entryId: 4, caseId: 'directional-icon', title: '可镜像方向图标' },
];

export const directionCases: ReviewCase[] = cases.map(entry => ({
  ...entry, render: ({ reducedMotion }) => <DirectionReview reducedMotion={reducedMotion} />,
}));
