import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectDirectory } from '../src/core/paths.js';
import { mediaFileResponse } from './fixtures/legacy-desktop/panel-media.js';

const policy = "default-src 'self'";

function fixture(t: TestContext, bytes: string) {
  const root = mkdtempSync(join(projectDirectory(process.cwd(), '.runtime', 'panel-tests'), 'media-'));
  const path = join(root, 'video.mp4');
  writeFileSync(path, bytes);
  t.after(() => { unlinkSync(path); rmdirSync(root); });
  return path;
}

function request(range?: string, options: RequestInit = {}) {
  return new Request('https://preview.test/video.mp4', { ...options, headers: range ? { Range: range } : {} });
}

test('local video returns the requested byte interval with its real length', async t => {
  const path = fixture(t, '0123456789abcdef');
  for (const [range, body, contentRange] of [
    ['bytes=2-5', '2345', 'bytes 2-5/16'],
    ['bytes=12-', 'cdef', 'bytes 12-15/16'],
    ['bytes=-3', 'def', 'bytes 13-15/16'],
    ['bytes=14-999', 'ef', 'bytes 14-15/16'],
    ['bytes=-999', '0123456789abcdef', 'bytes 0-15/16'],
    ['BYTES=0-0', '0', 'bytes 0-0/16'],
  ]) {
    const response = await mediaFileResponse(request(range), path, 'video/mp4', policy);
    assert.equal(response.status, 206, range);
    assert.equal(response.headers.get('content-range'), contentRange, range);
    assert.equal(response.headers.get('content-length'), String(body.length), range);
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-type'), 'video/mp4');
    assert.equal(response.headers.get('content-security-policy'), policy);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await response.text(), body, range);
  }
});

test('local video reports unsatisfied ranges and serves whole requests and metadata', async t => {
  const path = fixture(t, '0123456789abcdef');
  for (const range of ['bytes=16-', 'bytes=5-2', 'bytes=-0', `bytes=${'9'.repeat(40)}-`]) {
    const response = await mediaFileResponse(request(range), path, 'video/mp4', policy);
    assert.equal(response.status, 416, range);
    assert.equal(response.headers.get('content-range'), 'bytes */16');
    assert.equal(await response.text(), '');
  }
  for (const range of [undefined, 'unknown=0-1', 'bytes=0-1,5-6', 'bytes=-']) {
    const response = await mediaFileResponse(request(range), path, 'video/mp4', policy);
    assert.equal(response.status, 200, range);
    assert.equal(response.headers.get('content-length'), '16');
    assert.equal(await response.text(), '0123456789abcdef');
  }
  const head = await mediaFileResponse(request('bytes=2-5', { method: 'HEAD' }), path, 'video/mp4', policy);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '16');
  assert.equal(head.body, null);
  const empty = fixture(t, '');
  const whole = await mediaFileResponse(request(), empty, 'video/mp4', policy);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-length'), '0');
  assert.equal(await whole.text(), '');
  const range = await mediaFileResponse(request('bytes=0-'), empty, 'video/mp4', policy);
  assert.equal(range.status, 416);
  assert.equal(range.headers.get('content-range'), 'bytes */0');
});

test('local video streams in bounded chunks and stops when its request or reader closes', async t => {
  const path = fixture(t, '');
  const file = openSync(path, 'r+');
  try { ftruncateSync(file, 64 * 1024 * 1024); } finally { closeSync(file); }
  const response = await mediaFileResponse(request(), path, 'video/mp4', policy);
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert(first.value && first.value.byteLength > 0 && first.value.byteLength <= 64 * 1024);
  await reader.cancel();
  assert.deepEqual(await reader.read(), { done: true, value: undefined });
  const controller = new AbortController();
  const aborted = await mediaFileResponse(request(undefined, { signal: controller.signal }), path, 'video/mp4', policy);
  controller.abort();
  await assert.rejects(aborted.arrayBuffer(), { name: 'AbortError' });
});
