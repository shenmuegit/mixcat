import { useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Icon } from '../../Icon';
import { NodeAvatar } from '../../NodeAvatar';
import type { ReviewCase } from '../types';
import { templateHandoffs, templateMessages, templateNodes, type TemplateMessage, type TemplateNodeId } from './conversation-template-data';
import { ConversationResourcePanel } from './ConversationResourcePanel';
import './conversation-template-cases.css';

type SideView = 'handoff' | 'history' | 'work';
type Position = { messages: number; editor: number; selection: [number, number] };
type Location = { message: TemplateMessage; origin: TemplateNodeId };

function findNode(id: TemplateNodeId) {
  return templateNodes.find(node => node.id === id)!;
}

function HandoffContext({ nodeId, onLocate }: { nodeId: TemplateNodeId; onLocate(message: TemplateMessage): void }) {
  const handoff = templateHandoffs.find(record => record.to === nodeId)!;
  const from = findNode(handoff.from), to = findNode(handoff.to);
  const source = templateMessages.find(message => message.id === handoff.sourceId)!;
  return <div className="conversation-template-side-body">
    <p className="conversation-template-path">{handoff.id} <span>·</span> <time>{source.time}</time></p>
    <h3>{handoff.title}</h3>
    <dl className="conversation-template-handoff">
      <dt>发送方</dt><dd>{from.name}{from.archived && <small>已归档</small>}</dd>
      <dt>接收方</dt><dd>{to.name}{to.archived && <small>已归档</small>}</dd>
      <dt>源记录</dt><dd><code>{source.id}</code></dd>
    </dl>
    <blockquote>{source.text}</blockquote>
    <button type="button" className="review-button" onClick={() => onLocate(source)}>定位源消息</button>
  </div>;
}

function ProjectHistory({ messages, onLocate }: { messages: readonly TemplateMessage[]; onLocate(message: TemplateMessage): void }) {
  return <div className="conversation-template-side-body">
    <ol className="conversation-template-history">
      {messages.slice().reverse().map(message => {
        const handoff = templateHandoffs.find(record => record.sourceId === message.id);
        const source = findNode(message.nodeId);
        return <li key={message.id}>
          <button className="conversation-template-history-item" type="button" onClick={() => onLocate(message)}>
            <span>{handoff?.title ?? message.text}</span>
            <small>{message.fromUser && '用户 → '}{source.name}{source.archived && ' · 已归档'}
              {handoff && ` → ${findNode(handoff.to).name}`}</small>
            <small>{handoff && `${handoff.id} · `}{message.id} · {message.time}</small>
          </button>
        </li>;
      })}
    </ol>
  </div>;
}

