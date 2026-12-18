/**
 * The dashboard webview: PyneUI's dashboard page, its cells iframes of the
 * chart page. A cell's iframe gets the chart page as `srcdoc`, with the shim
 * (frame.ts) that stands in for the webview API there: the chart's messages
 * come back tagged with the cell's key.
 */
import type { ChartFrameMessage } from './frame';
import type { DashboardInMessage, DashboardOutMessage } from '../messages';
import type { ChartInMessage, ChartOutMessage } from '@pynesys/pyne-ui/chart';
import { mountDashboard } from '@pynesys/pyne-ui/dashboard';
import type { Host } from '@pynesys/pyne-ui/host';
import { installTooltips } from '@pynesys/pyne-ui/tooltip';
import { installVscodeTheme } from '@pynesys/pyne-ui/theme';

// The tooltips style themselves with PyneUI's theme tokens
installVscodeTheme();
installTooltips();

declare function acquireVsCodeApi(): {
  postMessage(message: DashboardOutMessage): void;
  setState(state: unknown): void;
};

// VS Code hands out the webview API once: the page's host and the window state share it
const vscode = acquireVsCodeApi();
const host: Host<DashboardOutMessage, DashboardInMessage> = {
  post: (message) => vscode.postMessage(message),
  onMessage: (listener) => {
    const handler = (event: MessageEvent): void => listener(event.data as DashboardInMessage);
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  },
};
// A further window of the dashboard keeps which one it is, so VS Code can
// restore it where it was in the next session
const windowState = JSON.parse(document.getElementById('dash-window-state')?.textContent ?? 'null') as unknown;
if (windowState !== null) vscode.setState(windowState);
const chartHtml = JSON.parse(document.getElementById('chart-frame-html')?.textContent ?? '""') as string;

mountDashboard(document.body, host, {
  connectCell(frame, key, onMessage) {
    const listener = (event: MessageEvent): void => {
      const data = event.data as ChartFrameMessage | null;
      if (event.source !== frame.contentWindow || !data || typeof data !== 'object' || data.pyneChartFrame !== key) {
        return;
      }
      const message = data.message as { type?: unknown } | null;
      if (message && typeof message.type === 'string') onMessage(message as ChartOutMessage);
    };
    window.addEventListener('message', listener);
    frame.dataset.chart = key;
    frame.srcdoc = chartHtml;
    return {
      post: (message: ChartInMessage) => frame.contentWindow?.postMessage(message, '*'),
      dispose: () => window.removeEventListener('message', listener),
    };
  },
  errorTitle: 'This file is not a valid dashboard',
  errorAction: 'Open as text',
});
