import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mediaFileResponse } from '../../../../tests/fixtures/legacy-desktop/panel-media.js';

const root = process.argv[2];
const path = join(root, 'media.bin');
writeFileSync(path, Buffer.from('0123456789'));
const cases: unknown[] = [];
for (const size of [0, 10]) {
  writeFileSync(path, Buffer.from('0123456789').subarray(0, size));
  for (const method of ['GET', 'HEAD']) for (const range of [null, 'bytes=0-3', 'bytes=4-', 'bytes=-3', 'bytes=0-999', 'bytes=99-', 'bytes=7-2', 'bytes=-0', 'bytes=-99', 'bytes=-', 'items=0-3', 'bytes=0-1,3-4', 'BYTES=01-03', 'bytes=9007199254740992-', 'bytes=0-9007199254740992']) {
    const response = await mediaFileResponse(new Request('http://localhost/media', {method, headers: range ? {range} : {}}), path, 'video/mp4', 'test-policy');
    cases.push({size, method, range, status: response.status, length: response.headers.get('content-length'), contentRange: response.headers.get('content-range'), body: await response.text()});
  }
}
process.stdout.write(JSON.stringify(cases));
