// The setup sheet's steps (issue #285, docs/setup-sheet-design.md), computed from real state only, never from "the
// user tapped it": a step finished elsewhere (Settings, onboarding, another device for the name) shows as done.
// Pure: the caller reads storage, permissions and the name registry and passes snapshots in.

export type SetupStepId = "ln" | "seed" | "install" | "notify" | "password";

// "blocked": cannot be done here yet (install before the backup on iOS, notifications in an iOS browser tab).
// "unavailable": nothing the user can do (no push, notifications denied in the browser); never nagged.
// "unknown": not known yet (the name read is pending or failed); never offered, so a failed read can't lead to a
// second registration on top of a real one.
export type SetupStepState = "done" | "todo" | "blocked" | "unavailable" | "unknown";

// How the install step is done: the Home Screen on iOS (ITP deletes a tab's storage after 7 days whatever persist()
// says), a persistent storage request everywhere else.
export type InstallKind = "home" | "persist";

export type SetupStep =
  | { id: "install"; state: SetupStepState; kind: InstallKind }
  | { id: Exclude<SetupStepId, "install">; state: SetupStepState };

export const SETUP_ORDER: SetupStepId[] = ["ln", "seed", "install", "notify", "password"];

export interface SetupInput {
  // The registry's answer: null = no name, "unknown" = not read yet or the read failed.
  name: { lnAddress: boolean } | null | "unknown";
  seedBackedUp: boolean;
  // A password vault exists (not the passwordless device vault).
  passwordVault: boolean;
  iosDevice: boolean;
  standalone: boolean;
  storage: "persisted" | "best-effort" | "unsupported";
  notify: {
    enabled: boolean;
    permission: NotificationPermission | "unsupported";
    pushSupported: boolean;
  };
}

export function computeSetupSteps(input: SetupInput): SetupStep[] {
  const iosTab = input.iosDevice && !input.standalone;

  const ln: SetupStepState =
    input.name === "unknown" ? "unknown" : input.name !== null && input.name.lnAddress ? "done" : "todo";

  // The installed iOS app starts empty and is restored from the seed, so the backup comes first there.
  let install: SetupStep;
  if (input.iosDevice) {
    install = {
      id: "install",
      kind: "home",
      state: input.standalone ? "done" : input.seedBackedUp ? "todo" : "blocked",
    };
  } else {
    install = {
      id: "install",
      kind: "persist",
      state: input.standalone || input.storage !== "best-effort" ? "done" : "todo",
    };
  }

  let notify: SetupStepState;
  if (input.notify.enabled) notify = "done";
  else if (iosTab) notify = "blocked";
  else if (!input.notify.pushSupported || input.notify.permission === "denied" || input.notify.permission === "unsupported")
    notify = "unavailable";
  else notify = "todo";

  return [
    { id: "ln", state: ln },
    { id: "seed", state: input.seedBackedUp ? "done" : "todo" },
    install,
    { id: "notify", state: notify },
    { id: "password", state: input.passwordVault ? "done" : "todo" },
  ];
}

// What "Pokračovat" opens: the first step that can be done now, in order.
export function nextSetupStep(steps: SetupStep[]): SetupStep | null {
  return steps.find((s) => s.state === "todo") ?? null;
}

// Nothing left that the user could still do, now or later. Blocked steps are not finished.
export function isSetupFinished(steps: SetupStep[]): boolean {
  return steps.every((s) => s.state === "done" || s.state === "unavailable");
}

// The home screen line. While the seed is not backed up it names the backup and its button opens the backup itself
// (the one thing that cannot wait), so the line never says one thing and opens another; otherwise it opens the sheet.
export type SetupHomeRow = { kind: "backup" } | { kind: "finish" } | null;

export function setupHomeRow(steps: SetupStep[]): SetupHomeRow {
  if (isSetupFinished(steps)) return null;
  if (steps.some((s) => s.id === "seed" && s.state === "todo")) return { kind: "backup" };
  // A step that is only unknown (the name read is pending or failed) is no reason to say the setup is unfinished.
  if (steps.every((s) => s.state === "done" || s.state === "unavailable" || s.state === "unknown")) return null;
  return { kind: "finish" };
}

// How far it is, for the same line: a step that cannot be done here does not count.
export function setupProgress(steps: SetupStep[]): { done: number; total: number } {
  const usable = steps.filter((s) => s.state !== "unavailable");
  return { done: usable.filter((s) => s.state === "done").length, total: usable.length };
}

// The sheet opens by itself (after onboarding, on the first Home Screen open) only for what protects the money: the
// backup, the install and the expiry reminder. With only the Lightning address or the password left it waits for the
// home row.
export function setupWorthAutoOpen(steps: SetupStep[]): boolean {
  return steps.some((s) => (s.id === "seed" || s.id === "install" || s.id === "notify") && s.state === "todo");
}
