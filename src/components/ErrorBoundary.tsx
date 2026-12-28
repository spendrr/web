import { Component, type ErrorInfo, type ReactNode } from "react";
import markCream from "../assets/header-mark-cream.png";
import markInk from "../assets/header-mark-ink.png";
import { translate } from "../lib/i18n";
import "./UnlockScreen.css";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Unhandled error in wallet UI", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        // The unlock screen's layout: it is the calm one, and its styles are here whatever part of the app went down.
        <div className="unl">
          <img className="unl-mark is-ink" src={markInk} alt="" />
          <img className="unl-mark is-cream" src={markCream} alt="" />
          <h1 className="unl-title">{translate("Něco se pokazilo")}</h1>
          <p className="unl-line unl-why">{translate("Seed phrase zůstává bezpečně uložená. Načti stránku znovu.")}</p>
          <button type="button" className="primary unl-plain" onClick={() => window.location.reload()}>
            {translate("Načíst znovu")}
          </button>
          {/* For a bug report. */}
          <code className="unl-code unl-foot">{this.state.error.message}</code>
        </div>
      );
    }
    return this.props.children;
  }
}
