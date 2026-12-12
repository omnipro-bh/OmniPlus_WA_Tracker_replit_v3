import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Minimal error boundary for the workflow node config panel.
 *
 * A single misbehaving node type (e.g. an API returning an unexpected shape)
 * must not blank the whole builder. This catches render errors and shows a
 * small, actionable fallback instead.
 */
export class NodeConfigErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[NodeConfig] Render failed:", error?.message, info?.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
          <p className="font-medium text-destructive">This node's settings could not be rendered.</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {this.state.error.message || "Unknown error"}
          </p>
        </div>
      );
    }
    return this.props.children;
  }
}
