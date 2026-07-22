import * as vscode from 'vscode';
import { log, logError } from '../utils/Logger';
import { resolveWorkspacePath } from '../utils/RemoteUri';

import { RequestError } from '@agentclientprotocol/sdk';
import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';

/** True when the error is VS Code's FileSystemError with the given code. */
function isFsError(e: unknown, code: string): boolean {
  return e instanceof vscode.FileSystemError && e.code === code;
}

/**
 * Handles ACP file system requests using VS Code's workspace filesystem API.
 * This gives us access to unsaved editor buffers automatically.
 */
export class FileSystemHandler {

  /**
   * Read a text file. Uses VS Code API to include unsaved editor content.
   */
  async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    log(`readTextFile: ${params.path}`);

    try {
      const uri = resolveWorkspacePath(params.path);

      // Check if the file is open in an editor with unsaved changes.
      // Compare full URIs (not fsPath) so remote documents match too.
      const uriKey = uri.toString();
      const openDoc = vscode.workspace.textDocuments.find(
        doc => doc.uri.toString() === uriKey || doc.uri.fsPath === uri.fsPath
      );

      let content: string;
      if (openDoc) {
        content = openDoc.getText();
      } else {
        const raw = await vscode.workspace.fs.readFile(uri);
        content = Buffer.from(raw).toString('utf-8');
      }

      // Handle line/limit parameters
      if (params.line !== undefined && params.line !== null
        || params.limit !== undefined && params.limit !== null) {
        const lines = content.split('\n');
        const startLine = (params.line ?? 1) - 1; // 1-based → 0-based
        const endLine = params.limit
          ? startLine + params.limit
          : lines.length;
        content = lines.slice(startLine, endLine).join('\n');
      }

      return { content };
    } catch (e) {
      logError(`readTextFile failed: ${params.path}`, e);
      // Surface a typed ACP "Resource not found" instead of a generic
      // Internal error so agents get an actionable message (and agents with
      // a local-fallback convention, e.g. for dirty-buffer-only clients,
      // can recognize it).
      if (isFsError(e, 'FileNotFound')) {
        throw RequestError.resourceNotFound(params.path);
      }
      if (isFsError(e, 'NoPermissions')) {
        throw new Error(`Permission denied reading ${params.path}`);
      }
      throw e;
    }
  }

  /**
   * Write a text file. Creates parent directories if needed.
   * Opens the file in the editor so the user can see changes.
   */
  async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
    log(`writeTextFile: ${params.path}`);

    try {
      const uri = resolveWorkspacePath(params.path);
      const encoded = Buffer.from(params.content, 'utf-8');

      await vscode.workspace.fs.writeFile(uri, encoded);

      // Open the file in the editor so the user sees the change
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });

      return {};
    } catch (e) {
      logError(`writeTextFile failed: ${params.path}`, e);
      if (isFsError(e, 'FileNotFound')) {
        // For writes, FileNotFound means a missing parent directory.
        throw new Error(
          `Cannot write ${params.path}: parent directory does not exist. `
          + 'Create it first (e.g. via the terminal: mkdir -p).',
        );
      }
      if (isFsError(e, 'NoPermissions')) {
        throw new Error(`Permission denied writing ${params.path}`);
      }
      throw e;
    }
  }
}
