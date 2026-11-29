import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseDocument } from './core/parser';
import { PlanDocument } from './core/planModel';
import { IncludeDirective, IndexedDocument, WorkspaceIndex, buildIndex, includeDirectives } from './core/workspace';

/**
 * The plan set, found by following `` `include `` directives out of the
 * documents the editor has open, with those open documents laid over the
 * copies on disk.
 *
 * The Synopsys tools find the rest of a plan set the same way: an include path
 * is relative to the directory of the file that holds the directive (an
 * absolute one is taken as written). There is no workspace scan any more — a
 * plan file nothing open includes, directly or through another include, is not
 * part of any plan set the editor is looking at, and resolving a `subplan`
 * against it would hide the missing include the tool will complain about.
 *
 * This is the half of WS5 that touches the file system, which is why it lives
 * beside `server.ts` and not in `src/core`: core takes a `WorkspaceIndex`
 * interface and never learns that a document has a file behind it.
 *
 * Nothing here runs on a hot path. `current()` is a synchronous walk over
 * models that are already parsed; anything it finds missing is read by
 * `load()`, asynchronously, and the server re-lints once that settles.
 */
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export const uriOfPath = (file: string): string => pathToFileURL(file).href;

/** The path behind a `file:` URI, or undefined for anything else (an untitled
 * buffer, a virtual document): those live only in the open-document overlay. */
