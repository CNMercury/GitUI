import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CircleAlert, RotateCcw } from 'lucide-react';

interface ErrorBoundaryState { error: Error | null; }

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };
  static getDerivedStateFromError(error: Error): ErrorBoundaryState { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('[gitrail] interface error', error, info); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="error-fallback" role="alert">
        <span className="error-fallback__icon"><CircleAlert size={26} /></span>
        <h2>这个视图遇到了一点问题</h2>
        <p>仓库里的数据不会因此改变。可以重新加载界面；如果问题持续出现，请查看浏览器控制台，或回到时间线重试。</p>
        <code>{this.state.error.message}</code>
        <button type="button" className="btn btn--primary btn--small" onClick={() => window.location.reload()}><RotateCcw size={14} />重新加载界面</button>
      </div>
    );
  }
}
