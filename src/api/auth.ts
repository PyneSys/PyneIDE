import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { setExtendedHistoryKey } from '../data/extendedHistory';
import { resolveWorkspaceWorkdir } from '../env/workdirConfig';
import { apiTarget, flattenErrorMessage } from '../net/errors';
import { showNetworkError } from '../net/notify';
import { PineAccessPanel } from './accessPanel';
import {
  APP_URL,
  DEFAULT_API_BASE_URL,
  PyneApiClient,
  type PricingPlan,
  type TokenVerification,
} from './client';

const SECRET_KEY = 'pynesys.apiKey';

/** Decode a JWT payload locally (no verification) to read the expiry claim. */
export function jwtExpiry(token: string): Date | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: number;
      e?: number;
    };
    const exp = payload.exp ?? payload.e;
    return exp ? new Date(exp * 1000) : undefined;
  } catch {
    return undefined;
  }
}

/** Read the API key from a pynecore CLI config (workdir/config/api.toml). */
function readApiTomlKey(workdir: string): string | undefined {
  const tomlPath = path.join(workdir, 'config', 'api.toml');
  try {
    const content = fs.readFileSync(tomlPath, 'utf8');
    // Minimal parse: api_key = "..." under [api]; enough for the CLI's own format.
    const match = content.match(/^\s*api_key\s*=\s*["']([^"']+)["']/m);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/**
 * API-key input with a clickable "create a key" title button. `showInputBox`
 * cannot carry buttons, so the raw QuickInput API is used here: a brand-new
 * user needs a way to reach the key page, not a URL printed as plain text.
 */
function promptForApiKey(initialValue: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const input = vscode.window.createInputBox();
    input.title = 'PyneSys API Key';
    input.prompt = `Paste your PyneSys API key — no key yet? Create one at ${APP_URL}`;
    input.value = initialValue;
    input.password = true;
    input.ignoreFocusOut = true;
    input.buttons = [
      {
        iconPath: new vscode.ThemeIcon('link-external'),
        tooltip: `Create an API key at ${APP_URL}`,
      },
    ];
    let accepted: string | undefined;
    input.onDidChangeValue((value) => {
      input.validationMessage = value.trim() ? undefined : 'API key must not be empty';
    });
    input.onDidTriggerButton(() => {
      void vscode.env.openExternal(vscode.Uri.parse(APP_URL));
    });
    input.onDidAccept(() => {
      if (!input.value.trim()) {
        input.validationMessage = 'API key must not be empty';
        return;
      }
      accepted = input.value;
      input.hide();
    });
    input.onDidHide(() => {
      input.dispose();
      resolve(accepted);
    });
    input.show();
  });
}

