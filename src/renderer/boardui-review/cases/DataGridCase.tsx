import { useEffect, useId, useMemo, useReducer, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent } from 'react';
import type { ReviewCase } from '../types';
import './data-grid-case.css';

const ROW_HEIGHT = 36;
const ROW_NUMBER_WIDTH = 40;
const OVERSCAN = 4;
const MAX_QUANTITY = 999_999;
const QUANTITY_ERROR = '请输入 0 至 999,999 的整数。';
const columns = [
  { key: 'name', letter: 'A', label: '名称' },
  { key: 'quantity', letter: 'B', label: '数量' },
  { key: 'note', letter: 'C', label: '备注' },
] as const;

type Row = { name: string; quantity: number; note: string };
type Cell = { row: number; column: number };
type Selection = { anchor: Cell; active: Cell };
type Draft = { cell: Cell; text: string; invalid: boolean };
type CellValue = string | number;
type Edit = { cell: Cell; value: CellValue };
type Change = { cell: Cell; before: CellValue; after: CellValue };
type History = { rows: Row[]; steps: Change[][]; cursor: number };
type HistoryAction = { type: 'edit'; edits: Edit[] } | { type: 'undo' | 'redo' };
type PasteError = { cell: Cell; message: string };

const firstCell: Cell = { row: 0, column: 0 };
const sampleRows: readonly Row[] = [
  { name: '交互原型', quantity: 12, note: '第一批' },
  { name: '视觉规范', quantity: 8, note: '待复核' },
  { name: '验收截图', quantity: 20, note: '桌面端, 移动端' },
  { name: '回归清单', quantity: 6, note: '已标记“必测”' },
  { name: '评审记录', quantity: 15, note: '含 "待核对" 标记' },
  { name: '流程说明', quantity: 4, note: '补齐入口说明' },
  { name: '素材索引', quantity: 0, note: '待整理' },
  { name: '交付目录', quantity: 10, note: '已归档' },
];
const initialRows: Row[] = Array.from({ length: 1000 }, (_, row) => sampleRows[row] ?? {
  name: `交付材料 ${String(row + 1).padStart(4, '0')}`,
  quantity: (row * 7) % 53,
  note: ['待复核', '已核对', '更新备注', '已归档'][row % 4],
});
const integerFormat = new Intl.NumberFormat('zh-CN');
const averageFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

function address(cell: Cell): string {
  return `${columns[cell.column].letter}${cell.row + 1}`;
}

function applyChanges(rows: Row[], changes: Change[], version: 'before' | 'after'): Row[] {
  const updated = rows.slice();
  for (const change of changes) {
    const { row, column } = change.cell;
    updated[row] = { ...updated[row], [columns[column].key]: change[version] };
  }
  return updated;
}

function applyHistory(history: History, action: HistoryAction): History {
  if (action.type === 'edit') {
    const changes = action.edits.flatMap(({ cell, value }) => {
      const before = history.rows[cell.row][columns[cell.column].key];
      return before === value ? [] : [{ cell, before, after: value }];
    });
    if (changes.length === 0) return history;
    return {
      rows: applyChanges(history.rows, changes, 'after'),
      steps: [...history.steps.slice(0, history.cursor), changes],
      cursor: history.cursor + 1,
    };
  }
  const undo = action.type === 'undo';
  const changes = history.steps[undo ? history.cursor - 1 : history.cursor];
  if (!changes) return history;
  return {
    ...history,
    rows: applyChanges(history.rows, changes, undo ? 'before' : 'after'),
    cursor: history.cursor + (undo ? -1 : 1),
  };
}

function cellInput(cell: Cell, text: string): CellValue | undefined {
  if (columns[cell.column].key !== 'quantity') return text;
  const trimmed = text.trim();
  const value = Number(trimmed);
  return /^\d+$/u.test(trimmed) && value <= MAX_QUANTITY ? value : undefined;
}

function isPasteSeparator(character: string | undefined): boolean {
  return character === '\t' || character === '\n' || character === '\r';
}

