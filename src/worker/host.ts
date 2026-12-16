/**
 * The worker side of the protocol (ARCHITECTURE.md §6.3), independent of the
 * transport: `createHost(post)` returns the message handler. The module worker
 * (`./main.ts`) wires it to `self`; the inline path (`./inline.ts`) to a
 * same-thread port. Messages: `MainToWorker` in, `WorkerToMain` out (src/types.ts).
 *
 * Frames are handled one at a time (the tracker keeps one in flight). Every
 * `frame` message gets exactly one reply: `result`, `fallback` or `error`, so
 * the tracker's in-flight flag always clears. A control message that fails
 * (`init`, `board`, `intrinsics`) changes nothing and is answered with an
 * `error` without a `frameId`: the handler never rejects, so a transport
 * that chains messages on one promise keeps going.
 */
import type { MainToWorker, WorkerToMain } from '../types.js';
import { FrameReader, type VideoFrameLike } from './frame.js';
import { FrameProcessor, type Stages } from './process.js';

export type Post = (msg: WorkerToMain, transfer?: Transferable[]) => void;

export function createHost(post: Post, stages: Stages): (msg: MainToWorker) => Promise<void> {
  let processor: FrameProcessor | null = null;
  const reader = new FrameReader();

  return async (msg) => {
    if (msg.type === 'frame') return frame(msg);
    try {
      control(msg);
    } catch (e) {
      post({ type: 'error', code: 'unknown', message: e instanceof Error ? e.message : String(e) });
    }
  };

  function control(msg: Exclude<MainToWorker, { type: 'frame' }>): void {
    switch (msg.type) {
      case 'init':
        processor = new FrameProcessor(
          stages,
          msg.boards ?? [msg.board],
          msg.intrinsics,
          msg.options,
        );
        post({ type: 'ready' });
        return;
      case 'board':
        // `boards` (setBoards): the same boards keep their state; only `board`
        // (setBoard): everything starts afresh, as in matar 0.3.0 (§6.5)
        if (msg.boards) processor?.setBoards(msg.boards);
        else processor?.setBoard(msg.board);
        return;
      case 'intrinsics':
        processor?.setIntrinsics(msg.intrinsics, msg.source);
        return;
      case 'dispose':
        processor = null;
        return;
    }
  }

  async function frame(msg: Extract<MainToWorker, { type: 'frame' }>): Promise<void> {
    const { frameId, timestampMs } = msg;
    const vf = msg.videoFrame as (VideoFrameLike & { close(): void }) | undefined;
    try {
      if (!processor) throw new Error('matar: frame before init');
      const t0 = now();
      if (vf) {
        const read = await reader.read(vf, msg);
        if (read === 'opaque') {
          post({ type: 'fallback', frameId, reason: 'opaque-frame' });
          return;
        }
        const { result, intrinsics } = processor.process(
          read.image,
          frameId,
          timestampMs,
          read.info,
          now() - t0,
          msg.screenAngleDeg,
          typeof vf.timestamp === 'number' ? vf.timestamp / 1000 : undefined,
        );
        postResult(post, result, intrinsics);
      } else if (msg.gray) {
        const g = msg.gray;
        const image = { width: g.width, height: g.height, data: new Uint8Array(g.data) };
        const { result, intrinsics } = processor.process(
          image,
          frameId,
          timestampMs,
          {
            path: 'canvas',
            format: null,
            codedWidth: g.width,
            codedHeight: g.height,
            rotationDeg: 0,
          },
          0,
          msg.screenAngleDeg,
        );
        result.returned = g.data;
        postResult(post, result, intrinsics);
      } else {
        throw new Error('matar: frame message without videoFrame or gray');
      }
    } catch (e) {
      post({
        type: 'error',
        code: 'unknown',
        message: e instanceof Error ? e.message : String(e),
        frameId,
      });
    } finally {
      vf?.close();
    }
  }
}

function postResult(
  post: Post,
  result: Extract<WorkerToMain, { type: 'result' }>,
  intrinsics: Extract<WorkerToMain, { type: 'intrinsics' }> | null,
): void {
  const transfer: Transferable[] = [];
  if (result.returned) transfer.push(result.returned);
  if (result.thumbnail) transfer.push(result.thumbnail.data);
  // the result first: it carries the intrinsics this frame was solved with and
  // their source, from before the frame updated the estimate; posted after the
  // update, it would put the tracker's focal source back to 'prior'
  post(result, transfer);
  if (intrinsics) post(intrinsics);
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