export class AuthService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel
  ) {}

  private log = (message: string): void => {
    this.output.appendLine(message);
  };

  /**
   * Publish whether a key is stored as a context key. The walkthrough's Pine
   * step completes off it, so an already-signed-in user must not be asked to
   * sign in again. `onDidChange` also carries the state over from other windows.
   */
  register(): void {
    void this.refreshSignedInContext();
    this.context.subscriptions.push(
      this.context.secrets.onDidChange((e) => {
        if (e.key === SECRET_KEY) void this.refreshSignedInContext();
      })
    );
  }

  private async refreshSignedInContext(): Promise<void> {
    const key = await this.getKey();
    setExtendedHistoryKey(key === undefined ? undefined : (jwtExpiry(key) ?? null));
    void vscode.commands.executeCommand('setContext', 'pyneide.signedIn', key !== undefined);
  }

  baseUrl(): string {
    return (
      vscode.workspace.getConfiguration('pyneide').get<string>('apiBaseUrl')?.trim() ||
      DEFAULT_API_BASE_URL
    );
  }

  async getKey(): Promise<string | undefined> {
    return this.context.secrets.get(SECRET_KEY);
  }

  async client(): Promise<PyneApiClient | undefined> {
    const key = await this.getKey();
    return key ? new PyneApiClient(key, this.baseUrl(), this.log) : undefined;
  }

  /**
   * Client for sending a problem report. Reporting must work signed out too,
   * so a missing key is not an error here — it only means the report goes out
   * anonymously (`authenticated: false`, and the caller skips the auth header).
   */
  async reportClient(): Promise<{ client: PyneApiClient; authenticated: boolean }> {
    const key = await this.getKey();
    return {
      client: new PyneApiClient(key ?? '', this.baseUrl(), this.log),
      authenticated: key !== undefined,
    };
  }

  /**
   * Interactive sign-in: paste (or import) an API key, validate it, store it
   * in SecretStorage. Returns true when a valid key is stored.
   */
  async signIn(): Promise<boolean> {
    let initialValue = '';
    const cliKey = this.cliKey();
    if (cliKey) {
      const choice = await vscode.window.showInformationMessage(
        'PyneIDE: found an API key in workdir/config/api.toml (pyne CLI). Use it?',
        'Use CLI Key',
        'Enter Manually'
      );
      if (choice === undefined) return false;
      if (choice === 'Use CLI Key') initialValue = cliKey;
    }

    const key = await promptForApiKey(initialValue);
    if (!key) return false;

    const trimmed = key.trim();
    const target = apiTarget('Sign-in', this.baseUrl());
    // Retried in place rather than by restarting sign-in: an unreachable API
    // says nothing about the key the user just pasted, so asking for it again
    // would suggest it was the problem.
    let verification: TokenVerification | undefined;
    while (verification === undefined) {
      try {
        verification = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'PyneIDE: validating API key…' },
          () => this.verifyKey(trimmed)
        );
      } catch (err) {
        this.log(`Key validation failed: ${flattenErrorMessage(err)}`);
        let retry = false;
        await showNetworkError({
          headline: 'could not validate the API key',
          error: err,
          target,
          retry: () => {
            retry = true;
          },
          showLog: () => this.output.show(),
        });
        if (!retry) return false;
      }
    }
    if (!verification.valid) {
      void vscode.window.showErrorMessage(
        `PyneIDE: the API key is not valid: ${verification.message}`
      );
      return false;
    }

    const expiry = await this.storeKey(trimmed, verification);
    void vscode.window.showInformationMessage(
      'PyneIDE: signed in to PyneSys.' +
        (expiry ? ` API key expires ${expiry.toISOString().slice(0, 10)}.` : '')
    );
    return true;
  }

  /** The key the pyne CLI keeps in this workspace's workdir/config/api.toml, if any. */
  cliKey(): string | undefined {
    const workdir = resolveWorkspaceWorkdir();
    return workdir?.exists ? readApiTomlKey(workdir.path) : undefined;
  }

  /** Server-side validation of a key that is not stored yet; network failures throw. */
  verifyKey(key: string): Promise<TokenVerification> {
    return new PyneApiClient(key, this.baseUrl(), this.log).verifyToken(key);
  }

  /** Store a key that passed {@link verifyKey}; returns its expiry when known. */
  async storeKey(key: string, verification: TokenVerification): Promise<Date | undefined> {
    await this.context.secrets.store(SECRET_KEY, key);
    return verification.expiresAt ? new Date(verification.expiresAt) : jwtExpiry(key);
  }

  /** Public plans; needs no key. */
  pricing(): Promise<PricingPlan[]> {
    return new PyneApiClient('', this.baseUrl(), this.log).pricing();
  }

  /** Version of the compiler the API currently runs; needs no key. */
  compilerVersion(): Promise<string> {
    return new PyneApiClient('', this.baseUrl(), this.log).compilerVersion();
  }

  async signOut(): Promise<void> {
    if (!(await this.getKey())) {
      void vscode.window.showInformationMessage('PyneIDE: not signed in to PyneSys.');
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      'Sign out from PyneSys?',
      {
        modal: true,
        detail:
          'The stored API key is removed from this machine. It is write-only, so ' +
          'signing back in means pasting the full key again — make sure you still ' +
          `have it, or create a new one at ${APP_URL}.`,
      },
      'Sign Out'
    );
    if (choice !== 'Sign Out') return;
    await this.context.secrets.delete(SECRET_KEY);
    void vscode.window.showInformationMessage('PyneIDE: signed out, API key removed.');
  }

  /**
   * A missing key aborts this request and opens the Pine access panel, which
   * offers to run `script` again once a key is stored. The panel is not
   * awaited, so a run never waits on the user's decision.
   */
  async requireClient(script?: vscode.Uri): Promise<PyneApiClient | undefined> {
    const existing = await this.client();
    if (existing) return existing;
    PineAccessPanel.show(this.context, this, { reason: 'signin', script });
    return undefined;
  }
}
