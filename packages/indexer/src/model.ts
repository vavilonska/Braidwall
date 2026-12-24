import type { CodeEdge, CodeSymbol, CodeVersion, IndexReason } from '@braidwall/shared';

export type Changes = ReadonlyMap<string, string | null>;

/** A published revision is immutable. Workspace overlays have the same
 * revision as their base; their name is scoped to the authenticated actor. */
export interface GraphView extends CodeVersion {
  files: ReadonlyMap<string, string>; // normalized POSIX path -> SHA-256 of UTF-8 content
  nodes: ReadonlyMap<string, CodeSymbol>;
  byName: ReadonlyMap<string, readonly Pick<CodeSymbol, 'id'>[]>;
  fileNodes(path: string): readonly Pick<CodeSymbol, 'id'>[];
  edges: readonly CodeEdge[];
  source(path: string): string | undefined;
}

export interface GitSource {
  remote: string;
  branch: string;
  sshKeyFile?: string;
  knownHostsFile?: string;
  username?: string;
  tokenFile?: string;
  caFile?: string;
}

export class IndexError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 503;
  readonly reason?: IndexReason;
  constructor(status: IndexError['status'], message: string, reason?: IndexReason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}
