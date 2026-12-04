import { useEffect, useLayoutEffect, useRef } from 'react';
import type { NativeInput, TaskView } from '../shared/types';
import { nudgePixelIcon, useArrivingRecords } from './ConversationProcess';
import { PixelIcon } from './PixelIcon';

function messagePreview(task: TaskView) {
  const input = Array.isArray(task.input) ? task.input as NativeInput[] : [];
  const text = input.filter(item => item?.type === 'text' && !item.mixcatAttachment && typeof item.text === 'string');
  const body = text.map(item => item.text).join(' ').trim();
  const attachments = input.length - text.length;
  const materials = attachments ? `${attachments} 个附件` : '';
  return [body, materials].filter(Boolean).join(' · ') || task.instruction;
}

function stopQueueMotion(list: HTMLElement | null) {
  for (const motion of list?.getAnimations({ subtree: true }) ?? []) {
    if (motion.id === 'pixel-queue-arrive' || motion.id === 'pixel-action-nudge') motion.cancel();
  }
}

export function SessionMessageQueue({ messages, active, paused, busy, scope, foreground, onSteer, onCheck, onRetry }: {
  messages: TaskView[];
  active?: TaskView;
  paused: boolean;
  busy: boolean;
  scope: string;
  foreground: boolean;
  onSteer(task: TaskView, trigger: HTMLButtonElement): void;
  onCheck(task: TaskView, trigger: HTMLButtonElement): void;
  onRetry(task: TaskView): void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const arrivals = useArrivingRecords(messages.map(message => message.id), scope, foreground);
  useLayoutEffect(() => {
    const queue = list.current;
    return () => stopQueueMotion(queue);
  }, [scope]);
  useLayoutEffect(() => {
    const queue = list.current;
    if (!foreground) { stopQueueMotion(queue); return; }
    if (!queue || !arrivals.size || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const id of arrivals) {
      const clock = queue.querySelector(`[data-queued-message="${CSS.escape(id)}"] small [data-pixel-icon="clock"]`);
      if (!clock) continue;
      const motion = clock.animate([
        { clipPath: 'inset(0 60% 0 0)', opacity: 0.65, offset: 0, easing: 'steps(1, end)' },
        { clipPath: 'inset(0)', opacity: 1, offset: 0.5 },
        { clipPath: 'inset(0)', opacity: 1, offset: 1 },
      ], { duration: 140 });
      motion.id = 'pixel-queue-arrive';
    }
  }, [arrivals, foreground]);
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const cancel = () => { if (reduced.matches) stopQueueMotion(list.current); };
    reduced.addEventListener('change', cancel);
    return () => reduced.removeEventListener('change', cancel);
  }, []);
  if (!messages.length) return null;
  return <ul ref={list} className="session-queue" aria-label="排队消息">
    {messages.map(task => {
      const preview = messagePreview(task);
      const previewId = `waiting-${task.id}`;
      const uncertain = task.steering === 'unknown';
      const steering = task.steering === 'sending';
      const status = uncertain ? '引导结果待核对' : steering ? '等待原生确认' : task.error ? '引导未送达，仍在排队'
        : paused ? '等待节点启用' : active ? '等待当前回复结束' : '等待发送';
      return <li className="session-queue-row" key={task.id} data-queued-message={task.id}>
        <div className="session-queue-copy">
          <span id={previewId} className="session-queue-preview" title={preview}>{preview}</span>
          <small role="status" data-warning={uncertain || !!task.error || undefined} title={task.error ?? undefined}>
            <PixelIcon name={uncertain || task.error ? 'alert' : 'clock'} />{status}
          </small>
        </div>
        {(steering || task.canSteer && active?.turnId) && <button type="button" className="button secondary compact session-steer" disabled={steering || busy}
          data-steering={steering || undefined}
          title="交给当前轮次" aria-describedby={previewId} onClick={event => {
            const trigger = event.currentTarget;
            const arrow = trigger.querySelector('[data-pixel-icon="arrow-right"]');
            const press = foreground && nudgePixelIcon(arrow, 'translateX(2px)', 120);
            if (press) {
              // The native waiting state may arrive before the first frame of the press.
              trigger.setAttribute('data-pressing', '');
              const finish = () => {
                if (!arrow?.getAnimations().some(animation => animation !== press && animation.id === press.id)) {
                  trigger.removeAttribute('data-pressing');
                }
              };
              void press.finished.then(finish, finish);
            }
            onSteer(task, trigger);
          }}><span className="session-steer-icon">
            <PixelIcon name="arrow-right" />
            {steering && <PixelIcon name="clock" />}
          </span>{steering ? '引导中…' : '引导'}</button>}
        {uncertain && <div className="session-queue-actions">
          <button type="button" className="button secondary compact" disabled={busy} aria-describedby={previewId} onClick={event => onCheck(task, event.currentTarget)}>核对原生记录</button>
          {!active && <button type="button" className="text-button" disabled={busy} aria-describedby={previewId} onClick={() => onRetry(task)}>核对后重试</button>}
        </div>}
      </li>;
    })}
  </ul>;
}
