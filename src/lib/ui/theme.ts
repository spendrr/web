import { useSyncExternalStore } from "react";
import { crossfadeScreen } from "./crossfade";

export type ThemePreference = "system" | "light" | "dark";

const STORAGE_KEY = "btc-wallet-theme";

// Must match index.html's static <meta name="theme-color"> values (those
// only cover the instant-first-paint case, before this module runs).
const DARK_THEME_COLOR = "#0c0c0e";
const LIGHT_THEME_COLOR = "#f3f3f4";

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

export function getThemePreference(): ThemePreference {
  const v = localStorage.getItem(STORAGE_KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function resolvedTheme(pref: ThemePreference): "light" | "dark" {
  return pref === "system" ? (darkMediaQuery.matches ? "dark" : "light") : pref;
}

// An installed PWA's status bar color follows the *live* theme-color meta
// tag, not just the manifest's static theme_color (that one only matters
// for the splash screen / before this runs). Android then picks status-bar
// icon contrast for that color — if this never tracks the actual on-screen
// theme (e.g. stays on index.html's static media-query tags while the user
// has an explicit in-app override, or the system theme flips while the app
// is open), the icons can end up invisible against the real background.
function syncThemeColorMeta(pref: ThemePreference): void {
  const theme = resolvedTheme(pref);
  syncManifestCookie(theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  meta.setAttribute("content", theme === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
}

// The Android system bars of an installed app take their colour from the
// manifest, which the browser fetches itself, so it cannot see the in-app
// theme. This cookie carries the theme actually on screen; index.html links
// the manifest with crossorigin="use-credentials" so the cookie goes along,
// and a Cloudflare URL Rewrite rule on the zone serves /manifest-dark.json
// for /manifest.json when it says dark (public/_headers). Nothing else reads
// it. Renaming it or its values breaks that rule.
const MANIFEST_SCHEME_COOKIE = "spendrr_scheme";

function syncManifestCookie(theme: "light" | "dark"): void {
  document.cookie = `${MANIFEST_SCHEME_COOKIE}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`;
}

// For what is drawn in colours of its own and cannot take them from CSS (the avatars).
const themeListeners = new Set<() => void>();

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  darkMediaQuery.addEventListener("change", listener);
  return () => {
    themeListeners.delete(listener);
    darkMediaQuery.removeEventListener("change", listener);
  };
}

function isDarkOnScreen(): boolean {
  const set = document.documentElement.getAttribute("data-theme");
  return set ? set === "dark" : darkMediaQuery.matches;
}

export const useDarkTheme = (): boolean => useSyncExternalStore(subscribeTheme, isDarkOnScreen);

export function applyTheme(pref: ThemePreference): void {
  const root = document.documentElement;
  if (pref === "system") {
    root.removeAttribute("data-theme");
  } else {
    root.setAttribute("data-theme", pref);
  }
  syncThemeColorMeta(pref);
  themeListeners.forEach((listener) => listener());
}

// Only a user's own switch in Settings fades; the first paint and an OS flip
// stay instant. The class lives just long enough for the colours to settle, so
// it never slows hover or press transitions the rest of the time (see
// .theme-fading in App.css).
const FADE_MS = 450;
let fadeTimer: ReturnType<typeof setTimeout> | undefined;

function fadeThemeChange(): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const root = document.documentElement;
  root.classList.add("theme-fading");
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => root.classList.remove("theme-fading"), FADE_MS);
}

// `crossfade: false` for a screen whose control has to stay live and move while the colours change: a view
// transition blocks every tap until it ends.
export function setThemePreference(pref: ThemePreference, { crossfade = true } = {}): void {
  if (pref === "system") {
    localStorage.removeItem(STORAGE_KEY);
  } else {
    localStorage.setItem(STORAGE_KEY, pref);
  }
  // One crossfade of the whole screen (crossfade.ts). The per-element colour
  // transitions of fadeThemeChange repaint every element and shadow each frame.
  if (crossfade && crossfadeScreen(() => applyTheme(pref))) return;
  fadeThemeChange();
  applyTheme(pref);
}

// Keeps the status bar in sync if the OS theme flips while the app is open
// and the user hasn't overridden it in Settings.
darkMediaQuery.addEventListener("change", () => {
  if (getThemePreference() === "system") syncThemeColorMeta("system");
});
