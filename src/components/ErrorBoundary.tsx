import { Component, type ReactNode, type ContextType, type ErrorInfo } from 'react';
import { HostContext } from '../contexts/HostContext';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode | ((args: { error: Error | null; reset: () => void }) => ReactNode);
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  /** Changes when the guarded surface should retry after a previous render failure. */
  resetKey?: string;
  /** Structured diagnostic context sent to the host's diagnostic log. */
  context?: Record<string, unknown>;
  /** Hide error message and stack traces that may include private object text. */
  redactDetails?: boolean;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  resetKey?: string;
}

/**
 * Shows a fallback UI on render errors, logs them through the host transport and calls the
 * optional `onError`.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  static contextType = HostContext;
  declare context: ContextType<typeof HostContext>;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null, resetKey: props.resetKey };
  }

  /** Switches state so the next render shows the fallback UI. */
  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  /** Clears a captured error when the caller changes the reset key. */
  static getDerivedStateFromProps(props: ErrorBoundaryProps, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
    if (state.hasError && props.resetKey !== state.resetKey) {
      return { hasError: false, error: null, resetKey: props.resetKey };
    }
    if (props.resetKey !== state.resetKey) {
      return { resetKey: props.resetKey };
    }
    return null;
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    if (!this.context) throw new Error('ErrorBoundary needs a HostContext provider above it');
    this.context.post({
      type: 'error',
      source: 'error-boundary',
      error: this.props.redactDetails ? '[Detail] Render error' : error.message,
      stack: this.props.redactDetails ? undefined : error.stack,
      componentStack: this.props.redactDetails ? undefined : (errorInfo.componentStack ?? undefined),
      context: this.props.context,
      timestamp: Date.now()
    });

    this.props.onError?.(error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        if (typeof this.props.fallback === 'function') {
          return this.props.fallback({
            error: this.state.error,
            reset: () => this.setState({ hasError: false, error: null, resetKey: this.props.resetKey }),
          });
        }
        return this.props.fallback;
      }

      return (
        <div className="px-4 py-3 text-xs ln-text-muted">
          Something went wrong. Click a node again to reload.
        </div>
      );
    }

    return this.props.children;
  }
}
