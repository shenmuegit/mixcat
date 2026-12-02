import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import './work-notice-cases.css';

const announcementStorageKey = 'mixcat.boardui-review.announcement.dismissed';
const announcements = {
  A: {
    id: 'announcement-a',
    title: '工作流待审已更新',
    description: '待回答和待核对现在可以分开查看。返回原筛选后，可继续处理对应的事项。',
    notes: '从工作流待审切换到「待回答」或「待核对」。返回原筛选后，可以继续处理对应的事项。',
  },
  B: {
    id: 'announcement-b',
    title: '项目文档已更新',
    description: '从项目资料可以直接找到发布记录。常用文档保留在原来的目录中。',
    notes: '从项目文档选择「发布记录.md」，即可查看变更内容与对应的验收记录。',
  },
};
type AnnouncementVersion = keyof typeof announcements;

const sidebarViews = [
  {
    id: 'workflow', title: '工作流待审', icon: 'nodes',
    items: [
      { name: '产品验收节点', status: '待回答' },
      { name: '发布记录', status: '待核对' },
    ],
  },
  {
    id: 'documents', title: '项目文档', icon: 'note',
    items: [
      { name: '发布清单.md', status: '项目资料' },
      { name: '发布记录.md', status: '项目资料' },
    ],
  },
] as const;

