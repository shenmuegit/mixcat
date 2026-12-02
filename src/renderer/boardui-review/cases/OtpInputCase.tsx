import { useId, useRef, useState, type KeyboardEvent } from 'react';
import type { ReviewCase } from '../types';
import './otp-input-case.css';

const exampleCode = '012345';
const slotCount = exampleCode.length;
const empty = () => Array.from({ length: slotCount }, () => '');

function OtpInputSample({ reducedMotion }: { reducedMotion: boolean }) {
  const id = useId();
  const [digits, setDigits] = useState(empty);
  const [reply, setReply] = useState<'verified' | 'length' | 'different'>();
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const error = reply === 'length' || reply === 'different';

  function focus(index: number) {
    const input = inputs.current[Math.max(0, Math.min(slotCount - 1, index))];
    input?.focus({ preventScroll: true });
    input?.select();
  }
  function putText(index: number, text: string) {
    const parsed = Array.from(text.normalize('NFKC').replace(/[^0-9]/g, '').slice(0, slotCount));
    if (!parsed.length) {
      if (!text) {
        setDigits(current => current.map((digit, position) => position === index ? '' : digit));
        setReply(undefined);
      }
      return;
    }
    const start = parsed.length === slotCount ? 0 : index;
    setDigits(current => current.map((digit, position) => parsed[position - start] ?? digit));
    setReply(undefined);
    focus(start + parsed.length);
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>, index: number) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      focus(index + (event.key === 'ArrowLeft' ? -1 : 1));
    }
    if (event.key === 'Backspace') {
      event.preventDefault();
      const previous = digits[index] ? index : Math.max(0, index - 1);
      setDigits(current => current.map((digit, position) => position === previous ? '' : digit));
      setReply(undefined);
      focus(previous);
    }
  }

  return <form className="review-otp" data-reduced-motion={reducedMotion} aria-label="样例验证码"
    onSubmit={event => {
      event.preventDefault();
      const firstEmpty = digits.indexOf('');
      if (firstEmpty >= 0) { setReply('length'); focus(firstEmpty); return; }
      setReply(digits.join('') === exampleCode ? 'verified' : 'different');
    }}>
    <p className="review-otp-hint" id={`${id}-hint`}>样例验证码 <code>{exampleCode}</code></p>
    <div className="review-otp-slots" role="group" aria-label="六位验证码" aria-describedby={`${id}-hint`}>
      {digits.map((digit, index) => <input key={index} ref={element => { inputs.current[index] = element; }}
        inputMode="numeric" autoComplete="off" aria-label={`第 ${index + 1} 位数字`} aria-invalid={error || undefined}
        aria-describedby={error ? `${id}-result` : undefined} value={digit}
        onFocus={event => event.currentTarget.select()}
        onChange={event => putText(index, event.currentTarget.value)}
        onKeyDown={event => onKey(event, index)}
        onPaste={event => {
          event.preventDefault();
          putText(index, event.clipboardData.getData('text'));
        }} />)}
    </div>
    <p id={`${id}-result`} className="review-otp-result" role="status" data-error={error || undefined}>
      {reply === 'length' ? '请输入 6 位数字。' : reply === 'different' ? '数字与样例验证码不一致。' :
        reply === 'verified' ? '样例验证通过。' : ''}
    </p>
    <div className="review-otp-actions">
      <button type="button" className="review-button" onClick={() => { setDigits(empty()); setReply(undefined); focus(0); }}>清除</button>
      <button type="submit" className="review-button review-otp-verify">验证示例</button>
    </div>
  </form>;
}

export const otpInputCase: ReviewCase = {
  entryId: 66, caseId: 'input-otp', title: '验证码输入',
  render: ({ reducedMotion }) => <OtpInputSample reducedMotion={reducedMotion} />,
};
