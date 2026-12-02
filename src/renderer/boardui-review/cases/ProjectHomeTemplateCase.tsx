import { useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { Dialog } from '../../Dialog';
import { Icon } from '../../Icon';

type ProjectItem = { id: string; title: string };
type SampleProject = {
  id: string;
  name: string;
  path: string;
  updated: string;
  reviews: readonly ProjectItem[] | null;
  issues: readonly ProjectItem[] | null;
};

const initialProjects: readonly SampleProject[] = [
  {
    id: 'PRJ-122-01', name: '松湖图像', path: '样例项目/松湖图像', updated: '2026-12-02T15:10:00+08:00',
    reviews: [
      { id: 'REV-122-018', title: '确认两个光照版本的交付范围' },
      { id: 'REV-122-023', title: '核对已选封面与来源记录' },
    ],
    issues: [{ id: 'ISS-122-008', title: '补全横幅图的导出尺寸' }],
  },
  {
    id: 'PRJ-122-02', name: '发布检查', path: '样例项目/发布检查', updated: '2026-12-01T17:40:00+08:00',
    reviews: [],
    issues: [{ id: 'ISS-122-011', title: '检查项目的版本标注' }],
  },
  {
    id: 'PRJ-122-03', name: '访谈资料', path: '样例项目/访谈资料/东区专题与访谈材料整理', updated: '2026-11-30T13:20:00+08:00',
    reviews: null,
    issues: [],
  },
];

const metrics = [
  { key: 'reviews', title: '待人工核对', action: '查看待人工核对' },
  { key: 'issues', title: '未结束 Issue', action: '查看 Issue' },
] as const;

type Metric = (typeof metrics)[number];
type HomeDialog = { type: 'new' } | { type: 'project'; project: SampleProject } |
  { type: 'metric'; metric: Metric; project?: SampleProject };

function timeLabel(value: string) {
  return `${value.slice(5, 7)} 月 ${value.slice(8, 10)} 日 ${value.slice(11, 16)}`;
}

function ProjectEntry({ project }: { project: SampleProject }) {
  return <>
    <strong>{project.name}</strong>
    <span className="project-template-path" title={project.path}>{project.path}</span>
    <time dateTime={project.updated}>{timeLabel(project.updated)}</time>
  </>;
}

function MetricItems({ projects, metric }: { projects: readonly SampleProject[]; metric: Metric }) {
  const entries = projects.flatMap(project => project[metric.key]?.map(item => ({ item, project })) ?? []);
  return <>
    <p className="project-template-note">{projects.length} 个已知项目 · {entries.length} 条{metric.title}</p>
    {entries.length ? <ul className="project-template-detail-items">
      {entries.map(({ item, project }) => <li key={item.id}>
        <strong>{item.title}</strong><small>{project.name} · {item.id}</small>
      </li>)}
    </ul> : <p>这个范围内没有{metric.title}。</p>}
  </>;
}

export function ProjectHomeTemplateCase() {
  const [projects, setProjects] = useState(initialProjects);
  const [emptyProjects, setEmptyProjects] = useState<readonly SampleProject[]>([]);
  const [showEmpty, setShowEmpty] = useState(false);
  const [dialog, setDialog] = useState<HomeDialog | null>(null);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState(false);
  const [notice, setNotice] = useState('');
  const activeProjects = showEmpty ? emptyProjects : projects;
  const opener = useRef<HTMLButtonElement>(null);
  const detailHeading = useRef<HTMLSpanElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const nextProject = useRef(initialProjects.length + 1);
  const detailTitle = dialog?.type === 'project' ? dialog.project.name : dialog?.type === 'metric' ? dialog.metric.title : '';

  function open(event: MouseEvent<HTMLButtonElement>, next: HomeDialog) {
    opener.current = event.currentTarget;
    setNameError(false);
    setName('');
    setDialog(next);
  }
  function close() {
    setDialog(null);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const projectName = name.trim();
    if (!projectName || activeProjects.some(project => project.name === projectName)) {
      setNameError(true);
      nameInput.current?.focus();
      return;
    }
    const project: SampleProject = {
      id: `PRJ-122-${String(nextProject.current++).padStart(2, '0')}`,
      name: projectName,
      path: `样例项目/${projectName}`,
      updated: '2026-12-02T15:25:00+08:00',
      reviews: [],
      issues: [],
    };
    const update = (current: readonly SampleProject[]) => [project, ...current];
    if (showEmpty) setEmptyProjects(update);
    else setProjects(update);
    setNotice(`已创建「${projectName}」`);
    close();
  }

  return <div className="project-home-template">
    <div className="workspace-template-scenario" role="group" aria-label="首页样例">
      <button type="button" className="review-button" aria-pressed={!showEmpty}
        onClick={() => { setShowEmpty(false); setNotice(''); }}>有项目</button>
      <button type="button" className="review-button" aria-pressed={showEmpty}
        onClick={() => { setShowEmpty(true); setNotice(''); }}>空首页</button>
    </div>
    <section aria-labelledby="project-template-recent" className="project-template-recent">
      <header className="workspace-template-section-head">
        <h2 id="project-template-recent">{activeProjects.length ? '继续最近项目' : '尚无项目'}</h2>
        <button type="button" className="review-button workspace-template-primary" onClick={event => open(event, { type: 'new' })}>
          <Icon name="plus" size={16} />新建项目
        </button>
      </header>
      {notice && <p className="project-template-notice" role="status">{notice}</p>}
      {activeProjects.length > 0 && <ul className="project-template-recent-grid">
        {activeProjects.slice(0, 3).map(project => <li key={project.id} className="project-template-recent-card">
          <ProjectEntry project={project} />
          <button type="button" className="review-button" aria-label={`继续项目 ${project.name}`}
            onClick={event => open(event, { type: 'project', project })}>继续项目<Icon name="chevron" size={14} /></button>
        </li>)}
      </ul>}
    </section>
    {activeProjects.length > 0 && <>
      <section aria-label="项目待办" className="project-template-metrics">
        {metrics.map(metric => {
          const known = activeProjects.filter(project => project[metric.key] !== null);
          const unknown = activeProjects.filter(project => project[metric.key] === null);
          const count = known.reduce((total, project) => total + (project[metric.key]?.length ?? 0), 0);
          return <article key={metric.key} className="project-template-metric" aria-label={metric.title}>
            <h3>{metric.title}</h3>
            {known.length > 0 ? <button type="button" className="review-button project-template-metric-action"
              aria-label={`${metric.action} · ${count} 条`} aria-haspopup="dialog"
              onClick={event => open(event, { type: 'metric', metric })}>
              <span className="project-template-metric-reading">
                <strong>{count}</strong><span>条 · {known.length} 个已知项目</span>
              </span>
              <span className="project-template-metric-link">{metric.action}<Icon name="chevron" size={14} /></span>
            </button> : <p className="project-template-metric-reading"><span>读数未提供</span></p>}
            {unknown.map(project => <div className="project-template-unknown" key={project.id}>
              <span>{project.name} · 读数未提供</span>
              <button type="button" className="review-button" aria-label={`打开项目 ${project.name}`}
                onClick={event => open(event, { type: 'project', project })}>打开项目</button>
            </div>)}
          </article>;
        })}
      </section>
      <section aria-labelledby="project-template-all" className="project-template-all">
        <h2 id="project-template-all">完整项目列表</h2>
        <ul className="project-template-all-list">
          {activeProjects.map(project => <li key={project.id}>
            <button type="button" aria-label={`继续项目 ${project.name}`} onClick={event => open(event, { type: 'project', project })}>
              <ProjectEntry project={project} />
              <Icon name="chevron" size={15} />
            </button>
          </li>)}
        </ul>
      </section>
    </>}
    {dialog?.type === 'new' && <Dialog title="新建项目" className="workspace-template-dialog project-template-dialog"
      initialFocus={nameInput} onClose={close}>
      <form className="project-template-form" onSubmit={create}>
        <label>项目名称<input ref={nameInput} value={name} maxLength={80} required
          onChange={event => { setName(event.target.value); setNameError(false); }} /></label>
        {nameError && <p role="alert" className="workspace-template-error">项目名称为空或已存在。</p>}
        <div className="workspace-template-dialog-actions">
          <button type="button" className="review-button" onClick={close}>取消</button>
          <button type="submit" className="review-button workspace-template-primary">创建项目</button>
        </div>
      </form>
    </Dialog>}
    {dialog && dialog.type !== 'new' && <Dialog className="workspace-template-dialog project-template-dialog"
      title={detailTitle} titleContent={<span tabIndex={-1} ref={detailHeading}>{detailTitle}</span>}
      onClose={close} initialFocus={detailHeading}>
      <div className="project-template-detail">
        {dialog.type === 'metric' ? <>
          <MetricItems metric={dialog.metric}
            projects={dialog.project ? [dialog.project] : activeProjects.filter(project => project[dialog.metric.key] !== null)} />
          {dialog.project && <div className="workspace-template-dialog-actions">
            <button type="button" className="review-button" onClick={() => {
              if (!dialog.project) return;
              detailHeading.current?.focus({ preventScroll: true });
              setDialog({ type: 'project', project: dialog.project });
            }}>返回项目</button>
          </div>}
        </>
          : <>
            <dl className="project-template-project-fields">
              <div><dt>项目编号</dt><dd>{dialog.project.id}</dd></div>
              <div><dt>目录</dt><dd>{dialog.project.path}</dd></div>
              <div><dt>最近更新（UTC+08:00）</dt><dd><time dateTime={dialog.project.updated}>{timeLabel(dialog.project.updated)}</time></dd></div>
            </dl>
            <ul className="project-template-project-tasks">
              {metrics.map(metric => {
                const items = dialog.project[metric.key];
                return <li key={metric.key}><span>{metric.title} · {items ? `${items.length} 条` : '读数未提供'}</span>
                  {items && <button type="button" className="review-button" onClick={() => {
                    detailHeading.current?.focus({ preventScroll: true });
                    setDialog({ type: 'metric', metric, project: dialog.project });
                  }}>
                    {metric.action}
                  </button>}
                </li>;
              })}
            </ul>
          </>}
      </div>
    </Dialog>}
  </div>;
}
