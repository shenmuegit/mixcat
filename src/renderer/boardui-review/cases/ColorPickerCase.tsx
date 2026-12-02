import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { colorFromHex, colorHex, visibleColor, type ShapeColor } from './color-picker-data';
import type { ReviewCase } from '../types';
import './color-picker-case.css';

const initialColor = colorFromHex('#526ECC', 100)!;
const percent = (value: number) => Math.min(100, Math.max(0, value));

function ColorPickerSample({ reducedMotion }: { reducedMotion: boolean }) {
  const id = useId();
  const [saved, setSaved] = useState(initialColor);
  const [reading, setReading] = useState(initialColor);
  const [hex, setHex] = useState(colorHex(initialColor));
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const valid = colorFromHex(hex, reading.alpha) !== null;
  const visible = open ? reading : saved;

  useLayoutEffect(() => {
    if (open) board.current?.focus({ preventScroll: true });
  }, [open]);

  function changeColor(next: ShapeColor) {
    setReading(next);
    setHex(colorHex(next));
  }
  function pointToColor(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    changeColor({ ...reading, saturation: percent((event.clientX - rect.left) / rect.width * 100),
      value: percent(100 - (event.clientY - rect.top) / rect.height * 100) });
  }
  function chooseWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const saturation = percent(reading.saturation + (event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0));
    const value = percent(reading.value + (event.key === 'ArrowDown' ? -step : event.key === 'ArrowUp' ? step : 0));
    changeColor({ ...reading, saturation, value });
  }
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function openPicker() {
    changeColor(saved);
    setOpen(true);
  }

  return <section className="review-color-picker" data-reduced-motion={reducedMotion} aria-label="白板形状颜色">
    <div className="review-color-stage" aria-label="白板示例">
      <div className="review-color-selection">
        <div className="review-color-shape" style={{ backgroundColor: visibleColor(visible) }} />
      </div>
    </div>
    <div className="review-color-toolbar">
      <div className="review-color-anchor">
        <button ref={trigger} type="button" className="review-button review-color-trigger"
          aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? `${id}-picker` : undefined}
          onClick={() => open ? close() : openPicker()}>
          <span className="review-color-checker" aria-hidden="true"><span style={{ backgroundColor: visibleColor(saved) }} /></span>
          颜色 <span className="review-color-value">{colorHex(saved)}</span>
        </button>
        {open && <div className="review-color-popover" id={`${id}-picker`} role="dialog" aria-label="形状颜色"
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            close();
          }}>
          <div ref={board} role="slider" tabIndex={0} aria-label="饱和度与亮度" aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={Math.round(reading.saturation)}
            aria-valuetext={`饱和度 ${Math.round(reading.saturation)}%，亮度 ${Math.round(reading.value)}%`}
            className="review-color-board"
            style={{ '--hue': reading.hue, '--marker-x': `${reading.saturation}%`, '--marker-y': `${100 - reading.value}%` } as CSSProperties}
            onPointerDown={event => {
              if (event.button !== 0) return;
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              pointToColor(event);
            }}
            onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) pointToColor(event); }}
            onKeyDown={chooseWithKeys}>
            <span aria-hidden="true" />
          </div>
          <label className="review-color-slider">色相
            <input type="range" min={0} max={360} value={Math.round(reading.hue)} onChange={event => changeColor({ ...reading, hue: Number(event.currentTarget.value) })} />
          </label>
          <label className="review-color-slider">透明度
            <input type="range" min={0} max={100} value={reading.alpha} aria-valuetext={`不透明度 ${reading.alpha}%`}
              onChange={event => setReading({ ...reading, alpha: Number(event.currentTarget.value) })} />
          </label>
          <div className="review-color-fields">
            <span className="review-color-checker" aria-hidden="true"><span style={{ backgroundColor: visibleColor(reading) }} /></span>
            <label>Hex <input className="review-color-value" value={hex} spellCheck={false} aria-invalid={!valid}
              aria-describedby={!valid ? `${id}-invalid` : undefined}
              onChange={event => {
                const value = event.currentTarget.value;
                setHex(value);
                const parsed = colorFromHex(value, reading.alpha);
                if (parsed) setReading(parsed);
              }} /></label>
          </div>
          {!valid && <p className="review-color-invalid" id={`${id}-invalid`} role="status">请输入 #RRGGBB。</p>}
          <footer className="review-color-actions">
            <button className="review-button" type="button" onClick={close}>取消</button>
            <button className="review-button review-color-apply" type="button" disabled={!valid}
              onClick={() => { setSaved(reading); close(); }}>应用颜色</button>
          </footer>
        </div>}
      </div>
      <span className="review-color-node-status">运行失败</span>
    </div>
  </section>;
}

export const colorPickerCase: ReviewCase = {
  entryId: 33, caseId: 'color-picker', title: '白板颜色选择',
  render: ({ reducedMotion }) => <ColorPickerSample reducedMotion={reducedMotion} />,
};
