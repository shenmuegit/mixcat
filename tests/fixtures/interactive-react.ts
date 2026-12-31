import assert from 'node:assert/strict';
import React, { createElement, type ReactElement, type ReactNode } from 'react';

export interface VNode {
  type: unknown;
  props: Record<string, any>;
  children: (VNode | string)[];
}

export function mountInteractive(buildElement: () => ReactElement, options: { runEffects?: boolean } = {}) {
  const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooksByComponent = new Map<string, any[]>();
  const pendingEffects: (() => void)[] = [];

  function evaluate(node: ReactNode, path: string, contexts: Map<any, any>): (VNode | string)[] {
    if (node == null || typeof node === 'boolean') return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) return node.flatMap((child, index) => evaluate(child, `${path}.${index}`, contexts));
    if (typeof node !== 'object') return [];
    if ((node as any).$$typeof === Symbol.for('react.portal')) {
      return evaluate((node as any).children, `${path}/portal`, contexts);
    }
    if (!('type' in node)) return [];
    const element = node as ReactElement<any>;
    const keyPart = element.key != null ? String(element.key) : '';
    const nextPath = `${path}/${typeof element.type === 'function' ? (element.type.name || 'fn') : String(element.type)}[${keyPart}]`;
    if (element.type === React.Fragment) return evaluate(element.props.children, nextPath, contexts);
    if (typeof element.type === 'object' && element.type !== null && '$$typeof' in element.type) {
      const symbol = (element.type as any).$$typeof;
      if (symbol === Symbol.for('react.context') || symbol === Symbol.for('react.provider')) {
        const ctx = (element.type as any)._context ?? element.type;
        const nextContexts = new Map(contexts);
        nextContexts.set(ctx, element.props.value);
        return evaluate(element.props.children, nextPath, nextContexts);
      }
      if (symbol === Symbol.for('react.forward_ref')) {
        return evaluateComponent((props: any) => (element.type as any).render(props, element.props.ref ?? null), element.props, nextPath, contexts);
      }
      if (symbol === Symbol.for('react.memo')) {
        return evaluate(createElement((element.type as any).type, element.props), nextPath, contexts);
      }
    }
    if (typeof element.type === 'function') {
      return evaluateComponent(element.type as (props: any) => ReactNode, element.props, nextPath, contexts);
    }
    const children = evaluate(element.props.children, nextPath, contexts);
    return [{ type: element.type, props: element.props, children }];
  }

  function evaluateComponent(fn: (props: any) => ReactNode, props: any, path: string, contexts: Map<any, any>): (VNode | string)[] {
    const slots = hooksByComponent.get(path) ?? [];
    hooksByComponent.set(path, slots);
    let cursor = 0;
    const prev = internals.H;
    internals.H = {
      useState(initial: any) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial;
        const setState = (updater: any) => {
          slots[idx] = typeof updater === 'function' ? updater(slots[idx]) : updater;
        };
        return [slots[idx], setState];
      },
      useReducer(reducer: any, initialArg: any, init?: any) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = init ? init(initialArg) : initialArg;
        const dispatch = (action: any) => { slots[idx] = reducer(slots[idx], action); };
        return [slots[idx], dispatch];
      },
      useRef(initial: any) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = { current: initial };
        return slots[idx];
      },
      useMemo(create: () => any, deps?: readonly any[]) {
        const idx = cursor++;
        const prevEntry = slots[idx];
        if (!prevEntry || !deps || !prevEntry.deps || deps.some((d, i) => !Object.is(d, prevEntry.deps[i]))) {
          slots[idx] = { value: create(), deps };
        }
        return slots[idx].value;
      },
      useCallback(cb: any, deps?: readonly any[]) {
        return this.useMemo(() => cb, deps);
      },
      useContext(ctx: any) {
        return contexts.has(ctx) ? contexts.get(ctx) : ctx._currentValue;
      },
      useId() {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = `r-${path.length}-${idx}`;
        return slots[idx];
      },
      useSyncExternalStore(_sub: any, getSnapshot: () => any) {
        return getSnapshot();
      },
      useEffect(create: () => void | (() => void), deps?: readonly any[]) {
        const idx = cursor++;
        if (!options.runEffects) return;
        const prevEntry = slots[idx];
        if (!prevEntry || !deps || !prevEntry.deps || deps.some((d, i) => !Object.is(d, prevEntry.deps[i]))) {
          pendingEffects.push(() => {
            if (typeof prevEntry?.cleanup === 'function') prevEntry.cleanup();
            const cleanup = create();
            slots[idx] = { deps, cleanup };
          });
        }
      },
      useLayoutEffect() {},
      useInsertionEffect() {},
      useImperativeHandle(ref: any, create: () => any) {
        if (!ref) return;
        const handle = create();
        if (typeof ref === 'function') ref(handle);
        else if (typeof ref === 'object') ref.current = handle;
      },
      useDebugValue() {},
      useTransition() { return [false, (cb: () => void) => cb()]; },
      useDeferredValue(val: any) { return val; },
      useOptimistic(val: any) { return [val, () => {}]; },
    };
    try {
      const rendered = fn(props);
      const vnode: VNode = { type: fn, props, children: evaluate(rendered, path, contexts) };
      return [vnode];
    } finally {
      internals.H = prev;
    }
  }

  let roots: (VNode | string)[] = [];
  function render() {
    roots = evaluate(buildElement(), 'root', new Map());
    while (pendingEffects.length) {
      const batch = pendingEffects.splice(0);
      for (const run of batch) run();
    }
    return roots;
  }
  render();

  function textOf(node: VNode | string): string {
    return typeof node === 'string' ? node : node.children.map(textOf).join('');
  }

  function findAll(predicate: (node: VNode) => boolean): VNode[] {
    const matches: VNode[] = [];
    const visit = (nodes: (VNode | string)[]) => {
      for (const item of nodes) {
        if (typeof item === 'string') continue;
        if (predicate(item)) matches.push(item);
        visit(item.children);
      }
    };
    visit(roots);
    return matches;
  }

  function findButton(label: string): VNode {
    const btn = findAll(n => n.type === 'button' && (textOf(n).trim() === label || n.props['aria-label'] === label))[0];
    assert.ok(btn, `Expected button "${label}" to exist`);
    return btn;
  }

  return { render, findAll, findButton, textOf };
}
