// Whether this device has confirmed the gesture guide (GuideSheet): Settings stops offering it then.
const STORAGE_KEY = "btc-wallet:guide-read";

export function isGuideRead(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markGuideRead(): void {
  try {
    localStorage.setItem(STORAGE_KEY, "1");
  } catch {
    // storage unavailable: the row stays
  }
}
