// When the setup sheet opens by itself (docs/setup-sheet-design.md, Entry points): once after onboarding and once on
// the first open of a Home Screen install, never on a schedule. "After onboarding" is kept until it has really been
// shown, so hints that outlast the first session only delay it.
const KEY = "spendrr-setup";

type Stored = { afterOnboarding?: boolean; homeShown?: boolean };

function read(): Stored {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === "object" ? (v as Stored) : {};
  } catch {
    return {};
  }
}

function write(v: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // storage blocked: the sheet just does not open by itself
  }
}

export function markSetupAfterOnboarding(): void {
  const v = read();
  if (!v.afterOnboarding) write({ ...v, afterOnboarding: true });
}

export function setupAutoOpenDue(standalone: boolean): boolean {
  const v = read();
  return v.afterOnboarding === true || (standalone && v.homeShown !== true);
}

export function markSetupAutoOpened(standalone: boolean): void {
  const v = read();
  write({ ...v, afterOnboarding: false, ...(standalone ? { homeShown: true } : {}) });
}
