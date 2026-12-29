/**
 * How the charts draw each script: the Style tab of the settings form edits it,
 * the chart page draws it, and no new run is needed. It is workspace state by
 * chart key: the script's `.toml` is pynecore's, which writes the whole file
 * anew on a run.
 */
import type { StylePlot, ScriptStyle } from '@pynesys/pyne-ui/chart';
import * as vscode from 'vscode';

/** Workspace-state map of chart key -> what the user changed on the script's style. */
const STYLES_KEY = 'pyneide.scriptStyles';

export class ScriptStyles implements vscode.Disposable {
  private readonly plotsByKey = new Map<string, StylePlot[]>();
  private readonly styleChanged = new vscode.EventEmitter<string>();
  private readonly plotsChanged = new vscode.EventEmitter<string>();
  /** The style of a chart key's script changed. */
  readonly onDidChangeStyle = this.styleChanged.event;
  /** A chart reported other plots for its script. */
  readonly onDidChangePlots = this.plotsChanged.event;

  constructor(private readonly state: vscode.Memento) {}

  /** The style of a script; empty for the script's own. */
  style(chartKey: string): ScriptStyle {
    return this.all()[chartKey] ?? {};
  }

  async setStyle(chartKey: string, style: ScriptStyle): Promise<void> {
    const styles = { ...this.all() };
    if (Object.keys(style).length) styles[chartKey] = style;
    else delete styles[chartKey];
    await this.state.update(STYLES_KEY, styles);
    this.styleChanged.fire(chartKey);
  }

  /** The plots the script's chart reported last; none before its first run. */
  plots(chartKey: string): StylePlot[] | undefined {
    return this.plotsByKey.get(chartKey);
  }

  setPlots(chartKey: string, plots: StylePlot[]): void {
    this.plotsByKey.set(chartKey, plots);
    this.plotsChanged.fire(chartKey);
  }

  dispose(): void {
    this.styleChanged.dispose();
    this.plotsChanged.dispose();
  }

  private all(): Record<string, ScriptStyle> {
    return this.state.get<Record<string, ScriptStyle>>(STYLES_KEY, {});
  }
}
