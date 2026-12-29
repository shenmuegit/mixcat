import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { FeedCapabilities } from '../shared/feed';
import type { CapabilityCatalog, NativeAgentId } from '../shared/types';
import { Icon } from './Icon';
import type { FeedExecute } from './FeedWorkspace';
import { popoverSpace } from './popover-position';

function reasoningLabel(effort: string) {
  return effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function FeedModelPicker({ value, onChange, execute, collectionId, activeAgent = 'codex', disabled = false }: { value: FeedCapabilities; onChange(patch: Partial<FeedCapabilities>): void; execute: FeedExecute; collectionId?: string; activeAgent?: NativeAgentId; disabled?: boolean }) {
  const [catalog, setCatalog] = useState<CapabilityCatalog | null>(null), [loading, setLoading] = useState(false);
  const [choosingModel, setChoosingModel] = useState(false), [notice, setNotice] = useState('');
  const id = `feed-model-${useId().replace(/:/g, '')}`, anchorName = `--${id}`;
  const trigger = useRef<HTMLButtonElement>(null), popover = useRef<HTMLDivElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const sequence = useRef(0), port = useRef(execute); port.current = execute;
  async function load() {
    const token = ++sequence.current; setLoading(true);
    try { const reply = await port.current({ type: 'feed_capabilities', modelsOnly: true, ...(collectionId ? { collectionId } : {}) }); if (sequence.current === token) setCatalog(reply.capabilities!); }
    catch (error) { if (sequence.current === token) setCatalog(current => ({ models: [], skills: [], plugins: [], ...current, errors: [String(error)] })); }
    finally { if (sequence.current === token) setLoading(false); }
  }
  useEffect(() => { setCatalog(null); void load(); return () => { sequence.current++; }; }, [collectionId, activeAgent]);
  function positionModelPopover() {
    const controls = popover.current, anchor = trigger.current?.getBoundingClientRect();
    if (!controls || !anchor) return;
    const { openAbove, height } = popoverSpace(anchor, 360, true);
    controls.style.maxHeight = `${height}px`;
    controls.toggleAttribute('data-above', openAbove);
    controls.setAttribute('data-positioned', '');
  }
  useEffect(() => {
    const button = trigger.current!;
    function update(event?: Event) {
      const controls = popover.current;
      if (controls?.matches(':popover-open') && !(event?.target instanceof Node && controls.contains(event.target))) positionModelPopover();
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting && popover.current?.matches(':popover-open')) popover.current.hidePopover();
    });
    observer.observe(button);
    const layout = new ResizeObserver(() => update());
    const workspace = button.closest('.feed-workspace');
    if (workspace) layout.observe(workspace);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      layout.disconnect();
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, []);
  const model = catalog?.models.find(model => value.model ? model.id === value.model : model.isDefault);
  const efforts = model?.supportedReasoningEfforts ?? [], effort = value.reasoningEffort ?? model?.defaultReasoningEffort;
  const index = efforts.findIndex(option => option.reasoningEffort === effort), blocked = disabled || loading;
  const effortLabel = effort ? reasoningLabel(effort) : '模型默认';
  const effortTitle = value.reasoningEffort === null ? '模型默认' : effortLabel;
  const effortFill = index > 0 ? index / (efforts.length - 1) : 0;
  const modelLabel = model?.name ?? value.model ?? (loading ? '正在读取模型…' : '选择模型');
  useLayoutEffect(() => {
    const list = menu.current;
    if (!choosingModel || !list) {
      if (modelButton.current?.closest(':popover-open')) modelButton.current.focus();
      return;
    }
    (list.querySelector<HTMLButtonElement>('[aria-checked=true]') ?? list.querySelector('button'))?.focus();
    let width = list.clientWidth, height = list.clientHeight;
    const layout = new ResizeObserver(() => {
      if (width === list.clientWidth && height === list.clientHeight) return;
      width = list.clientWidth;
      height = list.clientHeight;
      const focused = document.activeElement;
      if (focused?.parentElement !== list || !height) return;
      const top = list.getBoundingClientRect().top + list.clientTop;
      const row = focused.getBoundingClientRect();
      const topOffset = row.top - top, bottomOverflow = row.bottom - top - height;
      if (topOffset < 0) list.scrollTop += topOffset;
      else if (bottomOverflow > 0) list.scrollTop += Math.min(topOffset, bottomOverflow);
    });
    layout.observe(list);
    return () => layout.disconnect();
  }, [choosingModel]);
  function changeEffort(position: string) { const option = efforts[Number(position)]; if (!blocked && model && option) { setNotice(''); onChange({ model: model.id, reasoningEffort: option.reasoningEffort }); } }
  function chooseModel(id: string) {
    const next = catalog?.models.find(model => model.id === id); if (blocked || !next) return;
    const reset = value.reasoningEffort && !next.supportedReasoningEfforts?.some(option => option.reasoningEffort === value.reasoningEffort);
    setNotice(reset ? `新模型不支持推理强度「${value.reasoningEffort}」，已切换为模型默认。` : '');
    onChange({ model: id, ...(reset ? { reasoningEffort: null } : {}) }); setChoosingModel(false);
  }
  return <div className="feed-model-picker">
    <button ref={trigger} type="button" className="feed-model-trigger" aria-label="选择模型与思考强度" popoverTarget={id} disabled={disabled} style={{ anchorName } as CSSProperties}><span>{modelLabel}</span><span className="feed-effort">{effortTitle}</span><Icon name="chevron" size={12} /></button>
    <div id={id} ref={popover} popover="auto" data-model-list={choosingModel ? '' : undefined} className="feed-model-controls anchored-popover" style={{ positionAnchor: anchorName } as CSSProperties} onBeforeToggle={event => {
      if (event.newState === 'open') positionModelPopover();
    }} onToggle={event => {
      if (event.newState === 'closed') { event.currentTarget.removeAttribute('data-positioned'); setChoosingModel(false); }
    }}>
      <header className="feed-model-header"><span className="feed-model-bolt"><Icon name="bolt" size={16} /></span><div><strong className="feed-effort-title">{effortTitle}</strong><button ref={modelButton} type="button" className="feed-model-choice" aria-label="选择模型" aria-haspopup="menu" aria-expanded={choosingModel} disabled={blocked || !catalog?.models.length} onClick={() => setChoosingModel(!choosingModel)}><span>{modelLabel}</span><Icon name="chevron" size={12} /></button></div><button type="button" className="feed-model-reset" aria-label="重置为模型默认推理强度" title="重置为模型默认推理强度" disabled={blocked || !model} onClick={() => { if (model && !blocked) { setNotice(''); onChange({ model: model.id, reasoningEffort: null }); } }}><Icon name="reset" size={16} /></button></header>
      {choosingModel ? <div className="feed-model-list" ref={menu} role="menu" aria-label="可用模型" onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')], current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }}>{catalog?.models.map(option => <button type="button" key={option.id} role="menuitemradio" aria-checked={option.id === model?.id} tabIndex={option.id === model?.id ? 0 : -1} disabled={blocked} onClick={() => chooseModel(option.id)}><span>{option.name}</span>{option.id === model?.id && <Icon name="check" size={14} />}</button>)}</div> : !!efforts.length && <div className="feed-effort-slider" data-unset={index < 0} style={{ '--effort-count': efforts.length, '--effort-fill': effortFill } as CSSProperties}>
        <span className="feed-effort-track" aria-hidden="true"><span className="feed-effort-fill" /></span>
        <input type="range" aria-label="推理强度" aria-valuetext={effortLabel} title={efforts[index]?.description}
          min={0} max={efforts.length - 1} step={1} value={Math.max(0, index)} disabled={blocked || efforts.length < 2}
          onChange={event => changeEffort(event.target.value)} onPointerUp={event => { if (index < 0) changeEffort(event.currentTarget.value); }}
          onKeyDown={event => {
            if (index < 0 && ['Home', 'ArrowLeft', 'ArrowDown', 'PageDown'].includes(event.key)) {
              event.preventDefault();
              changeEffort('0');
            }
          }} />
        <span className="feed-effort-labels" aria-hidden="true">{efforts.map((option, position) => (
          <span key={option.reasoningEffort} data-current={position === index ? '' : undefined}>{reasoningLabel(option.reasoningEffort)}</span>
        ))}</span>
      </div>}
      {catalog && !loading && (!model || !efforts.length) && <p className="field-note" role="status">{value.model && !model ? '无法验证已保存的模型，请重新选择或刷新。' : model ? '当前模型未提供推理强度选项，使用模型默认。' : '未获取到可用模型。'}</p>}
      {catalog && !loading && value.reasoningEffort && index < 0 && <p className="field-note" role="status">已保存的推理强度「{value.reasoningEffort}」暂不可用，请重新选择或重置。</p>}
      {notice && <p className="field-note" role="status">{notice}</p>}{catalog?.errors.map(error => <p key={error} className="field-note" role="status">{error}</p>)}
      {(!!catalog?.errors.length || !loading && (!catalog?.models.length || !!value.model && !model || !!value.reasoningEffort && index < 0)) && <button type="button" className="text-button" disabled={blocked} onClick={() => void load()}>重新读取模型</button>}
    </div>
  </div>;
}
