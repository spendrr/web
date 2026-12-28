// The camera for the QR scanner. Opening it is the slow part of the first scan and belongs to the phone, so it starts the
// moment a finger lands on the button (startCameraEarly) and not once the sheet is on the screen: the press, the
// scanner's code and its first render then run beside it instead of before it.

// The browser default is 640x480, where a dense Lightning invoice held at a
// comfortable distance gets 2-3 px per module. 4:3 like that default, so the
// square preview keeps its framing (a 16:9 mode crops the sensor and would
// look zoomed in); `ideal`, so a camera without the mode picks its closest.
const CAMERA_CONSTRAINTS: MediaTrackConstraints = {
  facingMode: { ideal: "environment" },
  width: { ideal: 1280 },
  height: { ideal: 960 },
  aspectRatio: { ideal: 4 / 3 },
};

// A press that never became a tap (the finger slid off, a scroll) lets go of the camera again after this.
const UNCLAIMED_MS = 900;

const open = (): Promise<MediaStream> => navigator.mediaDevices.getUserMedia({ video: CAMERA_CONSTRAINTS, audio: false });
const stop = (stream: MediaStream | null) => stream?.getTracks().forEach((t) => t.stop());

let early: { stream: Promise<MediaStream | null>; timer: number } | null = null;

// Whether the camera is allowed already, asked while the app is idle so that a press finds the answer. Browsers without
// the question (or without "camera" in it) leave it null: the scanner then opens the camera itself, as ever.
let permission: PermissionStatus | null = null;

export async function prepareCamera(): Promise<void> {
  try {
    permission ??= await navigator.permissions.query({ name: "camera" as PermissionName });
  } catch {
    // stays null
  }
}

// Only where the camera is allowed already: a press must never bring up a question.
export function startCameraEarly(): void {
  if (early || permission?.state !== "granted" || !navigator.mediaDevices?.getUserMedia) return;
  const stream = open().catch(() => null);
  const timer = window.setTimeout(cancelEarlyCamera, UNCLAIMED_MS);
  early = { stream, timer };
}

export function cancelEarlyCamera(): void {
  if (!early) return;
  window.clearTimeout(early.timer);
  void early.stream.then(stop);
  early = null;
}

// The scanner's stream: the one already on its way, or a new one.
export async function takeCamera(): Promise<MediaStream> {
  const started = early;
  early = null;
  if (started) {
    window.clearTimeout(started.timer);
    const stream = await started.stream;
    if (stream) return stream;
  }
  return open();
}