function readPasteField(text: string, offset: number): { value: string; end: number } | undefined {
  if (text[offset] !== '"') {
    let end = offset;
    while (end < text.length && !isPasteSeparator(text[end])) end++;
    return { value: text.slice(offset, end), end };
  }

  const parts: string[] = [];
  let segmentStart = offset + 1;
  while (true) {
    const quote = text.indexOf('"', segmentStart);
    if (quote === -1) return undefined;
    const end = quote + 1;
    if (text[end] === '"') {
      parts.push(text.slice(segmentStart, end));
      segmentStart = end + 1;
      continue;
    }
    if (end < text.length && !isPasteSeparator(text[end])) return undefined;
    parts.push(text.slice(segmentStart, quote));
    return { value: parts.join(''), end };
  }
}

function parsePaste(text: string, start: Cell, rowCount: number): { edits: Edit[]; end: Cell } | PasteError {
  const edits: Edit[] = [];
  let cell = start;
  let offset = 0;
  let lastColumn = start.column;
  while (true) {
    const field = readPasteField(text, offset);
    if (!field) return { cell, message: `${address(cell)} 的粘贴内容引号格式错误。` };
    const value = cellInput(cell, field.value);
    if (value === undefined) return { cell, message: QUANTITY_ERROR };
    edits.push({ cell, value });
    lastColumn = Math.max(lastColumn, cell.column);

    const separator = text[field.end];
    if (separator === undefined) break;
    offset = field.end + 1;
    if (separator === '\t') {
      if (cell.column === columns.length - 1) {
        return { cell, message: `第 ${integerFormat.format(cell.row + 1)} 行的粘贴内容超出 C 列。` };
      }
      cell = { row: cell.row, column: cell.column + 1 };
      continue;
    }
    if (separator === '\r' && text[offset] === '\n') offset++;
    if (offset === text.length) break;
    if (cell.row === rowCount - 1) {
      return {
        cell: { row: cell.row, column: start.column },
        message: `粘贴内容超出第 ${integerFormat.format(rowCount)} 行。`,
      };
    }
    cell = { row: cell.row + 1, column: start.column };
  }
  return { edits, end: { row: cell.row, column: lastColumn } };
}

function selectedRange({ anchor, active }: Selection) {
  return {
    firstRow: Math.min(anchor.row, active.row),
    lastRow: Math.max(anchor.row, active.row),
    firstColumn: Math.min(anchor.column, active.column),
    lastColumn: Math.max(anchor.column, active.column),
  };
}

