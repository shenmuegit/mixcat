import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PixelIcon, type PixelIconName } from '../src/renderer/PixelIcon.js';

const render = (name: PixelIconName) => renderToStaticMarkup(createElement(PixelIcon, { name }));

test('PX-001 uses seven distinct 24 px navigation silhouettes', () => {
  const entries = ['folder', 'article', 'checklist', 'note', 'image', 'book', 'sliders'] as const;
  const paths = entries.map(name => {
    const svg = render(name);
    assert.match(svg, /width="24" height="24" viewBox="0 0 24 24"/);
    assert.match(svg, /fill="currentColor"/);
    assert.match(svg, /aria-hidden="true"/);
    const path = svg.match(/<path d="([^"]+)"/);
    assert(path, name);
    return path[1];
  });
  assert.equal(new Set(paths).size, entries.length);
});

test('PX-001 small action and status icons use their own integer grids', () => {
  for (const [name, size] of [
    ['drawer', 16], ['folder-small', 14], ['copy', 14], ['flag', 12], ['check', 12],
    ['copy-notice', 16], ['check-notice', 16], ['alert-notice', 16],
  ] as const) {
    const svg = render(name);
    assert(svg.includes(`width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"`), name);
    assert.doesNotMatch(svg, /\d+\.\d+(?=[^<]*"\/?>)/);
  }
});

test('PX-T01 preserves the bundled icon license', () => {
  const notice = readFileSync('public/licenses/Pixelarticons.txt', 'utf8');
  assert.match(notice, /^MIT License/);
  assert.match(notice, /Copyright \(c\) 2019 Gerrit Halfmann/);
  assert.match(notice, /THE SOFTWARE IS PROVIDED "AS IS"/);
});
