export interface PhotoDecodeRequest {
  id: number;
  data: string;
  // Scale down to this long side (0: the picture's own size).
  maxEdge: number;
}

export type PhotoDecodeReply =
  | { id: number; ok: false }
  | { id: number; ok: true; width: number; height: number; fullWidth: number; fullHeight: number; rgba: Uint8ClampedArray };
