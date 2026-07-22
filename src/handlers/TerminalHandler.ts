import * as vscode from 'vscode';
import { log, logError } from '../utils/Logger';

import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  KillTerminalRequest,
  KillTerminalResponse,
  ReleaseTerminalRequest,
  ReleaseTerminalResponse,
} from '@agentclientprotocol/sdk';

import { spawn, ChildProcess } from 'node:child_process';
import { isUiExtensionInRemoteWindow, resolveWorkspacePath } from '../utils/RemoteUri';

/** How long to wait for shell integration to activate in a fresh terminal. */
const SHELL_INTEGRATION_TIMEOUT_MS = 8000;
/** Grace period between Ctrl+C and force-disposing the terminal on kill. */
const KILL_GRACE_MS = 3000;

/**
 * Clean raw shell-integration terminal data into agent-friendly text.
 *
 * The shell integration API's read() stream contains raw terminal data:
 * OSC 633 shell-integration markers, window-title/hyperlink OSC sequences,
 * CSI styling/cursor codes, and shell prompt artifacts (e.g. zsh's
 * inverse-video "%" partial-line marker followed by an erase dance). None
 * of that is useful to an ACP agent consuming terminal/output.
 */
export function sanitizeTerminalOutput(raw: string): string {
  let out = raw;
  // zsh PROMPT_EOL_MARK: styled "%" emitted when output doesn't end in a
  // newline, followed by padding spaces and carriage returns. Strip the
  // exact styled pattern before generic CSI stripping so the bare "%"
  // doesn't survive as fake output.
  out = out.replace(/\x1b\[1m\x1b\[7m%\x1b\[27m\x1b\[1m\x1b\[0m[ \t]*\r?[ \t]*\r?/g, '');
  // OSC sequences, terminated by BEL or ST: \x1b]633;... (shell
  // integration), \x1b]0;... (titles), \x1b]8;... (hyperlinks), etc.
  out = out.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  // CSI sequences: colors, cursor movement, erase-line/screen.
  out = out.replace(/\x1b\[[0-9;?:]*[ -/]*[@-~]/g, '');
  // Remaining short escapes (keypad modes, charset selection).
  out = out.replace(/\x1b[@-_=><]/g, '');
  // Normalize line endings; lone \r (progress redraws) becomes a newline.
  out = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Drop trailing whitespace per line (prompt padding) and collapse the
  // blank tail left behind by the stripped prompt artifacts.
  out = out.replace(/[ \t]+\n/g, '\n');
  out = out.replace(/\n[\n ]*$/, '\n');
  return out;
}

interface ManagedTerminal {
  id: string;
  /** Local backend: the spawned child process. */
  process?: ChildProcess;
  /** Remote backend: the VS Code terminal + shell execution. */
  vsTerminal?: vscode.Terminal;
  execution?: vscode.TerminalShellExecution;
  output: string;
  truncated: boolean;
  outputByteLimit: number;
  exitCode: number | null;
  exitSignal: string | null;
  exited: boolean;
  exitPromise: Promise<void>;
}

/**
 * Manages terminals that ACP agents request (terminal/create, terminal/output, etc.).
 *
 * Two backends:
 * - Local windows: real child processes (full-fidelity output + exit codes),
 *   with a VS Code pseudoterminal for display.
 * - UI extension host in a remote window (Remote-SSH / containers /
 *   Kubernetes / WSL): commands must run in the *remote* workspace, which the
 *   local extension host cannot reach with child_process. We instead create a
 *   real integrated terminal (VS Code runs it on the remote) and drive it
 *   through the terminal shell integration API (VS Code >= 1.93), which
 *   provides output capture and exit codes.
 */
export class TerminalHandler {
  private terminals: Map<string, ManagedTerminal> = new Map();
  private nextId = 1;

  async createTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    if (isUiExtensionInRemoteWindow()) {
      return this.createRemoteTerminal(params);
    }
    return this.createLocalTerminal(params);
  }

  // -------------------------------------------------------------------
  // Remote backend (shell integration)
  // -------------------------------------------------------------------

  private async createRemoteTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const terminalId = `term_${this.nextId++}`;
    const outputByteLimit = params.outputByteLimit ?? 1024 * 1024; // 1MB default

    log(`createTerminal (remote): ${params.command} ${(params.args || []).join(' ')} (id=${terminalId})`);

    const env: Record<string, string> = {};
    if (params.env) {
      for (const v of params.env) {
        env[v.name] = v.value;
      }
    }

    const vsTerminal = vscode.window.createTerminal({
      name: `ACP: ${params.command}`,
      cwd: params.cwd ? resolveWorkspacePath(params.cwd) : undefined,
      env: Object.keys(env).length > 0 ? env : undefined,
      isTransient: true,
    });
    vsTerminal.show(true);

    let shellIntegration: vscode.TerminalShellIntegration;
    try {
      shellIntegration = await this.waitForShellIntegration(vsTerminal);
    } catch (e) {
      vsTerminal.dispose();
      throw e;
    }

    const execution = (params.args && params.args.length > 0)
      ? shellIntegration.executeCommand(params.command, params.args)
      : shellIntegration.executeCommand(params.command);

    const managed: ManagedTerminal = {
      id: terminalId,
      vsTerminal,
      execution,
      output: '',
      truncated: false,
      outputByteLimit,
      exitCode: null,
      exitSignal: null,
      exited: false,
      exitPromise: Promise.resolve(), // replaced below
    };

    // Exit promise: resolved by shell-integration end event, or by the
    // terminal being closed (user or dispose).
    managed.exitPromise = new Promise<void>((resolve) => {
      const endListener = vscode.window.onDidEndTerminalShellExecution((e) => {
        if (e.execution === execution && !managed.exited) {
          managed.exitCode = typeof e.exitCode === 'number' ? e.exitCode : null;
          managed.exited = true;
          endListener.dispose();
          closeListener.dispose();
          resolve();
        }
      });
      const closeListener = vscode.window.onDidCloseTerminal((t) => {
        if (t === vsTerminal && !managed.exited) {
          managed.exitCode = t.exitStatus?.code ?? null;
          managed.exited = true;
          endListener.dispose();
          closeListener.dispose();
          resolve();
        }
      });
    });

    // Output capture: stream from the shell execution, truncating from the
    // beginning when over the byte limit (same policy as the local backend).
    void (async () => {
      try {
        for await (const chunk of execution.read()) {
          managed.output += chunk;
          const byteLength = Buffer.byteLength(managed.output, 'utf-8');
          if (byteLength > managed.outputByteLimit) {
            const excess = byteLength - managed.outputByteLimit;
            let cutPoint = 0;
            let bytes = 0;
            for (let i = 0; i < managed.output.length; i++) {
              bytes += Buffer.byteLength(managed.output[i], 'utf-8');
              if (bytes >= excess) {
                cutPoint = i + 1;
                break;
              }
            }
            managed.output = managed.output.substring(cutPoint);
            managed.truncated = true;
          }
        }
      } catch (e) {
        logError(`Terminal ${terminalId} output stream error`, e);
      }
    })();

    this.terminals.set(terminalId, managed);
    return { terminalId };
  }

  private waitForShellIntegration(terminal: vscode.Terminal): Promise<vscode.TerminalShellIntegration> {
    if (terminal.shellIntegration) {
      return Promise.resolve(terminal.shellIntegration);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listener.dispose();
        closeListener.dispose();
        reject(new Error(
          'Terminal shell integration did not activate within '
          + `${SHELL_INTEGRATION_TIMEOUT_MS / 1000}s. Commands cannot be run in the remote `
          + 'workspace without it. Ensure the remote shell supports VS Code shell '
          + 'integration (bash/zsh/fish/pwsh) and that it is not disabled via '
          + 'terminal.integrated.shellIntegration.enabled.',
        ));
      }, SHELL_INTEGRATION_TIMEOUT_MS);
      const listener = vscode.window.onDidChangeTerminalShellIntegration((e) => {
        if (e.terminal === terminal) {
          clearTimeout(timer);
          listener.dispose();
          closeListener.dispose();
          resolve(e.shellIntegration);
        }
      });
      const closeListener = vscode.window.onDidCloseTerminal((t) => {
        if (t === terminal) {
          clearTimeout(timer);
          listener.dispose();
          closeListener.dispose();
          reject(new Error('Terminal closed before shell integration activated.'));
        }
      });
    });
  }

  // -------------------------------------------------------------------
  // Local backend (child processes)
  // -------------------------------------------------------------------

  private async createLocalTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const terminalId = `term_${this.nextId++}`;
    const outputByteLimit = params.outputByteLimit ?? 1024 * 1024; // 1MB default

    log(`createTerminal: ${params.command} ${(params.args || []).join(' ')} (id=${terminalId})`);

    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    if (params.env) {
      for (const v of params.env) {
        env[v.name] = v.value;
      }
    }

    const child = spawn(params.command, params.args || [], {
      cwd: params.cwd || undefined,
      env,
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let output = '';
    let truncated = false;

    const appendOutput = (data: Buffer) => {
      const text = data.toString();
      output += text;
      // Truncate from beginning if over limit
      const byteLength = Buffer.byteLength(output, 'utf-8');
      if (byteLength > outputByteLimit) {
        const excess = byteLength - outputByteLimit;
        // Find a safe character boundary to truncate at
        let cutPoint = 0;
        let bytes = 0;
        for (let i = 0; i < output.length; i++) {
          bytes += Buffer.byteLength(output[i], 'utf-8');
          if (bytes >= excess) {
            cutPoint = i + 1;
            break;
          }
        }
        output = output.substring(cutPoint);
        truncated = true;
      }
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    const exitPromise = new Promise<void>((resolve) => {
      child.on('close', (code, signal) => {
        const managed = this.terminals.get(terminalId);
        if (managed) {
          managed.exitCode = code;
          managed.exitSignal = signal;
          managed.exited = true;
        }
        resolve();
      });
      child.on('error', () => {
        resolve();
      });
    });

    // Also create a VS Code terminal for visual output
    const writeEmitter = new vscode.EventEmitter<string>();
    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      open() {
        writeEmitter.fire(`$ ${params.command} ${(params.args || []).join(' ')}\r\n`);
      },
      close() { /* no-op */ },
    };
    const vsTerminal = vscode.window.createTerminal({
      name: `ACP: ${params.command}`,
      pty,
    });

    // Stream output to VS Code terminal
    child.stdout?.on('data', (data: Buffer) => {
      writeEmitter.fire(data.toString().replace(/\n/g, '\r\n'));
    });
    child.stderr?.on('data', (data: Buffer) => {
      writeEmitter.fire(data.toString().replace(/\n/g, '\r\n'));
    });

    const managed: ManagedTerminal = {
      id: terminalId,
      process: child,
      output: '',
      truncated: false,
      outputByteLimit,
      exitCode: null,
      exitSignal: null,
      exited: false,
      exitPromise,
      vsTerminal,
    };

    // Keep output reference updated
    const timer = setInterval(() => {
      managed.output = output;
      managed.truncated = truncated;
    }, 100);

    child.on('close', () => {
      managed.output = output;
      managed.truncated = truncated;
      clearInterval(timer);
    });

    this.terminals.set(terminalId, managed);

    return { terminalId };
  }

  // -------------------------------------------------------------------
  // Backend-agnostic ACP methods
  // -------------------------------------------------------------------

  async terminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const managed = this.terminals.get(params.terminalId);
    if (!managed) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    const response: TerminalOutputResponse = {
      // Remote (shell-integration) terminals carry raw terminal data —
      // clean it for agent consumption. Local child-process output is
      // already plain.
      output: managed.execution ? sanitizeTerminalOutput(managed.output) : managed.output,
      truncated: managed.truncated,
    };

    if (managed.exited) {
      response.exitStatus = {
        exitCode: managed.exitCode,
        signal: managed.exitSignal,
      };
    }

    return response;
  }

  async waitForTerminalExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse> {
    const managed = this.terminals.get(params.terminalId);
    if (!managed) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    await managed.exitPromise;

    return {
      exitCode: managed.exitCode,
      signal: managed.exitSignal,
    };
  }

  async killTerminal(params: KillTerminalRequest): Promise<KillTerminalResponse> {
    const managed = this.terminals.get(params.terminalId);
    if (!managed) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    try {
      this.killManaged(managed);
    } catch (e) {
      logError(`Failed to kill terminal ${params.terminalId}`, e);
    }

    return {};
  }

  async releaseTerminal(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    const managed = this.terminals.get(params.terminalId);
    if (!managed) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    log(`releaseTerminal: ${params.terminalId}`);

    // Kill if still running
    if (!managed.exited) {
      try {
        this.killManaged(managed);
      } catch {
        // ignore
      }
    }

    // Don't dispose VS Code terminal — keep output visible per ACP spec
    this.terminals.delete(params.terminalId);

    return {};
  }

  /** Kill a managed terminal's command, whichever backend it uses. */
  private killManaged(managed: ManagedTerminal): void {
    if (managed.process) {
      managed.process.kill('SIGTERM');
      return;
    }
    if (managed.vsTerminal && !managed.exited) {
      // Interrupt the running command (SIGINT via ^C). If it survives the
      // grace period, dispose the whole terminal, which kills the process
      // tree and resolves the exit promise via onDidCloseTerminal.
      managed.vsTerminal.sendText('\u0003', false);
      const terminal = managed.vsTerminal;
      setTimeout(() => {
        if (!managed.exited) {
          terminal.dispose();
        }
      }, KILL_GRACE_MS);
    }
  }

  dispose(): void {
    for (const [, managed] of this.terminals) {
      try {
        if (!managed.exited && managed.process) {
          managed.process.kill('SIGKILL');
        }
        managed.vsTerminal?.dispose();
      } catch {
        // ignore
      }
    }
    this.terminals.clear();
  }
}
