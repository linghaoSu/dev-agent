import { randomBytes } from "node:crypto";
import { chmod, link, lstat, open, unlink } from "node:fs/promises";
import { readSmall } from "./actor-io.mjs";

const directory = "/run/ci-agent-project-input";
const maxInput = 2 * 1024 * 1024;

export async function prepareProjectNotice(input) {
  const harvest = input.profileHarvest;
  const notice = harvest ?? input.changeNotice;
  const inputPath = `${directory}/${harvest ? "harvest-input" : "change-notice"}.json`;
  if (input.reviewMode !== undefined || input.baseSha !== input.targetSha || typeof notice?.inputJson !== "string"
    || Buffer.byteLength(notice.inputJson) > maxInput || (harvest ? input.changeNotice !== undefined : !Number.isSafeInteger(notice.mergeRequestIid))) {
    throw new Error("Invalid profile input");
  }
  const data = JSON.parse(notice.inputJson);
  if (harvest) {
    if (data?.version !== 1 || data.project?.id !== harvest.projectId || data.project.path !== harvest.projectPath
      || !Array.isArray(data.window?.mergeRequests)) throw new Error("Invalid harvest evidence");
  } else if (data?.mergeRequest?.iid !== notice.mergeRequestIid || !Array.isArray(data.changes)) throw new Error("Invalid profile evidence");
  const contents = JSON.stringify({ ...data, projectReference: { path: "/run/ci-agent-project-reference", headSha: input.targetSha } });
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== 0) throw new Error("Unprotected profile input volume");
  // Substrate starts durable directories at 0777. Only the Manager prepares the input before issuing a Runner start.
  await chmod(directory, 0o700);

  const existing = await lstat(inputPath).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!existing) {
    const temp = `${inputPath}.${randomBytes(16).toString("hex")}`;
    const file = await open(temp, "wx", 0o400);
    try {
      try {
        await file.writeFile(contents);
        await file.chmod(0o444);
        await file.sync();
      } finally { await file.close(); }
      try { await link(temp, inputPath); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    } finally { await unlink(temp); }
  }
  const file = await lstat(inputPath);
  if (!file.isFile() || file.uid !== 0 || (file.mode & 0o777) !== 0o444
    || (await readSmall(inputPath, maxInput + 512)) !== contents) throw new Error("Profile input differs from its saved reference");
  await chmod(directory, 0o555);
}
