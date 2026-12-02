import * as vscode from 'vscode';

import { SymbolBrowserPanel } from '../data/symbolBrowserPanel';
import type { CandleServices } from './candleService';
import type { LiveChartService } from './liveChartService';
import type { ProviderHubs } from './providerHub';
import type { RunService } from './runService';

/** A package change in the words of the restart prompt. */
export interface EnvironmentChange {
  /** Button verb: "Restart and <verb>". */
  verb: string;
  /** Sentence subject: "<gerund> restarts it." */
  gerund: string;
}

/**
 * Runs a package change with the environment's background processes stopped:
 * live charts and the script's live run (after the user agrees to restart
 * them), Symbol Browser providers and idle hubs. Everything paused starts again
 * afterwards, on the changed packages. Resolves false when the change did not
 * run: the user kept the live charts, or a Symbol Browser download is in
 * progress. Script runs and debug sessions are not stopped.
 */
export type EnvironmentRelease = (
  pythonBin: string,
  change: EnvironmentChange,
  run: () => Promise<void>
) => Promise<boolean>;

export function environmentRelease(services: {
  liveCharts: LiveChartService;
  runService: RunService;
  candleServices: CandleServices;
  providerHubs: ProviderHubs;
}): EnvironmentRelease {
  const { liveCharts, runService, candleServices, providerHubs } = services;
  return async (pythonBin, change, run) => {
    const charts = liveCharts.countOn(pythonBin) + (runService.liveRunsOn(pythonBin) ? 1 : 0);
    if (charts) {
      const restart = `Restart and ${change.verb}`;
      const choice = await vscode.window.showInformationMessage(
        charts === 1
          ? `PyneIDE: a live chart uses this project environment. ${change.gerund} restarts it.`
          : `PyneIDE: ${charts} live charts use this project environment. ${change.gerund} restarts them.`,
        restart
      );
      if (choice !== restart) return false;
    }
    const resumeCharts = await liveCharts.pauseForPackageChange(pythonBin);
    const resumeScript = await runService.pauseLiveForPackageChange(pythonBin);
    let ran = false;
    try {
      await SymbolBrowserPanel.withProvidersPaused(pythonBin, async () => {
        // A hub that only lingers after its last run would keep the packages in use
        await candleServices.endIdle(pythonBin);
        await providerHubs.endIdle(pythonBin);
        ran = true;
        await run();
      });
    } finally {
      resumeCharts();
      resumeScript();
    }
    return ran;
  };
}
