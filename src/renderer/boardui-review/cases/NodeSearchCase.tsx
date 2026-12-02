import { useLayoutEffect, useRef, useState } from 'react';
import { readWebSearch, recordError } from '../../ConversationProcess';
import { Icon } from '../../Icon';
import { NodeAvatar } from '../../NodeAvatar';
import type { ReviewCase } from '../types';

const author = { name: '交付核对', id: 'NODE-091-01' };
const query = readWebSearch({ type: 'webSearch', action: { type: 'search', query: '发布前交付核对清单' } }, []);
const opens = [
  { id: 'SEARCH-091-02', time: '10:42:04', url: 'https://guides.example/release-checklist' },
  { id: 'SEARCH-091-03', time: '10:42:06', url: 'https://reference.example/handoff' },
].flatMap(({ url, ...event }) => {
  const readout = readWebSearch({ type: 'webSearch', action: { type: 'openPage', url } }, []);
  return readout?.sources.map(source => ({ ...event, ...source, action: readout.action })) ?? [];
});
const failure = recordError({ message: '来源响应超时' });

function NodeSearch({ reducedMotion }: { reducedMotion: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [replay, setReplay] = useState(0);
  const rows = useRef<HTMLUListElement>(null);

  useLayoutEffect(() => {
    if (!replay || reducedMotion) return;
    const items = rows.current?.querySelectorAll<HTMLElement>('.node-search-eventline, .node-search-stem');
    const animations = Array.from(items ?? [], element => element.animate(
      element.classList.contains('node-search-stem')
        ? [{ transform: 'scaleY(0)' }, { transform: 'scaleY(1)' }]
        : [{ opacity: 0 }, { opacity: 1 }],
      { duration: 160, easing: 'ease-out' },
    ));
    return () => animations.forEach(animation => animation.cancel());
  }, [replay, reducedMotion]);

  return <section className="node-search" aria-label="同轮会话检索">
    <div className="node-search-heading">
      <div className="node-search-author"><NodeAvatar name={author.name} nodeId={author.id} />{author.name}</div>
      <button type="button" aria-label="重放本轮" className="node-profile-button" onClick={() => {
        setSelected(undefined);
        setExpanded(true);
        setReplay(previous => previous + 1);
      }}><Icon name="reset" size={14} />重放本轮</button>
    </div>
    <p className="node-search-request">发布前需要核对哪些交付材料？</p>
    <details className="node-search-trace" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <Icon name="search" size={16} />
        <strong>检索记录</strong>
        <span>{expanded ? '收起检索记录' : '展开检索记录'}</span>
        <Icon name="chevronDown" size={14} />
      </summary>
      <div className="node-search-content">
        <ul ref={rows} className="node-search-events" aria-label="检索事件">
          {query && <li data-event="SEARCH-091-01">
            <div className="node-search-eventline">
              <span className="node-search-symbol"><Icon name="search" size={13} /></span>
              <div><div className="node-search-meta"><span>{query.action}</span><time dateTime="10:42:02">10:42:02</time></div>
                <div>{query.queries.join(' · ')}</div></div>
            </div>
            <ul className="node-search-sources" aria-label="检索来源">
              <li className="node-search-stem" aria-hidden="true" />
              {opens.map(source => <li key={source.id} data-event={source.id}>
                <div className="node-search-eventline">
                  <span className="node-search-site" aria-hidden="true">{source.address[0].toUpperCase()}</span>
                  <div className="node-search-address"><div className="node-search-meta"><span>{source.action}</span><time dateTime={source.time}>{source.time}</time></div>
                    <div>{source.address}</div></div>
                  <button type="button" className="node-profile-button node-search-source-button" data-source={source.url}
                    aria-label={`查看来源预览 ${source.address}`} title={source.url} aria-expanded={selected === source.url}
                    aria-controls={source.id} onClick={() => setSelected(current => current === source.url ? undefined : source.url)}>
                    查看来源预览<Icon name="arrow" size={13} />
                  </button>
                </div>
                <output className="node-search-preview" id={source.id} hidden={selected !== source.url}>
                  <span>来源预览</span> <span>{source.url}</span>
                </output>
              </li>)}
            </ul>
          </li>}
          {failure && <li data-event="SEARCH-091-04" className="node-search-failure">
            <div className="node-search-eventline">
              <span className="node-search-symbol"><Icon name="alert" size={14} /></span>
              <div><div className="node-search-meta"><span>读取失败</span><time dateTime="10:42:09">10:42:09</time></div><div>{failure}</div></div>
            </div>
          </li>}
        </ul>
      </div>
    </details>
    <div className="node-search-answer">
      <div className="node-search-author"><NodeAvatar name={author.name} nodeId={author.id} />{author.name}</div>
      <p>请核对交付清单、发布说明和回滚材料，并由负责人确认最终版本。</p>
    </div>
  </section>;
}

export const nodeSearchCase: ReviewCase = {
  entryId: 91, caseId: 'web-search', title: '检索过程记录', render: ({ reducedMotion }) => <NodeSearch reducedMotion={reducedMotion} />,
};