export function pathOfUri(uri: string): string | undefined {
  if (!uri.startsWith('file:')) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

/** One spelling per file. Clients encode a `file:` URI their own way (VS Code
 * writes `c%3A` for a drive letter), and an include is resolved to a path, so
 * both are compared through the path. */
const keyOf = (uri: string): string => {
  const file = pathOfUri(uri);
  return file ? uriOfPath(path.resolve(file)) : uri;
};

/** The file an include names, as a key, or undefined when the including
 * document has no file behind it to be relative to. */
export function includeTargetKey(includingUri: string, file: string): string | undefined {
  const normalized = file.replace(/\\/g, '/');
  if (path.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) return uriOfPath(path.resolve(normalized));
  const from = pathOfUri(includingUri);
  return from ? uriOfPath(path.resolve(path.dirname(from), normalized)) : undefined;
}

export class WorkspaceFiles {
  /** Files read for an include, by key. Kept after nothing includes them any
   * more: re-opening the include costs no second read, and `refresh` keeps the
   * copy current. */
  private readonly disk = new Map<string, { uri: string; model: PlanDocument }>();
  /** Keys a read was attempted for and failed. An include naming one is
   * reported rather than retried on every rebuild. */
  private readonly unreadable = new Set<string>();
  private roots: string[] = [];
  private extraRoots: string[] = [];
  private pending = 0;
  private built?: { index: WorkspaceIndex; missing: Set<string>; byKey: Map<string, string> };

  /** `openDocuments` is read on every rebuild, so an open file is always
   * indexed at the version the editor holds rather than the one on disk. */
  constructor(private readonly openDocuments: () => readonly IndexedDocument[]) {}

  /** The workspace folders `initialize` named. Not scanned: they are only what
   * a configured relative path (WS7's modifier file list) is resolved against. */
  setRootPaths(roots: readonly string[]): void {
    this.roots = [...roots];
  }
  rootPaths(): readonly string[] {
    return this.roots;
  }

  /** Files that belong in the plan set although nothing open includes them —
   * the configured modifier files, which the tool is handed with `-mod`. A key
   * that names no readable file simply contributes nothing. */
  setExtraRoots(uris: readonly string[]): void {
    this.extraRoots = uris.map(keyOf);
    this.invalidate();
  }

  /** True once every file the open documents reach has been read (or found
   * unreadable). Diagnostics that depend on the whole plan set wait for it: a
   * half-loaded index would call every plan name unknown and then take it back
   * a moment later. */
  ready(): boolean {
    this.current();
    return this.pending === 0 && this.built!.missing.size === 0;
  }

  /** Drops the built index; the next `current()` rebuilds it. Cheap — the
   * models are already parsed and only the name tables are rebuilt. */
  invalidate(): void {
    this.built = undefined;
  }

  /** The open documents plus everything their includes reach, transitively.
   * An include cycle is harmless: each file is visited once. */
  current(): WorkspaceIndex {
    if (this.built) return this.built.index;
    const open = new Map(this.openDocuments().map(document => [keyOf(document.uri), document]));
    const documents: IndexedDocument[] = [], missing = new Set<string>(), byKey = new Map<string, string>();
    const queue = [...open.keys(), ...this.extraRoots];
    const seen = new Set<string>();
    while (queue.length && documents.length < MAX_FILES) {
      const key = queue.shift()!;
      if (seen.has(key)) continue;
      seen.add(key);
      const document = open.get(key) ?? this.disk.get(key);
      if (!document) {
        if (!this.unreadable.has(key)) missing.add(key);
        continue;
      }
      documents.push(document);
      byKey.set(key, document.uri);
      for (const include of includeDirectives(document.model)) {
        const target = includeTargetKey(document.uri, include.file);
        if (target) queue.push(target);
      }
    }
    this.built = { index: buildIndex(documents), missing, byKey };
    return this.built.index;
  }

  /** Reads every file the last `current()` found missing, repeating until a
   * pass finds nothing new (an included file has includes of its own). Returns
   * whether anything was read, so the caller can skip a re-lint. */
  async load(): Promise<boolean> {
    let changed = false;
    this.pending++;
    try {
      for (;;) {
        this.current();
        const missing = [...this.built!.missing];
        if (!missing.length) break;
        for (const key of missing) {
          if (await this.read(key)) changed = true;
          else this.unreadable.add(key);
        }
        this.invalidate();
      }
    } finally {
      this.pending--;
    }
    return changed;
  }

  /** The URI the index holds a file under, by any spelling of it. */
  uriOf(uri: string): string | undefined {
    this.current();
    return this.built!.byKey.get(keyOf(uri));
  }

  /** The URI an include resolves to, when the file was found. */
  includeTarget(includingUri: string, include: IncludeDirective): string | undefined {
    const key = includeTargetKey(includingUri, include.file);
    if (!key) return undefined;
    this.current();
    return this.built!.byKey.get(key);
  }

  /** The includes in one document that name a file that could not be read.
   * Only meaningful once `ready()`: before then a file may just be unread. */
  unresolvedIncludes(uri: string, model: PlanDocument): IncludeDirective[] {
    return includeDirectives(model).filter(include => {
      const key = includeTargetKey(uri, include.file);
      return !key || this.unreadable.has(key);
    });
  }

  /** Re-reads files the client reports as created, changed or deleted. Returns
   * whether the index actually changed, so the caller can skip a re-lint. */
  async refresh(uris: readonly string[]): Promise<boolean> {
    let changed = false;
    for (const uri of uris) {
      const key = keyOf(uri);
      // Only files the plan set has asked for: anything else is read when, and
      // if, an include starts naming it.
      if (!this.disk.has(key) && !this.unreadable.has(key)) continue;
      if (await this.read(key)) changed = true;
      else {
        // Deleted or renamed away: an include naming it is now unresolved.
        if (this.disk.delete(key)) changed = true;
        this.unreadable.add(key);
      }
    }
    if (changed) this.invalidate();
    return changed;
  }

  /** Reads and parses one file. Returns false when it is gone, unreadable,
   * not a file, or too large to be a plan. */
  private async read(key: string): Promise<boolean> {
    const file = pathOfUri(key);
    if (!file) return false;
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return false;
      this.disk.set(key, { uri: key, model: parseDocument(await readFile(file, 'utf8')) });
      this.unreadable.delete(key);
      return true;
    } catch {
      return false;
    }
  }
}

/** The folders `initialize` named, as file-system paths. `workspaceFolders`
 * first (a multi-root client sends nothing else), then the deprecated
 * `rootUri`/`rootPath` an older client still sends on its own. */
export function initialRoots(params: {
  workspaceFolders?: { uri: string }[] | null;
  rootUri?: string | null;
  rootPath?: string | null;
}): string[] {
  const folders = params.workspaceFolders?.map(folder => pathOfUri(folder.uri));
  const roots = folders?.length ? folders : [params.rootUri ? pathOfUri(params.rootUri) : params.rootPath];
  return roots.filter((root): root is string => !!root);
}
