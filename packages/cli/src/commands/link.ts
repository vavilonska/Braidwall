import { activeProject, type Client } from '../client.ts';
import { writeJson } from '../config-store.ts';
import { saveLinkPath, snapshotFile, type Repository } from '../repository.ts';

export async function link(repo: Repository, client: Client, file?: string) {
  const snapshotPath = file ?? repo.snapshotPath;
  if (snapshotPath !== undefined) snapshotFile(repo, snapshotPath);
  const hints = { serverUrl: client.serverUrl, projectId: await activeProject(client), snapshotPath };
  writeJson(saveLinkPath(repo), hints);
  return hints;
}
