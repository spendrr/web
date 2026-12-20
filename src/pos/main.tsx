import { createRoot } from "react-dom/client";
import "../fonts.css";
import "../index.css";
import "../design-v2.css";
import "../App.css";
import "../components/Dashboard.css";
import "../components/UtilityHub.css";
import "../components/Welcome.css";
import "./pos-web.css";
import { applyTheme, getThemePreference } from "../lib/ui/theme";
import { applyColorTheme, getColorTheme } from "../lib/ui/colorTheme";
import { applyDesignVersion } from "../lib/ui/designVersion";
import PosWeb from "./PosWeb";

applyTheme(getThemePreference());
applyColorTheme(getColorTheme());
applyDesignVersion("v2");

createRoot(document.getElementById("root")!).render(<PosWeb />);
