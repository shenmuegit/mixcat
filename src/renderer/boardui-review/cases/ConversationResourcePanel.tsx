import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../Icon';
import { templateResources } from './conversation-template-data';

type ResourceTab = 'resources' | 'preview';
type TemplateResource = (typeof templateResources)[number];

export function ConversationResourcePanel() {
  const id = useId();
  const [tab, setTab] = useState<ResourceTab>('resources');
  const [resourceId, setResourceId] = useState<TemplateResource['id']>(templateResources[0].id);
  const [edits, setEdits] = useState<Partial<Record<TemplateResource['id'], string>>>({});
  const resource = templateResources.find(item => item.id === resourceId)!;
  const contents = edits[resourceId] ?? resource.contents;
  const tabs = useRef<HTMLDivElement>(null);

  function statusOf(item: TemplateResource) {
    return (edits[item.id] ?? item.contents) === item.contents ? item.state : '样例内已修改';
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>) {
    const next = event.key === 'Home' ? 'resources' : event.key === 'End' ? 'preview' :
      ['ArrowLeft', 'ArrowRight'].includes(event.key) ? tab === 'resources' ? 'preview' : 'resources' : null;
    if (!next) return;
    event.preventDefault();
    setTab(next);
    tabs.current?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus();
  }

  return <>
    <div ref={tabs} className="conversation-template-tabs" role="tablist" aria-label="工作面板页签">
      {([['resources', '资源'], ['preview', '预览']] as const).map(([key, label]) =>
        <button key={key} role="tab" type="button" id={`${id}-${key}`} data-tab={key}
          aria-selected={tab === key} tabIndex={tab === key ? 0 : -1} aria-controls={`${id}-${key}-panel`}
          onClick={() => setTab(key)} onKeyDown={moveTab}>{label}</button>)}
    </div>
    <div id={`${id}-resources-panel`} role="tabpanel" aria-labelledby={`${id}-resources`}
      className="conversation-template-side-body" hidden={tab !== 'resources'}>
      <ul className="conversation-template-resources">
        {templateResources.map(item => <li key={item.id}>
          <button className="conversation-template-resource" type="button" aria-pressed={resourceId === item.id}
            onClick={() => setResourceId(item.id)}>
            <Icon name="note" size={16} />
            <span><strong>{item.title}</strong><small>{item.path}</small><small>{item.id} · {statusOf(item)}</small></span>
          </button>
        </li>)}
      </ul>
      <label className="conversation-template-resource-editor">
        <span>编辑正文</span>
        <textarea rows={6} value={contents} onChange={event => {
          const value = event.currentTarget.value;
          setEdits(current => ({ ...current, [resourceId]: value }));
        }} />
      </label>
    </div>
    <div id={`${id}-preview-panel`} role="tabpanel" aria-labelledby={`${id}-preview`}
      className="conversation-template-side-body" hidden={tab !== 'preview'}>
      <h3>{resource.title}</h3>
      <p className="conversation-template-path">{resource.id} · {statusOf(resource)}</p>
      <pre tabIndex={0} aria-label="只读资源预览">{contents}</pre>
    </div>
  </>;
}