function csvField(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvContents(rows: Row[]): string {
  return [
    columns.map(column => column.label).join(','),
    ...rows.map(row => columns.map(column => csvField(row[column.key])).join(',')),
  ].join('\n');
}

function focusEditor(input: HTMLInputElement | null) {
  input?.focus({ preventScroll: true });
  input?.select();
}

const arrowOffsets: Partial<Record<string, readonly [row: number, column: number]>> = {
  ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
};

function DataGrid({ reducedMotion }: { reducedMotion: boolean }) {
  const [history, dispatch] = useReducer(applyHistory, { rows: initialRows, steps: [], cursor: 0 });
  const [selection, setSelection] = useState<Selection>({ anchor: firstCell, active: firstCell });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pasteError, setPasteError] = useState<PasteError | null>(null);
  const [rendered, setRendered] = useState({ start: 0, end: 14 });
  const [showCsv, setShowCsv] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const exportButton = useRef<HTMLButtonElement>(null);
  const csvPreview = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<number | null>(null);
  const id = useId();
  const activeAddress = address(selection.active);
  const pasteErrorAddress = pasteError && address(pasteError.cell);
  const hintId = `${id}-shortcuts`;
  const errorId = `${id}-cell-error`;
  const previewId = `${id}-csv`;
  const csv = useMemo(() => showCsv ? csvContents(history.rows) : '', [history.rows, showCsv]);

  function syncVisibleRows(element: HTMLDivElement) {
    const bodyBottom = element.scrollTop + element.clientHeight - ROW_HEIGHT;
    const start = Math.max(0, Math.floor(element.scrollTop / ROW_HEIGHT) - OVERSCAN);
    const end = Math.min(initialRows.length, Math.ceil(bodyBottom / ROW_HEIGHT) + OVERSCAN);
    setRendered(current => current.start === start && current.end === end ? current : { start, end });
  }

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const resize = new ResizeObserver(() => syncVisibleRows(element));
    resize.observe(element);
    syncVisibleRows(element);
    return () => resize.disconnect();
  }, []);

  useEffect(() => {
    if (showCsv) csvPreview.current?.focus();
  }, [showCsv]);

  function revealCell(cell: Cell, extraInlineSize = 0) {
    const element = viewport.current;
    if (!element) return;
    const rowTop = cell.row * ROW_HEIGHT;
    if (rowTop < element.scrollTop) element.scrollTop = rowTop;
    const rowBottom = rowTop + 2 * ROW_HEIGHT;
    if (rowBottom > element.scrollTop + element.clientHeight) element.scrollTop = rowBottom - element.clientHeight;
    syncVisibleRows(element);

    const header = element.querySelector(`[role="columnheader"][aria-colindex="${cell.column + 2}"]`);
    if (!header) return;
    const visibleStart = element.getBoundingClientRect().left + element.clientLeft + ROW_NUMBER_WIDTH;
    const visibleEnd = visibleStart + element.clientWidth - ROW_NUMBER_WIDTH;
    const bounds = header.getBoundingClientRect();
    const cellEnd = Math.min(bounds.right + extraInlineSize, bounds.left + visibleEnd - visibleStart);
    if (bounds.left < visibleStart) element.scrollLeft += bounds.left - visibleStart;
    else if (cellEnd > visibleEnd) element.scrollLeft += cellEnd - visibleEnd;
  }

  function selectCell(cell: Cell, extend: boolean) {
    setPasteError(null);
    setSelection(previous => {
      const anchor = extend ? previous.anchor : cell;
      if (previous.anchor === anchor && previous.active.row === cell.row && previous.active.column === cell.column) {
        return previous;
      }
      return { anchor, active: cell };
    });
  }

  function startDrag(event: PointerEvent<HTMLDivElement>, cell: Cell) {
    if (event.button !== 0 || event.pointerType === 'touch' || event.target instanceof HTMLInputElement) return;
    const element = viewport.current;
    if (!element) return;
    event.preventDefault();
    element.focus({ preventScroll: true });
    element.setPointerCapture(event.pointerId);
    drag.current = event.pointerId;
    selectCell(cell, event.shiftKey);
  }

  function continueDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current !== event.pointerId) return;
    const element = event.currentTarget;
    const target = element.ownerDocument.elementFromPoint(event.clientX, event.clientY);
    const cellAddress = target && element.contains(target)
      ? target.closest<HTMLElement>('[data-cell-address]')?.dataset.cellAddress
      : undefined;
    if (!cellAddress) return;
    selectCell({
      row: Number(cellAddress.slice(1)) - 1,
      column: columns.findIndex(column => column.letter === cellAddress[0]),
    }, true);
  }

  function stopDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current === event.pointerId) drag.current = null;
  }

  function handleGridKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y')) {
      event.preventDefault();
      dispatch({ type: key === 'y' || event.shiftKey ? 'redo' : 'undo' });
      return;
    }
    const { active } = selection;
    if (key === 'escape' && pasteError) {
      event.preventDefault();
      setPasteError(null);
      return;
    }
    if (key === 'enter') {
      event.preventDefault();
      setPasteError(null);
      revealCell(active);
      setDraft({ cell: active, text: String(history.rows[active.row][columns[active.column].key]), invalid: false });
      return;
    }
    const offset = arrowOffsets[event.key];
    if (!offset) return;
    event.preventDefault();
    const cell = {
      row: Math.min(history.rows.length - 1, Math.max(0, active.row + offset[0])),
      column: Math.min(columns.length - 1, Math.max(0, active.column + offset[1])),
    };
    selectCell(cell, event.shiftKey);
    revealCell(cell);
  }

  function handleEditorKey(event: KeyboardEvent<HTMLInputElement>, edit: Draft) {
    if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();
    if (event.key === 'Enter') {
      const value = cellInput(edit.cell, edit.text);
      if (value === undefined) {
        revealCell(edit.cell, 206);
        setDraft({ ...edit, invalid: true });
        return;
      }
      dispatch({ type: 'edit', edits: [{ cell: edit.cell, value }] });
    }
    setDraft(null);
    viewport.current?.focus({ preventScroll: true });
  }

  function handleGridPaste(event: ClipboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || draft || !event.clipboardData.types.includes('text/plain')) return;
    event.preventDefault();
    const { active } = selection;
    const paste = parsePaste(event.clipboardData.getData('text/plain'), active, history.rows.length);
    if ('message' in paste) {
      setPasteError(paste);
      revealCell(paste.cell, paste.cell.column === columns.length - 1 ? 0 : 206);
      return;
    }
    setPasteError(null);
    dispatch({ type: 'edit', edits: paste.edits });
    setSelection({ anchor: paste.end, active });
    revealCell(active);
  }

  function closeCsv() {
    setShowCsv(false);
    exportButton.current?.focus();
  }

  const { firstRow, lastRow, firstColumn, lastColumn } = selectedRange(selection);
  const rangeStart = address({ row: firstRow, column: firstColumn });
  const rangeEnd = address({ row: lastRow, column: lastColumn });
  const count = (lastRow - firstRow + 1) * (lastColumn - firstColumn + 1);
  const hasQuantity = firstColumn <= 1 && lastColumn >= 1;
  const sum = hasQuantity
    ? history.rows.slice(firstRow, lastRow + 1).reduce((total, row) => total + row.quantity, 0)
    : 0;
  const visibleRows = Array.from({ length: rendered.end - rendered.start }, (_, index) => rendered.start + index);
  // Keep the element referenced by aria-activedescendant mounted when the user scrolls away.
  if (selection.active.row < rendered.start) visibleRows.unshift(selection.active.row);
  if (selection.active.row >= rendered.end) visibleRows.push(selection.active.row);

  return (
    <div className="boardui-data-grid" data-reduced-motion={reducedMotion}>
      <div className="boardui-data-grid__frame">
        <div className="boardui-data-grid__toolbar">
          <span className="boardui-data-grid__row-count">{integerFormat.format(history.rows.length)} 行</span>
          <div className="boardui-data-grid__actions" role="group" aria-label="网格操作">
            <button type="button" aria-keyshortcuts="Control+Z" disabled={history.cursor === 0} onClick={() => dispatch({ type: 'undo' })}>撤销</button>
            <button type="button" aria-keyshortcuts="Control+Y Control+Shift+Z" disabled={history.cursor === history.steps.length} onClick={() => dispatch({ type: 'redo' })}>重做</button>
            <button type="button" ref={exportButton} aria-expanded={showCsv} aria-controls={previewId}
              onClick={() => showCsv ? closeCsv() : setShowCsv(true)}>导出样例</button>
          </div>
        </div>
        <div className="boardui-data-grid__scroll" ref={viewport}
          role="grid" aria-label="批量编辑网格" aria-describedby={hintId} aria-multiselectable="true"
          aria-rowcount={history.rows.length + 1} aria-colcount={columns.length + 1}
          aria-activedescendant={draft ? undefined : `${id}-${activeAddress}`} tabIndex={0}
          onScroll={event => syncVisibleRows(event.currentTarget)} onKeyDown={handleGridKey} onPaste={handleGridPaste}
          onPointerMove={continueDrag} onPointerUp={stopDrag} onPointerCancel={stopDrag} onLostPointerCapture={stopDrag}
        >
          <div className="boardui-data-grid__row boardui-data-grid__header" role="row" aria-rowindex={1} style={{ blockSize: ROW_HEIGHT }}>
            <div className="boardui-data-grid__row-number" role="columnheader" aria-label="行号" aria-colindex={1}>#</div>
            {columns.map((column, index) => (
              <div key={column.key} className="boardui-data-grid__heading" role="columnheader" aria-colindex={index + 2}
                data-numeric={column.key === 'quantity'}>{column.label}</div>
            ))}
          </div>
          <div className="boardui-data-grid__rows" role="rowgroup" style={{ blockSize: history.rows.length * ROW_HEIGHT }}>
            {visibleRows.map(row => (
              <div className="boardui-data-grid__row boardui-data-grid__body-row" role="row" aria-rowindex={row + 2}
                key={row} style={{ blockSize: ROW_HEIGHT, insetBlockStart: row * ROW_HEIGHT }}>
                <div className="boardui-data-grid__row-number" role="rowheader" aria-colindex={1}>{row + 1}</div>
                {columns.map((column, index) => {
                  const cell = { row, column: index };
                  const label = address(cell);
                  const active = activeAddress === label;
                  const edit = active ? draft : null;
                  const error = edit?.invalid ? QUANTITY_ERROR : (pasteErrorAddress === label ? pasteError?.message : undefined);
                  const selected = row >= firstRow && row <= lastRow && index >= firstColumn && index <= lastColumn;
                  return (
                    <div className="boardui-data-grid__cell" key={column.key} id={`${id}-${label}`}
                      role="gridcell" aria-colindex={index + 2} aria-selected={selected}
                      aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                      data-cell-address={label} data-active={active} data-numeric={column.key === 'quantity'}
                      data-invalid={error ? true : undefined} onPointerDown={event => startDrag(event, cell)}>
                      {edit ? (
                        <input ref={focusEditor} type="text" aria-label={`编辑 ${label} ${column.label}`}
                          inputMode={column.key === 'quantity' ? 'numeric' : undefined}
                          aria-invalid={edit.invalid || undefined} aria-describedby={edit.invalid ? errorId : undefined}
                          value={edit.text} onChange={event => setDraft({ ...edit, text: event.target.value, invalid: false })}
                          onKeyDown={event => handleEditorKey(event, edit)} onBlur={() => setDraft(null)} />
                      ) : <span className="boardui-data-grid__value">{history.rows[row][column.key]}</span>}
                      {error && <span id={errorId} className="boardui-data-grid__error" role="alert"
                        style={index === columns.length - 1 ? { insetInlineStart: 'auto', insetInlineEnd: 4 } : undefined}>
                        {error}
                      </span>}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
        <output className="boardui-data-grid__stats" role="status" aria-label="选区统计" aria-atomic="true">
          <strong>{rangeStart === rangeEnd ? rangeStart : `${rangeStart}:${rangeEnd}`}</strong>
          <span>计数 <b>{integerFormat.format(count)}</b></span>
          <span>合计 <b>{hasQuantity ? integerFormat.format(sum) : '—'}</b></span>
          <span>平均 <b>{hasQuantity ? averageFormat.format(sum / (lastRow - firstRow + 1)) : '—'}</b></span>
        </output>
      </div>
      <p id={hintId} className="boardui-data-grid__hint">拖动或 Shift + 方向键扩选，Enter 编辑或提交，Esc 取消。可从当前单元格粘贴表格文本。</p>
      <section className="boardui-data-grid__csv" id={previewId} aria-labelledby={`${previewId}-title`} hidden={!showCsv}>
        <div className="boardui-data-grid__toolbar">
          <h3 id={`${previewId}-title`}>CSV 预览</h3>
          <button type="button" aria-label="关闭 CSV 预览" onClick={closeCsv}>关闭</button>
        </div>
        <textarea ref={csvPreview} aria-label="CSV 内容" readOnly value={csv} wrap="off" spellCheck={false}
          onKeyDown={event => { if (event.key === 'Escape') closeCsv(); }} />
      </section>
    </div>
  );
}

export const dataGridCase: ReviewCase = {
  entryId: 84,
  caseId: 'data-grid',
  title: '批量编辑网格',
  render: ({ reducedMotion }) => <DataGrid reducedMotion={reducedMotion} />,
};
