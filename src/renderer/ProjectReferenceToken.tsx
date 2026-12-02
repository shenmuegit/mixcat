import { markdownLanguage } from '@codemirror/lang-markdown';
import { StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { Lexer, marked } from 'marked';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseItemReference, type ItemKind, type ItemReference } from '../shared/project-items';
import { Icon } from './Icon';

export const referenceIcon = (kind: ItemKind) => kind === 'document' ? 'note' : 'nodes';

export function projectReferenceIconElement(kind: ItemKind) {
  const template = document.createElement('template');
  template.innerHTML = renderToStaticMarkup(<Icon name={referenceIcon(kind)} size={16} />);
  return template.content.firstElementChild!;
}

export class ProjectReferenceToken extends WidgetType {
  constructor(readonly reference: ItemReference, readonly label: string, readonly selected: boolean) { super(); }

  eq(other: ProjectReferenceToken) {
    return this.reference.id === other.reference.id && this.reference.kind === other.reference.kind &&
      this.reference.projectId === other.reference.projectId && this.label === other.label && this.selected === other.selected;
  }

  toDOM() {
    const token = document.createElement('span');
    token.className = 'project-reference-token';
    token.dataset.referenceId = this.reference.id;
    token.title = this.label;
    token.toggleAttribute('data-selected', this.selected);
    const label = document.createElement('span');
    label.textContent = this.label;
    token.append(projectReferenceIconElement(this.reference.kind), label);
    return token;
  }
}

function decodeProjectReferences(source: string, projectId: string, definitions: string) {
  const lexer = new Lexer();
  if (definitions.includes(']:')) lexer.tokens.links = marked.lexer(definitions).links;
  return (node: SyntaxNode) => {
    if (node.name !== 'Link' && node.name !== 'Autolink') return null;
    const raw = source.slice(node.from, node.to);
    const tokens = lexer.inlineTokens(raw), token = tokens[0];
    if (tokens.length !== 1 || token.type !== 'link') return null;
    const reference = parseItemReference(token.href);
    if (reference?.projectId !== projectId) return null;
    const label = token.text.replace(/\\([\\[\]])/g, '$1').replace(/\s*\n\s*/g, ' ');
    return { reference, label, href: token.href };
  };
}

export function projectReferenceDecorator(source: string, projectId: string, definitions: string) {
  const decode = decodeProjectReferences(source, projectId, definitions);
  return (node: SyntaxNode, selected: boolean): Range<Decoration> | null => {
    const match = decode(node);
    if (!match) return null;
    return Decoration.replace({ widget: new ProjectReferenceToken(match.reference, match.label, selected) }).range(node.from, node.to);
  };
}

export function projectReferenceCopy(projectId: string) {
  return EditorView.clipboardOutputFilter.of((text, state) => {
    const source = state.doc.toString();
    if (!source.includes(']:') || !text.includes('[') || state.selection.ranges.length !== 1) return text;
    const selection = state.selection.main;
    const { from, to } = selection.empty ? state.doc.lineAt(selection.head) : selection;
    const selectedText = state.sliceDoc(from, to);
    if (text !== selectedText && (!selection.empty || text !== selectedText + state.lineBreak)) return text;
    const decode = decodeProjectReferences(source, projectId, source);
    const replacements: { from: number; to: number; link: string }[] = [];
    markdownLanguage.parser.parse(source).iterate({ from, to, enter(node) {
      if (node.name !== 'Link' || node.from < from || node.to > to || node.node.getChild('URL')) return;
      const match = decode(node.node);
      if (!match) return;
      const label = match.label.replace(/[\\[\]]/g, '\\$&');
      replacements.push({ from: node.from - from, to: node.to - from, link: '[' + label + '](' + match.href + ')' });
      return false;
    } });
    for (const { from, to, link } of replacements.reverse()) text = text.slice(0, from) + link + text.slice(to);
    return text;
  });
}

export function projectReferenceTokens(projectId: string) {
  function decorate(state: EditorState) {
    const source = state.doc.toString();
    if (!/mixcat/i.test(source)) return Decoration.none;
    const ranges: Range<Decoration>[] = [];
    const addReference = projectReferenceDecorator(source, projectId, source);
    markdownLanguage.parser.parse(source).iterate({ enter(node) {
      if (node.name !== 'Link' && node.name !== 'Autolink') return;
      const selected = state.selection.ranges.some(range => !range.empty && range.from <= node.from && range.to >= node.to);
      const token = addReference(node.node, selected);
      if (token) { ranges.push(token); return false; }
    } });
    return Decoration.set(ranges, true);
  }
  const field = StateField.define({ create: decorate, update: (ranges, transaction) =>
    transaction.docChanged || transaction.selection ? decorate(transaction.state) : ranges });
  return [field, EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field)), projectReferenceCopy(projectId)];
}

export function deleteReferenceBefore(view: EditorView) {
  const { head, empty } = view.state.selection.main;
  if (!empty || head === 0 || view.state.readOnly || view.composing) return false;
  const end = view.state.sliceDoc(head - 1, head) === ' ' ? head - 1 : head;
  let start: number | undefined;
  for (const atomic of view.state.facet(EditorView.atomicRanges)) {
    atomic(view).between(Math.max(0, end - 1), end, (from, to, range) => {
      if (to === end && range.spec.widget instanceof ProjectReferenceToken) start = from;
    });
  }
  if (start === undefined) return false;
  view.dispatch({ changes: { from: start, to: head }, selection: { anchor: start }, userEvent: 'delete.backward', scrollIntoView: true });
  return true;
}