function readDismissedAnnouncements(): string[] {
  try {
    const stored = window.localStorage.getItem(announcementStorageKey);
    const ids: unknown = stored && JSON.parse(stored);
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function AnnouncementCase({ reducedMotion }: { reducedMotion: boolean }) {
  const id = useId();
  const [version, setVersion] = useState<AnnouncementVersion>('A');
  const [view, setView] = useState<(typeof sidebarViews)[number]>(sidebarViews[0]);
  const [showNotes, setShowNotes] = useState(false);
  const [dismissedIds, setDismissedIds] = useState(readDismissedAnnouncements);
  const [storageFailed, setStorageFailed] = useState(false);
  const sidebarNav = useRef<HTMLElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const notice = announcements[version];
  const dismissed = dismissedIds.includes(notice.id);
  const previewId = `${id}-preview`;

  useLayoutEffect(() => {
    if (showNotes) previewHeading.current?.focus();
  }, [showNotes]);

  function dismissNotice() {
    const nextIds = [...dismissedIds, notice.id];
    try {
      window.localStorage.setItem(announcementStorageKey, JSON.stringify(nextIds));
      setStorageFailed(false);
    } catch {
      setStorageFailed(true);
    }
    setDismissedIds(nextIds);
    sidebarNav.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus({ preventScroll: true });
  }

  return (
    <div className="review-announcement-case" data-reduced-motion={reducedMotion}>
      <div className="review-announcement-versions" role="group" aria-label="公告版本">
        {(['A', 'B'] as const).map(option => (
          <button
            key={option}
            type="button"
            aria-pressed={version === option}
            onClick={() => {
              if (version === option) return;
              setVersion(option);
              setShowNotes(false);
            }}
          >
            公告 {option}
          </button>
        ))}
      </div>
      <div className="review-announcement-frame">
        <aside className="review-announcement-sidebar" aria-label="项目上下文栏">
          <strong className="review-announcement-project">发布项目</strong>
          <nav aria-label="项目导航" ref={sidebarNav}>
            {sidebarViews.map(option => (
              <button
                key={option.id}
                type="button"
                aria-current={view.id === option.id ? 'page' : undefined}
                onClick={() => { setView(option); setShowNotes(false); }}
              >
                <Icon name={option.icon} size={16} />
                {option.title}
              </button>
            ))}
          </nav>
          <div className="review-announcement-slot">
            <article
              key={notice.id}
              className="review-announcement-card"
              aria-labelledby={`${id}-notice`}
              aria-hidden={dismissed || undefined}
              inert={dismissed}
              data-dismissed={dismissed}
            >
              <h2 id={`${id}-notice`}><Icon name="feed" size={16} />{notice.title}</h2>
              <button className="review-announcement-dismiss" type="button" aria-label="关闭此公告" onClick={dismissNotice}>
                <Icon name="close" size={14} />
              </button>
              <p>{notice.description}</p>
              <button
                className="review-button"
                type="button"
                aria-controls={previewId}
                onClick={() => {
                  if (showNotes) previewHeading.current?.focus();
                  else setShowNotes(true);
                }}
              >
                查看版本说明
              </button>
            </article>
            <p className="review-announcement-dismissed" role="status">
              {dismissed && `公告 ${version} 已关闭。${storageFailed ? '当前环境无法保存关闭状态。' : ''}`}
            </p>
          </div>
        </aside>
        <section id={previewId} className="review-announcement-preview" aria-labelledby={`${id}-preview-heading`}>
          <h2 id={`${id}-preview-heading`} ref={previewHeading} tabIndex={-1}>
            {showNotes ? `版本说明 · 公告 ${version}` : view.title}
          </h2>
          {showNotes ? <p>{notice.notes}</p> : (
            <ul>
              {view.items.map(item => <li key={item.name}><span>{item.name}</span><span>{item.status}</span></li>)}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

const reminderSeverities = {
  critical: { rank: 0, label: '严重', icon: 'alert' },
  high: { rank: 1, label: '优先', icon: 'bolt' },
  normal: { rank: 2, label: '一般', icon: 'note' },
} as const;

type Reminder = {
  id: string;
  title: string;
  object: string;
  impact: string;
  severity: keyof typeof reminderSeverities;
  time: string;
  status: 'current' | 'handled';
  sourceId: string;
};
type OpenReminderSource = { access: 'available'; title: string; location: string; content: string };
type ReminderSource = OpenReminderSource | { access: 'restricted' };

const reminderSources = new Map<string, ReminderSource>([
  ['release-checklist', {
    access: 'available', title: '发布清单.md', location: '项目文档 / 发布资料',
    content: '上次保存失败时文件正在被占用。关闭占用文件的应用后，请回到文档重试。',
  }],
  ['acceptance-node', {
    access: 'available', title: '验收节点', location: '工作流 / 发布流程 / 验收节点',
    content: '待回答：本次验收范围是否包含历史版本迁移？确认后，发布检查节点可以继续执行。',
  }],
  ['budget-review', { access: 'restricted' }],
  ['release-log', {
    access: 'available', title: '发布记录', location: '工作流 / 发布流程 / 发布检查节点',
    content: '待核对：发布说明与本次交付记录是否一致。',
  }],
]);

const reminders: Reminder[] = [
  {
    id: 'awaiting-answer', title: '待回答', object: '发布流程 · 验收节点',
    impact: '等待确认验收范围，后续节点尚未启动。', severity: 'high',
    time: '2026-11-24T10:45:00+08:00', status: 'current', sourceId: 'acceptance-node',
  },
  {
    id: 'handled', title: '历史已处理', object: '发布记录',
    impact: '上一轮发布记录已核对。', severity: 'critical',
    time: '2026-11-24T11:45:00+08:00', status: 'handled', sourceId: 'release-log',
  },
  {
    id: 'missing-source', title: '采集节点异常', object: '周报采集 · 数据校验',
    impact: '本次采集在校验时中断。', severity: 'critical',
    time: '2026-11-24T09:08:00+08:00', status: 'current', sourceId: 'removed-validation-node',
  },
  {
    id: 'awaiting-review', title: '待核对', object: '发布记录',
    impact: '核对发布说明后可以完成本轮检查。', severity: 'normal',
    time: '2026-11-24T11:20:00+08:00', status: 'current', sourceId: 'release-log',
  },
  {
    id: 'save-failure', title: '文档保存失败', object: '发布清单.md',
    impact: '文件被其他应用占用，需要重试保存。', severity: 'critical',
    time: '2026-11-24T09:42:00+08:00', status: 'current', sourceId: 'release-checklist',
  },
  {
    id: 'restricted-source', title: '复核权限待确认', object: '预算核对 · 财务复核',
    impact: '需要负责人确认复核权限。', severity: 'high',
    time: '2026-11-24T10:22:00+08:00', status: 'current', sourceId: 'budget-review',
  },
];

const currentReminders = reminders.filter(reminder => reminder.status === 'current').sort((left, right) =>
  reminderSeverities[left.severity].rank - reminderSeverities[right.severity].rank || Date.parse(right.time) - Date.parse(left.time),
);
const formatReminderTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function canScrollFurther(list: HTMLUListElement) {
  return list.scrollHeight - list.clientHeight - list.scrollTop > 1;
}

function ImportantAlertsCase({ reducedMotion }: { reducedMotion: boolean }) {
  const id = useId();
  const scrollList = useRef<HTMLUListElement>(null);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  const toRestore = useRef<number | null>(null);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const [rowFeedback, setRowFeedback] = useState<Partial<Record<string, string>>>({});
  const [openSource, setOpenSource] = useState<OpenReminderSource | null>(null);

  useLayoutEffect(() => {
    const list = scrollList.current;
    if (!list) return;
    if (toRestore.current !== null) {
      list.scrollTop = toRestore.current;
      toRestore.current = null;
    }
    setCanScrollDown(canScrollFurther(list));
  }, [rowFeedback]);

  useEffect(() => {
    const list = scrollList.current;
    if (!list) return;
    const observer = new ResizeObserver(() => setCanScrollDown(canScrollFurther(list)));
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (openSource) sourceHeading.current?.focus();
  }, [openSource]);

  function openReminder(reminder: Reminder) {
    const source = reminderSources.get(reminder.sourceId);
    if (source?.access === 'available') {
      if (source === openSource) sourceHeading.current?.focus();
      else setOpenSource(source);
      return;
    }
    toRestore.current = scrollList.current?.scrollTop ?? null;
    const reason = source ? '没有查看此原位置的权限。' : '无法定位原位置，相关节点已移除。';
    setRowFeedback(current => ({ ...current, [reminder.id]: reason }));
  }

  return (
    <section className="review-important-alerts" data-reduced-motion={reducedMotion} aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>重要提醒</h2>
      <div className="review-important-alerts-scroll" data-scroll-remains={canScrollDown}>
        <ul
          aria-label="当前重要提醒"
          tabIndex={0}
          ref={scrollList}
          onScroll={event => setCanScrollDown(canScrollFurther(event.currentTarget))}
        >
          {currentReminders.map(reminder => {
            const severity = reminderSeverities[reminder.severity];
            const titleId = `${id}-${reminder.id}-title`;
            const feedbackId = `${id}-${reminder.id}-feedback`;
            const feedback = rowFeedback[reminder.id];
            return (
              <li key={reminder.id} data-severity={reminder.severity} aria-labelledby={titleId}>
                <span className="review-important-alerts-icon"><Icon name={severity.icon} size={18} /></span>
                <div className="review-important-alerts-content">
                  <h3 id={titleId}>{reminder.title}</h3>
                  <p><span className="review-important-alerts-severity">{severity.label}</span>{reminder.object}</p>
                  <p>{reminder.impact}</p>
                  {reminderSources.get(reminder.sourceId)?.access !== 'available' && (
                    <p id={feedbackId} className="review-important-alerts-feedback" role="status">{feedback}</p>
                  )}
                </div>
                <div className="review-important-alerts-action">
                  <time dateTime={reminder.time}>{formatReminderTime.format(new Date(reminder.time))}</time>
                  <button
                    type="button"
                    className="review-button"
                    aria-describedby={feedback ? `${titleId} ${feedbackId}` : titleId}
                    onClick={() => openReminder(reminder)}
                  >
                    打开原位置
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      {openSource && (
        <section className="review-important-alerts-source" aria-labelledby={`${id}-source`}>
          <h3 id={`${id}-source`} ref={sourceHeading} tabIndex={-1}>{openSource.title}</h3>
          <p className="review-important-alerts-location">{openSource.location}</p>
          <p>{openSource.content}</p>
        </section>
      )}
    </section>
  );
}

export const workNoticeCases: ReviewCase[] = [
  {
    entryId: 68,
    caseId: 'announcement',
    title: '侧栏公告',
    render: ({ reducedMotion }) => <AnnouncementCase reducedMotion={reducedMotion} />,
  },
  {
    entryId: 89,
    caseId: 'important-alerts-card',
    title: '工作提醒',
    render: ({ reducedMotion }) => <ImportantAlertsCase reducedMotion={reducedMotion} />,
  },
];
