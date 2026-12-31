import { Component, type ErrorInfo, type ReactNode } from "react";
import "../styles/errorBoundary.css";

type Variant = "panel" | "toast" | "page";
/** Grid slot of the office shell that the fallback must keep occupied. */
type ShellArea = "header" | "sidebar" | "inspector";

interface ErrorBoundaryProps {
  /** Names the failed area in the fallback, for example "侧栏". */
  label: string;
  /**
   * `panel` replaces the area in place, `toast` is for dialogs that have no place of their own,
   * `page` covers the window when nothing else is left to show.
   */
  variant?: Variant;
  area?: ShellArea;
  /** A change of this value clears a caught error, for example another room or tab. */
  resetKey?: unknown;
  /** Runs when the user dismisses the fallback, for example to close the failed dialog. */
  onReset?: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  resetKey: unknown;
}

const detail = (error: Error) =>
  (error.message || error.name || "未知错误").slice(0, 240);

export function ErrorFallback({
  label,
  error,
  variant = "panel",
  area,
  onRetry,
}: {
  label: string;
  error: Error;
  variant?: Variant;
  area?: ShellArea;
  onRetry: () => void;
}) {
  return (
    <div
      className="error-boundary"
      data-variant={variant}
      data-area={area}
      role="alert"
    >
      <strong>
        {variant === "page" ? "界面出错了" : `「${label}」暂时无法显示`}
      </strong>
      <p>
        {variant === "page"
          ? "任务仍在后台运行，重新加载后可以继续。"
          : "其他区域不受影响，可以继续使用。"}
      </p>
      <code>{detail(error)}</code>
      <div className="error-boundary-actions">
        {variant === "page" ? (
          <button
            type="button"
            className="btn"
            onClick={() => window.location.reload()}
          >
            重新加载
          </button>
        ) : (
          <button type="button" className="btn" onClick={onRetry}>
            {variant === "toast" ? "关闭" : "重试"}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Keeps a render failure inside one area of the shell. Without it, React unmounts the whole tree
 * and the user loses the sidebar, the composer and every open dialog at once.
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(
    thrown: unknown,
  ): Partial<ErrorBoundaryState> {
    return {
      error: thrown instanceof Error ? thrown : new Error(String(thrown)),
    };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    if (Object.is(props.resetKey, state.resetKey)) return null;
    return { error: null, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[${this.props.label}] 渲染失败`, error, info.componentStack);
  }

  private retry = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <ErrorFallback
        label={this.props.label}
        error={error}
        variant={this.props.variant}
        area={this.props.area}
        onRetry={this.retry}
      />
    );
  }
}
