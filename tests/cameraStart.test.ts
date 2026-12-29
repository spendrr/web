import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelEarlyCamera, prepareCamera, startCameraEarly, takeCamera } from "../src/lib/ui/cameraStart";

// One object, like the browser's: its state changes under whoever holds it.
const permission = { state: "granted" };
let opened: { stopped: boolean }[];

beforeEach(() => {
  vi.useFakeTimers();
  permission.state = "granted";
  opened = [];
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.stubGlobal("navigator", {
    permissions: { query: async () => permission },
    mediaDevices: {
      getUserMedia: async () => {
        const track = { stopped: false, stop: () => void (track.stopped = true) };
        opened.push(track);
        return { getTracks: () => [track] };
      },
    },
  });
});
afterEach(() => {
  cancelEarlyCamera();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("the camera started by the press", () => {
  it("does nothing before the permission is known", async () => {
    startCameraEarly();
    await settle();
    expect(opened).toHaveLength(0);
  });

  it("is the one the scanner gets, opened once", async () => {
    await prepareCamera();
    startCameraEarly();
    startCameraEarly();
    await settle();
    const stream = await takeCamera();
    expect(opened).toHaveLength(1);
    expect(stream.getTracks()[0]).toBe(opened[0]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(opened[0].stopped).toBe(false);
  });

  it("is let go when the press was no tap", async () => {
    startCameraEarly();
    await vi.advanceTimersByTimeAsync(1000);
    expect(opened[0].stopped).toBe(true);
    startCameraEarly();
    await settle();
    cancelEarlyCamera();
    await settle();
    expect(opened[1].stopped).toBe(true);
  });

  it("never asks for permission: the scanner itself does", async () => {
    permission.state = "prompt";
    startCameraEarly();
    await settle();
    expect(opened).toHaveLength(0);
    await takeCamera();
    expect(opened).toHaveLength(1);
  });
});
