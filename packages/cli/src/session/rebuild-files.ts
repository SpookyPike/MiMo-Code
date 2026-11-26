import type { Config } from "@/config"
import type { ProjectID } from "@/project/schema"
import { readBudgeted, readBudgetedSectionAware } from "./budgeted-read"
import { checkpointPath, globalMemoryPath, memoryPath, notesPath } from "./checkpoint-paths"
import type { SessionID } from "./schema"

export function rebuildFilePaths(sessionID: SessionID, projectID: ProjectID) {
  return {
    checkpoint: checkpointPath(sessionID),
    global: globalMemoryPath(),
    project: memoryPath(projectID),
    notes: notesPath(sessionID),
  }
}

export async function readRebuildFiles(cfg: Config.Info, files: ReturnType<typeof rebuildFilePaths>) {
  const caps = cfg.checkpoint?.push_caps
  const [checkpoint, global, project, notes] = await Promise.all([
    readBudgetedSectionAware(files.checkpoint, caps?.checkpoint ?? 11_000),
    readBudgetedSectionAware(files.global, caps?.global ?? 6000),
    readBudgetedSectionAware(files.project, caps?.memory ?? 10_000),
    readBudgeted(files.notes, caps?.notes ?? 6000),
  ])
  return { checkpoint, global, project, notes }
}