function ConversationWorkspace({ workspace, reducedMotion }: { workspace: 'multi' | 'resources'; reducedMotion: boolean }) {
  const isMulti = workspace === 'multi';
  const sideId = useId(), titleId = useId();
  const minWide = isMulti ? 880 : 1000;
  const [compact, setCompact] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [sideView, setSideView] = useState<SideView>(isMulti ? 'handoff' : 'work');
  const [selectedId, setSelected] = useState<TemplateNodeId>('node-editor');
  const [rovingId, setRoving] = useState<TemplateNodeId>('node-editor');
  const [inputs, setInputs] = useState<Partial<Record<TemplateNodeId, string>>>({});
  const [sent, setSent] = useState<TemplateMessage[]>([]);
  const [switched, setSwitched] = useState(false);
  const [located, setLocated] = useState<Location | null>(null);
  const shell = useRef<HTMLElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const details = useRef<HTMLDialogElement>(null);
  const sideHeading = useRef<HTMLHeadingElement>(null);
  const workTrigger = useRef<HTMLButtonElement>(null);
  const panelTrigger = useRef<HTMLButtonElement>(null);
  const nodeButtons = useRef(new Map<TemplateNodeId, HTMLButtonElement>());
  const positions = useRef(new Map<TemplateNodeId, Position>());
  const composition = useRef(false);
  const insertion = useRef(0);
  const afterSend = useRef(false);
  const node = findNode(selectedId);
  const available = [...templateMessages, ...sent].filter(message => message.nodeId === selectedId);
  const text = inputs[selectedId] ?? '';
  const sideTitle = sideView === 'handoff' ? '交接详情' : sideView === 'history' ? '项目会话历史' : '工作面板';

  useLayoutEffect(() => {
    const element = shell.current!;
    const update = () => setCompact(element.clientWidth < minWide);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [minWide]);

  useLayoutEffect(() => {
    const panel = details.current!;
    if (panel.open && panel.matches(':modal') !== compact) panel.close();
    if (!compact && !panel.open) panel.show();
    if (compact && overlayOpen && !panel.open) {
      panel.showModal();
      sideHeading.current?.focus({ preventScroll: true });
    }
    if (compact && !overlayOpen && panel.open) panel.close();
  }, [compact, overlayOpen]);

  useLayoutEffect(() => {
    const scroll = messages.current;
    if (!scroll) return;
    const saved = positions.current.get(selectedId);
    const target = located && scroll.querySelector<HTMLElement>(`[data-message-id="${located.message.id}"]`);
    if (target) {
      scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12;
      target.focus({ preventScroll: true });
    } else scroll.scrollTop = saved?.messages ?? 0;
    if (saved && editor.current) {
      editor.current.setSelectionRange(...saved.selection);
      editor.current.scrollTop = saved.editor;
    }
  }, [selectedId, located]);

  useLayoutEffect(() => {
    if (!afterSend.current || !messages.current) return;
    afterSend.current = false;
    messages.current.scrollTop = messages.current.scrollHeight;
  }, [sent]);

  function rememberPosition() {
    const input = editor.current;
    positions.current.set(selectedId, {
      messages: messages.current?.scrollTop ?? 0,
      editor: input?.scrollTop ?? 0,
      selection: [input?.selectionStart ?? 0, input?.selectionEnd ?? 0],
    });
  }

  function selectNode(id: TemplateNodeId) {
    if (id === selectedId) return;
    rememberPosition();
    composition.current = false;
    setLocated(null);
    setSelected(id);
    setSwitched(true);
  }

  function moveNodeFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = templateNodes.length - 1;
    const next = {
      ArrowUp: (index + last) % templateNodes.length,
      ArrowLeft: (index + last) % templateNodes.length,
      ArrowDown: (index + 1) % templateNodes.length,
      ArrowRight: (index + 1) % templateNodes.length,
      Home: 0, End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    nodeButtons.current.get(templateNodes[next].id)?.focus();
  }

  function openSide(view: SideView, trigger: HTMLButtonElement) {
    panelTrigger.current = trigger;
    setSideView(view);
    setOverlayOpen(true);
    if (!compact) requestAnimationFrame(() => sideHeading.current?.focus({ preventScroll: true }));
  }

  function closeSide() {
    setOverlayOpen(false);
    if (details.current?.matches(':modal')) {
      details.current.close();
      (panelTrigger.current ?? workTrigger.current)?.focus({ preventScroll: true });
    } else (editor.current ?? workTrigger.current)?.focus({ preventScroll: true });
  }

  function locate(message: TemplateMessage) {
    rememberPosition();
    composition.current = false;
    setLocated({ message, origin: selectedId });
    setRoving(message.nodeId);
    setSelected(message.nodeId);
    setSwitched(true);
    setOverlayOpen(false);
  }

  function returnToConversation() {
    if (!located) return;
    setSelected(located.origin);
    setRoving(located.origin);
    setLocated(null);
    (panelTrigger.current ?? workTrigger.current)?.focus({ preventScroll: true });
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!text.trim() || node.archived || composition.current) return;
    const sequence = ++insertion.current;
    setSent(current => [...current, {
      id: `LOCAL-${String(sequence).padStart(2, '0')}`, nodeId: selectedId,
      fromUser: true, time: '本轮', text,
    }]);
    setInputs(current => ({ ...current, [selectedId]: '' }));
    afterSend.current = true;
    editor.current?.focus({ preventScroll: true });
  }

  function composeKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.shiftKey
      || event.nativeEvent.isComposing || composition.current || event.keyCode === 229) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  return <section ref={shell} className="review-conversation-template" data-workspace={workspace}
    data-compact={compact} data-reduced-motion={reducedMotion} aria-label={isMulti ? '多节点工作区' : '会话与工作面板'}>
    <nav className="conversation-template-nodes" aria-label="节点">
      <div className="conversation-template-project">
        <Icon name="nodes" size={16} />
        <div><strong>产品更新公告</strong><span>节点</span></div>
      </div>
      <ul>
        {templateNodes.map((item, index) => <li key={item.id}>
          <button type="button" data-node-id={item.id} aria-current={item.id === selectedId ? 'true' : undefined}
            tabIndex={item.id === rovingId ? 0 : -1} onClick={() => selectNode(item.id)}
            onFocus={() => setRoving(item.id)} onKeyDown={event => moveNodeFocus(event, index)}
            ref={element => { if (element) nodeButtons.current.set(item.id, element); else nodeButtons.current.delete(item.id); }}>
            <NodeAvatar name={item.name} nodeId={item.id} />
            <span><strong>{item.name}</strong><small>{item.role}{item.archived && ' · 已归档'}</small></span>
          </button>
        </li>)}
      </ul>
    </nav>
    <section className="conversation-template-chat" aria-labelledby={`${titleId}-chat`}>
      <header className="conversation-template-chat-heading">
        <div>
          <h2 id={`${titleId}-chat`}>{node.name}</h2>
          <span>{node.role}{node.archived && ' · 已归档'}</span>
        </div>
        <div className="conversation-template-header-actions">
          {isMulti && <button className="review-button" type="button" aria-controls={sideId}
            aria-expanded={sideView === 'history' && (!compact || overlayOpen)}
            onClick={event => openSide('history', event.currentTarget)}>项目会话历史</button>}
          <button ref={workTrigger} className="review-button" type="button" aria-controls={sideId}
            aria-expanded={sideView === (isMulti ? 'handoff' : 'work') && (!compact || overlayOpen)}
            onClick={event => openSide(isMulti ? 'handoff' : 'work', event.currentTarget)}>
            {isMulti ? '交接详情' : '工作面板'}
          </button>
        </div>
      </header>
      {located && <div className="conversation-template-locate">
        <span>已定位 <code>{located.message.id}</code></span>
        <button className="review-button" type="button" onClick={returnToConversation}>返回会话</button>
      </div>}
      <div ref={messages} className="conversation-template-scroll" tabIndex={0} aria-label="消息记录" role="region">
        <ol key={selectedId} data-switched={switched} className="conversation-template-messages">
          {available.map(message => <li key={message.id} data-from-user={message.fromUser}>
            <article data-message-id={message.id} data-located={located?.message.id === message.id || undefined} tabIndex={-1}>
              <div className="conversation-template-byline">
                <strong>{message.fromUser ? '用户' : node.name}</strong><time>{message.time}</time><code>{message.id}</code>
              </div>
              <p>{message.text}</p>
            </article>
          </li>)}
        </ol>
      </div>
      {node.archived ? <p className="conversation-template-archived">此节点已归档。可查阅历史消息。</p> :
        <form className="conversation-template-composer" onSubmit={send}>
          <div aria-label="当前接收方">发送给 <strong>{node.name}</strong></div>
          <textarea ref={editor} aria-label="消息输入" value={text} rows={3} placeholder="输入消息"
            onCompositionStart={() => { composition.current = true; }}
            onCompositionEnd={() => { composition.current = false; }}
            onKeyDown={composeKey} onChange={event => {
              const value = event.currentTarget.value;
              setInputs(current => ({ ...current, [selectedId]: value }));
            }} />
          <div className="conversation-template-send">
            <span>Ctrl + Enter 发送</span>
            <button className="review-button conversation-template-primary" type="submit" disabled={!text.trim()}>发送</button>
          </div>
        </form>}
    </section>
    <dialog ref={details} id={sideId} className="conversation-template-side" aria-labelledby={`${titleId}-side`}
      onCancel={event => { event.preventDefault(); closeSide(); }}>
      <header className="conversation-template-side-heading">
        <h2 id={`${titleId}-side`} tabIndex={-1} ref={sideHeading}>{sideTitle}</h2>
        <button type="button" className="review-button" onClick={closeSide}>返回会话</button>
      </header>
      {sideView === 'handoff' ? <HandoffContext nodeId={selectedId} onLocate={locate} /> :
        sideView === 'history' ? <ProjectHistory messages={[...templateMessages, ...sent]} onLocate={locate} /> : <ConversationResourcePanel />}
    </dialog>
  </section>;
}

export const conversationTemplateCases: ReviewCase[] = [
  { entryId: 121, caseId: 'template-multi-agent-chat', title: '多节点工作区',
    render: ({ reducedMotion }) => <ConversationWorkspace workspace="multi" reducedMotion={reducedMotion} /> },
  { entryId: 128, caseId: 'template-ai-chat', title: '会话与工作面板并排',
    render: ({ reducedMotion }) => <ConversationWorkspace workspace="resources" reducedMotion={reducedMotion} /> },
];
