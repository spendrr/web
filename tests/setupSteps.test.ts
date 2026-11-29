import { describe, expect, it } from "vitest";
import {
  computeSetupSteps,
  isSetupFinished,
  nextSetupStep,
  setupHomeRow,
  setupWorthAutoOpen,
  type SetupInput,
  type SetupStep,
} from "../src/lib/setup/setupSteps";

const base: SetupInput = {
  name: null,
  seedBackedUp: false,
  passwordVault: false,
  iosDevice: false,
  standalone: false,
  storage: "best-effort",
  notify: { enabled: false, permission: "default", pushSupported: true },
};

const state = (steps: SetupStep[], id: SetupStep["id"]) => steps.find((s) => s.id === id)!.state;

describe("computeSetupSteps", () => {
  it("keeps the agreed order, Lightning address first", () => {
    expect(computeSetupSteps(base).map((s) => s.id)).toEqual(["ln", "seed", "install", "notify", "password"]);
  });

  it("a fresh desktop wallet has everything to do", () => {
    const steps = computeSetupSteps(base);
    expect(steps.every((s) => s.state === "todo")).toBe(true);
    expect(steps.find((s) => s.id === "install")).toMatchObject({ kind: "persist" });
  });

  describe("Lightning address", () => {
    it("is done only with a name and the address on", () => {
      expect(state(computeSetupSteps({ ...base, name: { lnAddress: true } }), "ln")).toBe("done");
      expect(state(computeSetupSteps({ ...base, name: { lnAddress: false } }), "ln")).toBe("todo");
    });

    it("is never offered while the registry answer is unknown", () => {
      expect(state(computeSetupSteps({ ...base, name: "unknown" }), "ln")).toBe("unknown");
    });
  });

  describe("install", () => {
    it("on an iOS tab waits for the backup, the installed app starts empty", () => {
      const ios = { ...base, iosDevice: true };
      expect(computeSetupSteps(ios).find((s) => s.id === "install")).toMatchObject({ kind: "home", state: "blocked" });
      expect(state(computeSetupSteps({ ...ios, seedBackedUp: true }), "install")).toBe("todo");
    });

    it("on iOS is done only by the Home Screen app, persist() does not count", () => {
      expect(state(computeSetupSteps({ ...base, iosDevice: true, seedBackedUp: true, storage: "persisted" }), "install")).toBe(
        "todo",
      );
      expect(state(computeSetupSteps({ ...base, iosDevice: true, standalone: true }), "install")).toBe("done");
    });

    it("elsewhere is a storage request, done once granted or not applicable", () => {
      expect(state(computeSetupSteps({ ...base, storage: "persisted" }), "install")).toBe("done");
      expect(state(computeSetupSteps({ ...base, storage: "unsupported" }), "install")).toBe("done");
      expect(state(computeSetupSteps({ ...base, standalone: true }), "install")).toBe("done");
    });
  });

  describe("notifications", () => {
    it("are blocked in an iOS tab and open in the installed app", () => {
      expect(state(computeSetupSteps({ ...base, iosDevice: true }), "notify")).toBe("blocked");
      expect(state(computeSetupSteps({ ...base, iosDevice: true, standalone: true }), "notify")).toBe("todo");
    });

    it("are unavailable, not nagged, when denied or unsupported", () => {
      const denied = { ...base, notify: { ...base.notify, permission: "denied" as const } };
      expect(state(computeSetupSteps(denied), "notify")).toBe("unavailable");
      const noPush = { ...base, notify: { ...base.notify, pushSupported: false } };
      expect(state(computeSetupSteps(noPush), "notify")).toBe("unavailable");
    });

    it("count as done when on, whatever else", () => {
      const on = { ...base, iosDevice: true, notify: { ...base.notify, enabled: true } };
      expect(state(computeSetupSteps(on), "notify")).toBe("done");
    });
  });

  it("password is done by a password vault only", () => {
    expect(state(computeSetupSteps({ ...base, passwordVault: true }), "password")).toBe("done");
  });
});

describe("next step, finished, home row", () => {
  it("Pokračovat opens the first step that can be done now", () => {
    const steps = computeSetupSteps({ ...base, iosDevice: true, name: { lnAddress: true } });
    expect(nextSetupStep(steps)?.id).toBe("seed");
  });

  it("blocked steps are not finished, and there is no next step for them", () => {
    const steps: SetupStep[] = [
      { id: "ln", state: "done" },
      { id: "seed", state: "done" },
      { id: "install", state: "done", kind: "home" },
      { id: "notify", state: "blocked" },
      { id: "password", state: "done" },
    ];
    expect(nextSetupStep(steps)).toBeNull();
    expect(isSetupFinished(steps)).toBe(false);
  });

  it("the home row names the backup while it is missing, then the rest", () => {
    expect(setupHomeRow(computeSetupSteps(base))).toEqual({ kind: "backup" });
    expect(setupHomeRow(computeSetupSteps({ ...base, seedBackedUp: true }))).toEqual({ kind: "finish" });
  });

  it("the home row goes away when only unavailable steps are left", () => {
    const steps = computeSetupSteps({
      ...base,
      name: { lnAddress: true },
      seedBackedUp: true,
      passwordVault: true,
      storage: "persisted",
      notify: { ...base.notify, permission: "denied" },
    });
    expect(isSetupFinished(steps)).toBe(true);
    expect(setupHomeRow(steps)).toBeNull();
  });

  it("an unknown name alone does not bring the home row back", () => {
    const steps = computeSetupSteps({
      ...base,
      name: "unknown",
      seedBackedUp: true,
      passwordVault: true,
      storage: "persisted",
      notify: { ...base.notify, enabled: true },
    });
    expect(setupHomeRow(steps)).toBeNull();
    expect(setupHomeRow(computeSetupSteps({ ...base, name: "unknown", seedBackedUp: true }))).toEqual({
      kind: "finish",
    });
  });

  it("opens by itself only while the backup, the install or the reminder is open", () => {
    expect(setupWorthAutoOpen(computeSetupSteps(base))).toBe(true);
    const rest = computeSetupSteps({
      ...base,
      seedBackedUp: true,
      storage: "persisted",
      notify: { ...base.notify, enabled: true },
    });
    expect(state(rest, "ln")).toBe("todo");
    expect(state(rest, "password")).toBe("todo");
    expect(setupWorthAutoOpen(rest)).toBe(false);
  });
});
