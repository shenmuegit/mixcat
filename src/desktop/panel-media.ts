import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';

// PanelHost validates the project path before handing a media request here.
export async function mediaFileResponse(request: Request, path: string, type: string, policy: string): Promise<Response> {
  request.signal.throwIfAborted();
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw Error('媒体文件不可读取。');
    const size = stat.size;
    const headers = new Headers({
      'Content-Type': type,
      'Content-Length': String(size),
      'Accept-Ranges': 'bytes',
      'Content-Security-Policy': policy,
      'X-Content-Type-Options': 'nosniff',
    });
    const range = request.method === 'GET' ? /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('range')?.trim() ?? '') : null;
    let start = 0, end = size - 1, status = 200;
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), end);
      } else start = Math.max(size - Number(range[2]), 0);
      if (start > end || start >= size) {
        headers.set('Content-Range', `bytes */${size}`);
        headers.set('Content-Length', '0');
        await file.close();
        return new Response(null, { status: 416, headers });
      }
      status = 206;
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
      headers.set('Content-Length', String(end - start + 1));
    }
    if (request.method === 'HEAD' || size === 0) {
      await file.close();
      return new Response(null, { status, headers });
    }
    const stream = file.createReadStream({ start, end, autoClose: true, signal: request.signal });
    const body = Readable.toWeb(stream, {
      strategy: { highWaterMark: stream.readableHighWaterMark, size: chunk => chunk.byteLength },
    }) as ReadableStream<Uint8Array>;
    return new Response(body, { status, headers });
  } catch (error) {
    await file.close();
    throw error;
  }
}
