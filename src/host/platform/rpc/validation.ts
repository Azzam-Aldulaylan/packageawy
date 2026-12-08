/** Checks parameters the client sends. Each parser throws an InvalidParams error on a bad shape. */

import type { WorkspaceFolder } from '../hostPlatform.js';
import { ErrorCodes, ResponseError } from './jsonRpc.js';
import type {
  DidChangeFoldersParams,
  DidChangeSettingsParams,
  DidChangeTrustParams,
  FileDidChangeParams,
  InitializeParams,
  OpenManifestParams,
  ProcessDidExitParams,
  WebviewMessageParams,
} from './protocol.js';

function invalid(message: string): ResponseError {
  return new ResponseError(ErrorCodes.InvalidParams, message);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, what: string): string {
  if (typeof value !== 'string') throw invalid(`${what} must be a string`);
  return value;
}

function boolean(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw invalid(`${what} must be a boolean`);
  return value;
}

function integer(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw invalid(`${what} must be an integer`);
  return value;
}

/** Process identity must survive JSON and Kotlin without truncation or coercion. */
export function validateProcessId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw invalid('processId must be a safe positive integer');
  return value;
}

function folders(value: unknown): WorkspaceFolder[] {
  if (!Array.isArray(value)) throw invalid('workspaceFolders must be an array');
  return value.map((item, index) => {
    const folder = record(item, `workspaceFolders[${index}]`);
    return {
      id: string(folder['id'], 'folder id'),
      name: string(folder['name'], 'folder name'),
      path: string(folder['path'], 'folder path'),
    };
  });
}

export function parseInitialize(params: unknown): InitializeParams {
  const value = record(params, 'initialize params');
  const clientVersion = value['clientVersion'];
  return {
    workspaceFolders: folders(value['workspaceFolders']),
    isWorkspaceTrusted: boolean(value['isWorkspaceTrusted'], 'isWorkspaceTrusted'),
    settings: value['settings'] === undefined ? {} : record(value['settings'], 'settings'),
    workspaceState: value['workspaceState'] === undefined ? {} : record(value['workspaceState'], 'workspaceState'),
    globalState: value['globalState'] === undefined ? {} : record(value['globalState'], 'globalState'),
    ...(clientVersion === undefined ? {} : { clientVersion: string(clientVersion, 'clientVersion') }),
  };
}

export function parseDidChangeFolders(params: unknown): DidChangeFoldersParams {
  return { workspaceFolders: folders(record(params, 'params')['workspaceFolders']) };
}

export function parseDidChangeTrust(params: unknown): DidChangeTrustParams {
  return { isWorkspaceTrusted: boolean(record(params, 'params')['isWorkspaceTrusted'], 'isWorkspaceTrusted') };
}

export function parseDidChangeSettings(params: unknown): DidChangeSettingsParams {
  return { settings: record(record(params, 'params')['settings'], 'settings') };
}

export function parseFileDidChange(params: unknown): FileDidChangeParams {
  const value = record(params, 'params');
  // Accept single-path notifications from older clients as well.
  const paths = value['paths'] === undefined ? [value['path']] : value['paths'];
  if (!Array.isArray(paths)) throw new ResponseError(ErrorCodes.InvalidParams, 'paths must be an array');
  return { watchId: integer(value['watchId'], 'watchId'), paths: paths.map(item => string(item, 'path')) };
}

export function parseIdParam(params: unknown, name: string): number {
  const value = record(params, 'params')[name];
  return name === 'processId' ? validateProcessId(value) : integer(value, name);
}

export function parseProcessDidExit(params: unknown): ProcessDidExitParams {
  const value = record(params, 'params');
  const exitCode = value['exitCode'];
  return {
    processId: validateProcessId(value['processId']),
    exitCode: exitCode === null || exitCode === undefined ? null : integer(exitCode, 'exitCode'),
  };
}

export function parseOpenManifest(params: unknown): OpenManifestParams {
  return { path: string(record(params, 'params')['path'], 'path') };
}

export function parseWebviewMessage(params: unknown): WebviewMessageParams {
  const value = record(params, 'params');
  if (!('message' in value)) throw invalid('message is required');
  return { message: value['message'] };
}

/** A fresh UUID identifies one restart attempt, including its cancel. */
export function parseRestart(params: unknown): import('./protocol.js').RestartParams {
  const value = record(params, 'restart params');
  const sessionId = value['sessionId'];
  if (Object.keys(value).length !== 1 || typeof sessionId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) throw invalid('sessionId must be a UUID');
  return { sessionId };
}
