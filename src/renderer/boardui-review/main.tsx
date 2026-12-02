import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Icon, MixcatMark } from '../Icon';
import '../theme.css';
import '../ImageAttachmentPreview.css';
import './review.css';
import '../AccountAccessCard.css';
import '../NodeAvatar.css';
import '../CopyNoticeStack.css';
import { reviewEntryAtHash, reviewHref, searchReviewCatalog, type ReviewEntry } from './catalog';
import { usageCases } from './cases/UsageCases';
import { settingsCases } from './cases/SettingsCases';
import { conversationCases } from './cases/ConversationCases';
import { runtimeReplayCase } from './cases/RuntimeReplay';
import { attachmentGalleryCase } from './cases/AttachmentGalleryCase';
import { dataGridCase } from './cases/DataGridCase';
import { workNoticeCases } from './cases/WorkNoticeCases';
import { dateCases } from './cases/DateCases';
import { numberTimeCases } from './cases/NumberTimeCases';
import { meetingSchedulerCase } from './cases/MeetingSchedulerCase';
import { activityCalendarCase } from './cases/ActivityCalendarCase';
import { metricCardCases } from './cases/MetricCardCases';
import { metricTrendCases } from './cases/MetricTrendCases';
import { metricMatrixCases } from './cases/MetricMatrixCases';
import { radarQuotaCases } from './cases/RadarQuotaCases';
import { accountAccessCase } from './cases/AccountAccessCase';
import { flowMetricCases } from './cases/FlowMetricCases';
import { activityMetricCases } from './cases/ActivityMetricCases';
import { nodeIdentityCase } from './cases/NodeIdentityCase';
import { conversationTemplateCases } from './cases/ConversationTemplateCases';
import { issueBoardCases } from './cases/IssueBoardCases';
import { projectAndImageTemplateCases } from './cases/ProjectAndImageTemplateCases';
import { copyFeedbackCase } from './cases/CopyFeedbackCase';
import { colorPickerCase } from './cases/ColorPickerCase';
import { otpInputCase } from './cases/OtpInputCase';
import { operationsTemplateCases } from './cases/OperationsTemplateCases';
import { nodeRosterCases } from './cases/NodeRosterCases';
import { nodeProfileCases } from './cases/NodeProfileCases';
import { countCases } from './cases/CountCases';
import { directionCases } from './cases/DirectionCases';
import type { ReviewTheme } from './types';

declare const REVIEW_ENTRIES: readonly ReviewEntry[];

const cases = new Map([...usageCases, ...settingsCases, ...conversationCases, ...workNoticeCases,
  ...dateCases, ...numberTimeCases, meetingSchedulerCase, activityCalendarCase,
  ...metricCardCases, ...metricTrendCases, ...metricMatrixCases, ...radarQuotaCases, ...flowMetricCases, ...activityMetricCases,
  accountAccessCase, nodeIdentityCase, ...conversationTemplateCases, ...issueBoardCases, ...projectAndImageTemplateCases,
  runtimeReplayCase, attachmentGalleryCase, dataGridCase, copyFeedbackCase, colorPickerCase, otpInputCase,
  ...operationsTemplateCases, ...nodeRosterCases, ...nodeProfileCases, ...directionCases, ...countCases]
  .filter(sample => REVIEW_ENTRIES.some(entry => entry.id === sample.entryId && entry.slug === sample.caseId))
  .map(sample => [sample.entryId, sample]));
const themes = [['dark', '深色'], ['light', '浅色'], ['violet', '紫色']] as const;
const themeKey = 'mixcat.boardui-review.theme';
const motionQuery = '(prefers-reduced-motion: reduce)';
const defaultEntry = REVIEW_ENTRIES.find(entry => cases.has(entry.id))!;
const defaultHash = reviewHref(defaultEntry);

function readTheme(): ReviewTheme {
  const stored = localStorage.getItem(themeKey);
  return themes.find(([theme]) => theme === stored)?.[0] ?? 'dark';
}

