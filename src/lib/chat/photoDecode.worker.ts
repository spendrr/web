// Decodes a stranger's JPEG away from the page (jpeg-js is unmaintained and has
// no time guard, so a crafted file may spin for a long time). The page gives each
// job a deadline and terminates this worker when it passes; nothing here touches
// the network (its CSP is connect-src 'none') or the wallet.
import { decodePhoto } from "./photoDecode";
import type { PhotoDecodeReply, PhotoDecodeRequest } from "./photoDecodeProtocol";

const scope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void };

self.onmessage = (e: MessageEvent<PhotoDecodeRequest>) => {
  const { id, data, maxEdge } = e.data;
  const img = typeof data === "string" ? decodePhoto(data, typeof maxEdge === "number" && maxEdge > 0 && maxEdge <= 4096 ? maxEdge : 0) : null;
  if (!img) {
    scope.postMessage({ id, ok: false } satisfies PhotoDecodeReply);
    return;
  }
  const buffer = img.rgba.buffer as ArrayBuffer;
  scope.postMessage(
    { id, ok: true, width: img.width, height: img.height, fullWidth: img.fullWidth, fullHeight: img.fullHeight, rgba: img.rgba } satisfies PhotoDecodeReply,
    [buffer],
  );
};
