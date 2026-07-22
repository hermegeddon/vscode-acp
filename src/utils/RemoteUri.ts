import * as vscode from 'vscode';

/**
 * Helpers for running as a UI (local) extension while the workspace lives on
 * a remote (Remote-SSH, Dev Containers, attached Kubernetes containers, WSL,
 * Codespaces). In that configuration the agent process runs on the local
 * machine, but every filesystem path it references belongs to the remote
 * workspace, so paths must be resolved against the workspace's
 * `vscode-remote://` authority instead of the local disk.
 */

/** True when this window is connected to a remote (SSH, container, WSL, ...). */
export function isRemoteWindow(): boolean {
  return typeof vscode.env.remoteName === 'string' && vscode.env.remoteName.length > 0;
}

/**
 * Returns true when the extension host we are running on is NOT the machine
 * that owns the workspace files — i.e. we are a UI extension in a remote
 * window. In that case fs/terminal operations must be routed through
 * remote-transparent VS Code APIs rather than node's fs/child_process.
 */
export function isUiExtensionInRemoteWindow(): boolean {
  if (!isRemoteWindow()) {
    return false;
  }
  // In the remote extension host, vscode.env.remoteName is also set, but the
  // workspace folders resolve to plain file:// URIs there. In the UI
  // extension host they keep the vscode-remote:// scheme.
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.some(f => f.uri.scheme === 'vscode-remote');
}

/** First workspace folder with a remote scheme, if any. */
function remoteWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  return (vscode.workspace.workspaceFolders ?? []).find(f => f.uri.scheme === 'vscode-remote');
}

/**
 * Resolve an agent-supplied absolute path to a URI in the filesystem that
 * owns the workspace.
 *
 * - Local window (or workspace-side extension host): plain file URI.
 * - UI extension host in a remote window: rebase onto the remote authority
 *   (e.g. `vscode-remote://k8s-container+.../workspace/project/file.ts`).
 */
export function resolveWorkspacePath(absPath: string): vscode.Uri {
  const remoteFolder = isUiExtensionInRemoteWindow() ? remoteWorkspaceFolder() : undefined;
  if (!remoteFolder) {
    return vscode.Uri.file(absPath);
  }
  // Remote workspaces are POSIX; normalize defensively.
  let posixPath = absPath.replace(/\\/g, '/');
  if (!posixPath.startsWith('/')) {
    posixPath = '/' + posixPath;
  }
  return remoteFolder.uri.with({ path: posixPath });
}

/**
 * The workspace cwd as the *workspace's* filesystem sees it.
 *
 * `uri.fsPath` must not be used for remote URIs on Windows — it rewrites
 * POSIX paths with backslashes (`/workspace/x` -> `\workspace\x`).
 */
export function workspaceCwdPath(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return undefined;
  }
  return folder.uri.scheme === 'file' ? folder.uri.fsPath : folder.uri.path;
}