function ReviewWindow() {
  const [theme, setTheme] = useState(readTheme);
  const [respectPreview, setRespectPreview] = useState(false);
  const [systemReduced, setSystemReduced] = useState(() => matchMedia(motionQuery).matches);
  const [query, setQuery] = useState('');
  const [onlyExamples, setOnlyExamples] = useState(false);
  const [hash, setHash] = useState(() => location.hash || defaultHash);
  const main = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reducedMotion = respectPreview || systemReduced;

  useEffect(() => {
    const sync = () => setHash(location.hash || defaultHash);
    window.addEventListener('hashchange', sync);
    if (!location.hash) location.replace(defaultHash);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  useEffect(() => {
    const media = matchMedia(motionQuery);
    const sync = () => setSystemReduced(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(themeKey, theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.dataset.reducedMotion = String(reducedMotion);
  }, [reducedMotion]);
  useEffect(() => {
    if (main.current) main.current.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, [hash]);

  const filtered = searchReviewCatalog(REVIEW_ENTRIES, query).filter(entry => !onlyExamples || cases.has(entry.id));
  const groups = [...new Set(filtered.map(entry => entry.section))];
  const entry = reviewEntryAtHash(REVIEW_ENTRIES, hash);
  const sample = entry ? cases.get(entry.id) : undefined;

  return <div className="review-window">
    <header className="review-toolbar">
      <div className="review-title-line"><strong><MixcatMark />Mixcat 设计评审</strong><span>本地样例数据</span></div>
      <div className="review-toolbar-controls">
        <label>主题<select aria-label="主题" value={theme} onChange={event => setTheme(event.currentTarget.value as ReviewTheme)}>
          {themes.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label className="review-motion-control"><input type="checkbox" checked={reducedMotion} disabled={systemReduced}
          onChange={event => setRespectPreview(event.currentTarget.checked)} />减少动态</label>
      </div>
    </header>
    <div className="review-layout">
      <aside className="review-directory" aria-label="设计目录">
        <div className="review-directory-controls">
          <div className="review-search"><Icon name="search" size={16} />
            <input type="search" aria-label="搜索设计" placeholder="搜索编号或名称" value={query} onChange={event => setQuery(event.currentTarget.value)} />
          </div>
          <div className="review-directory-filters" role="group" aria-label="样例筛选">
            <button type="button" aria-pressed={!onlyExamples} onClick={() => setOnlyExamples(false)}>全部 <span>{REVIEW_ENTRIES.length}</span></button>
            <button type="button" aria-pressed={onlyExamples} onClick={() => setOnlyExamples(true)}>有样例 <span>{cases.size}</span></button>
          </div>
        </div>
        <nav className="review-catalogue" aria-label="BoardUI 编号">
          {groups.map(group => <section key={group}>
            <h2>{group}</h2>
            {filtered.filter(option => option.section === group).map(option => <a href={reviewHref(option)} key={option.id}
              aria-current={option.id === entry?.id ? 'page' : undefined}>
              <span className="review-catalogue-number">{String(option.id).padStart(3, '0')}</span>
              <span>{option.title}</span>
              {cases.has(option.id) && <span className="review-available-mark" aria-label="有可操作样例" />}
            </a>)}
          </section>)}
          {!filtered.length && <p className="review-empty" role="status">没有匹配的设计。</p>}
        </nav>
      </aside>
      <main className="review-main" ref={main}>
        <div className="review-main-inner">
          {entry && <p className="review-entry-id">{String(entry.id).padStart(3, '0')} · {entry.slug}{entry.technical && ' · 技术验收'}</p>}
          <h1 ref={heading} tabIndex={-1}>{sample?.title ?? entry?.title ?? '无法定位样例'}</h1>
          {sample ? <div className="review-case-content" key={hash}>{sample.render({ theme, reducedMotion })}</div>
            : entry ? <p role="status" className="review-unavailable">此编号的评审样例待实现。</p>
              : <div className="review-unavailable"><p>请在目录中选择一个设计编号。</p><a className="review-button" href={defaultHash}>打开首个样例</a></div>}
        </div>
      </main>
    </div>
  </div>;
}

const mount = document.getElementById('root');
if (!mount) throw new Error('Missing BoardUI review renderer root.');
document.documentElement.dataset.theme = readTheme();
createRoot(mount).render(<ReviewWindow />);
