import type { Config } from "@/config"
import type { ProjectID } from "@/project/schema"
import { readBudgeted, readBudgetedSectionAware } from "./budgeted-read"
import { checkpointPath, globalMemoryPath, memoryPath, notesPath } from "./checkpoint-paths"
import type { SessionID } from "./schema"

export async function readRebuildFiles(
  cfg: Config.Info,
  sessionID: SessionID,
  projectID: ProjectID,
  projectFile = memoryPath(projectID),
) {
  const caps = cfg.checkpoint?.push_caps
  const [checkpoint, global, project, notes] = await Promise.all([
    readBudgetedSectionAware(checkpointPath(sessionID), caps?.checkpoint ?? 11_000),
    readBudgetedSectionAware(globalMemoryPath(), caps?.global ?? 6000),
    readBudgetedSectionAware(projectFile, caps?.memory ?? 10_000),
    readBudgeted(notesPath(sessionID), caps?.notes ?? 6000),
  ])
  return {
    checkpoint: checkpoint?.text ?? "",
    global: global?.text ?? "",
    project: project?.text ?? "",
    notes: notes?.text ?? "",
  }
}
