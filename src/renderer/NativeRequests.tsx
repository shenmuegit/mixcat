import { useId, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import type { NativeServerRequest } from '../shared/types';
import { acpPermissionOptions, classifyNativeRequest, nativeApprovalDecisions } from '../shared/native-requests';
import { Icon } from './Icon';
import { commandMessage } from './execute-command';

export function QuestionOptions({ options, answer, disabled = false, selectedStatus, onSelect }: {
  options: { label: string; description?: string }[]; answer?: string; disabled?: boolean; selectedStatus?: string; onSelect: (answer: string) => void;
}) {
  if (!options.length) return null;
  return <div className="question-options" role="group" aria-label="可选回答">{options.map(option => (
    <button type="button" className="question-option" key={option.label}
      aria-pressed={answer === undefined ? undefined : answer === option.label}
      aria-disabled={disabled || undefined} tabIndex={disabled ? -1 : undefined}
      onClick={() => { if (!disabled) onSelect(option.label); }}>
      <span><strong>{option.label}</strong>{option.description && <span className="field-note">{option.description}</span>}
        {answer === option.label && selectedStatus && <span className="field-note review-action-status" aria-hidden="true">{selectedStatus}</span>}
      </span>
      {answer === option.label && <Icon name="check" size={16} />}
    </button>
  ))}{selectedStatus && <span className="visually-hidden" role="status">{selectedStatus}</span>}</div>;
}

export type NativeQuestionFeedback = { state: 'sending' } | { state: 'failed' | 'unavailable'; message: string };

export function NativeRequestCard({ request, item, onRespond, onError, onOpenUrl, answerDraft, onAnswerChange, questionFeedback }: { request: NativeServerRequest & { key: string }; item?: unknown; onRespond: (result: unknown) => Promise<void>; onError: (error: string) => void; onOpenUrl?: (url: string) => void; answerDraft?: Record<string, string>; onAnswerChange?: (answers: Record<string, string>) => void; questionFeedback?: NativeQuestionFeedback }) {
  const [localAnswers, setLocalAnswers] = useState<Record<string, string>>({});
  const answers = answerDraft ?? localAnswers;
  const setAnswers = onAnswerChange ?? setLocalAnswers;
  const optionsId = useId();
  const [raw, setRaw] = useState('{}');
  const [rawInvalid, setRawInvalid] = useState(false);
  const [localSending, setSending] = useState(false);
  const sending = localSending || questionFeedback?.state === 'sending';
  const responseLocked = sending || questionFeedback?.state === 'unavailable';
  const requestCard = useRef<HTMLElement>(null);
  const responseOrigin = useRef<HTMLElement | null>(null);
  const params = request.params ?? {};
  const questions = params.questions ?? [];
  async function respond(result: unknown) {
    if (responseLocked) return;
    const active = document.activeElement;
    if (isQuestion && active instanceof HTMLElement && requestCard.current?.contains(active)) responseOrigin.current = active;
    setSending(true);
    try { await onRespond(result); }
    catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setSending(false); }
  }
  useLayoutEffect(() => {
    if (sending || !responseOrigin.current) return;
    const origin = responseOrigin.current;
    responseOrigin.current = null;
    if (!questionFeedback) return;
    const active = document.activeElement;
    if (active && active !== origin && active !== document.body && active !== requestCard.current?.closest('dialog')) return;
    if (active !== origin) {
      const target = questionFeedback.state === 'unavailable' ? requestCard.current?.querySelector<HTMLElement>('.question-response-error') : origin;
      target?.focus({ preventScroll: true });
    }
    if (questionFeedback.state === 'failed' && document.activeElement === origin && origin.matches('button[type=submit]')) {
      origin.closest('.native-answer-actions')?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
  }, [sending, questionFeedback]);
  function submitAnswers(values: Record<string, string>) {
    if (questions.every((question: any) => values[question.id]?.trim())) void respond({ answers: Object.fromEntries(questions.map((question: any) => [question.id, { answers: [values[question.id]] }])) });
  }
  const kind = classifyNativeRequest(request);
  const isApproval = kind === 'approval', isAcpPermission = kind === 'acp-permission', isQuestion = kind === 'question', isPermissions = kind === 'permissions';
  const isElicitation = kind === 'elicitation-form' || kind === 'elicitation-url';
  const isUrlElicitation = kind === 'elicitation-url';
  const agentName = typeof params.agentName === 'string' && params.agentName.trim() ? params.agentName.trim() : 'Codex';
  const acpOptions = isAcpPermission ? acpPermissionOptions(request) : [];
  const hasTextAnswer = isQuestion && questions.some((question: any) => !question.options?.length && !question.isSecret);
  const failure = questionFeedback && questionFeedback.state !== 'sending' ? commandMessage(questionFeedback.message) : undefined;
  const failureId = failure ? `${optionsId}-answer-error` : undefined;
  const answerError = failure && <p id={failureId} className="inline-error question-response-error" tabIndex={-1} role="alert">{failure}</p>;
  const answerButtons = isQuestion && <>
    {questions.some((question: any) => !question.options?.length) && <button type="submit" className="button primary"
      aria-describedby={hasTextAnswer ? failureId : undefined} disabled={responseLocked || questions.some((question: any) => !answers[question.id]?.trim())}>提交回答</button>}
    <button type="button" className="button secondary" disabled={responseLocked} onClick={() => void respond({ answers: {} })}>取消回答</button>
  </>;
  const decisions = nativeApprovalDecisions(request);
  const decisionLabel = (decision: unknown) => ['accept', 'approved'].includes(String(decision)) ? '批准这次操作' : ['acceptForSession', 'approved_for_session'].includes(String(decision)) ? '批准本会话' : decision === 'decline' || (decision && typeof decision === 'object' && 'denied' in decision) ? '拒绝' : ['cancel', 'abort'].includes(String(decision)) ? '取消' : '确认所列规则';
  return <section ref={requestCard} className="native-request" data-question={isQuestion || undefined} aria-label={`${agentName} 等待你的响应`}><div className="native-request-heading"><Icon name="alert" size={18} /><strong>{isApproval || isPermissions || isAcpPermission ? `${agentName} 请求批准` : isQuestion ? `${agentName} 需要你的回答` : isElicitation ? '插件请求信息' : '原生请求'}</strong></div>
    {params.reason && <p>{params.reason}</p>}{params.command && <pre className="result-json">{typeof params.command === 'string' ? params.command : JSON.stringify(params.command, null, 2)}</pre>}
    {params.cwd && <p className="field-note">工作目录：{params.cwd}</p>}
    {request.method === 'item/fileChange/requestApproval' && <><p className="field-note">{params.grantRoot ? `请求写入目录：${params.grantRoot}` : '请求应用文件变更'}</p><pre className="result-json">{JSON.stringify(item ?? params, null, 2)}</pre></>}
    {isQuestion && <form onSubmit={event => { event.preventDefault(); submitAnswers(answers); }}>
      {questions.map((question: any) => {
        const field = {
          id: `${optionsId}-${question.id}`, required: true, value: answers[question.id] ?? '',
          onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setAnswers({ ...answers, [question.id]: event.currentTarget.value })
        };
        return <fieldset className="native-question" key={question.id} disabled={responseLocked}><legend tabIndex={-1}>{question.question}</legend>
          {question.options?.length ? <QuestionOptions options={question.options} answer={field.value} onSelect={answer => {
            const next = { ...answers, [question.id]: answer }; setAnswers(next); submitAnswers(next);
          }} /> : <label htmlFor={field.id}>你的回答{question.isSecret
            ? <input {...field} type="password" />
            : <textarea {...field} className="response-textarea" aria-describedby={failureId} rows={3} />}</label>}
        </fieldset>;
      })}
      <div className={`approval-actions${hasTextAnswer ? ' native-answer-actions' : ''}`}>
        {questionFeedback?.state === 'sending' && <p className="question-response-status" role="status">正在提交回答…</p>}
        {hasTextAnswer && answerError}
        {hasTextAnswer ? <div className="native-answer-buttons">{answerButtons}</div> : answerButtons}
      </div>
      {!hasTextAnswer && answerError}
    </form>}
    {isApproval && <div className="approval-actions">{decisions.map((decision, index) => <div key={index}>{typeof decision === 'object' && <pre className="result-json">{JSON.stringify(decision, null, 2)}</pre>}<button className={`button ${decision === 'decline' || decision === 'cancel' ? 'secondary' : 'primary'}`} disabled={sending} onClick={() => void respond({ decision })}>{decisionLabel(decision)}</button></div>)}</div>}
    {isAcpPermission && <div className="approval-actions">
      {acpOptions.map(option => <button key={option.optionId} type="button" className={`button ${option.kind?.startsWith('reject') ? 'secondary' : 'primary'}`} disabled={sending}
        onClick={() => void respond({ outcome: { outcome: 'selected', optionId: option.optionId } })}>{option.name}</button>)}
      <button type="button" className="button secondary" disabled={sending} onClick={() => void respond({ outcome: { outcome: 'cancelled' } })}>取消</button>
    </div>}
    {isPermissions && <><pre className="result-json">{JSON.stringify(params.permissions, null, 2)}</pre><div className="approval-actions"><button className="button secondary" disabled={sending} onClick={() => void respond({ permissions: {}, scope: 'turn' })}>拒绝</button><button className="button primary" disabled={sending} onClick={() => void respond({ permissions: params.permissions, scope: 'turn' })}>批准本轮所列权限</button></div></>}
    {isUrlElicitation && <><p>{params.message}</p><button className="text-button" onClick={() => onOpenUrl?.(params.url)}>打开插件授权页面</button><div className="approval-actions"><button className="button secondary" disabled={sending} onClick={() => void respond({ action: 'cancel', content: null, _meta: null })}>取消</button><button className="button primary" disabled={sending} onClick={() => void respond({ action: 'accept', content: null, _meta: null })}>我已完成授权</button></div></>}
    {kind === 'elicitation-form' && <>
      <p>{params.message}</p><details><summary>请求表单 Schema</summary><pre className="result-json">{JSON.stringify(params.requestedSchema, null, 2)}</pre></details>
      <label>表单内容（JSON，将按请求 Schema 校验）<textarea className="response-textarea" value={raw}
        aria-invalid={rawInvalid || undefined} aria-describedby={rawInvalid ? `${optionsId}-json-error` : undefined}
        onChange={event => { setRaw(event.target.value); setRawInvalid(false); }} rows={3} spellCheck={false} /></label>
      {rawInvalid && <p id={`${optionsId}-json-error`} className="inline-error" role="alert">表单内容必须是有效的 JSON。</p>}
      <div className="approval-actions"><button className="button secondary" disabled={sending} onClick={() => void respond({ action: 'cancel', content: null, _meta: null })}>取消</button><button className="button secondary" disabled={sending} onClick={() => void respond({ action: 'decline', content: null, _meta: null })}>拒绝提供</button><button className="button primary" disabled={sending} onClick={() => { try { void respond({ action: 'accept', content: JSON.parse(raw), _meta: null }); } catch { setRawInvalid(true); } }}>提交表单</button></div>
    </>}
    {(kind === 'unsupported' || kind === 'host-time') && <p role="status">宿主能力尚未接入人工响应：{request.method}。该请求由宿主处理或返回不支持。</p>}
  </section>;
}
