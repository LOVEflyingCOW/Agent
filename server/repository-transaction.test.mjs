import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RepositoryService } from "./repository.mjs";

const workspaceId = "workspace-transaction-test";

test("multi-file apply restores every destination after a middle rename failure", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-transaction-root-"));
  const transactionDirectory = path.join(
    path.dirname(root),
    `${path.basename(root)}-transactions`,
  );
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(transactionDirectory, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, "src"));
  const original = {
    "src/first.ts": "export const first = 'before';\n",
    "src/second.ts": "export const second = 'before';\n",
    "src/third.ts": "export const third = 'before';\n",
  };
  for (const [relative, content] of Object.entries(original)) {
    writeFileSync(path.join(root, relative), content, "utf8");
  }

  let renameCount = 0;
  const repository = new RepositoryService(root, null, {
    transactionDirectory,
    renameFile(staged, destination) {
      renameCount += 1;
      if (renameCount === 2) {
        throw new Error("injected middle rename failure");
      }
      renameSync(staged, destination);
    },
  });
  const proposal = await repository.proposeFiles(workspaceId, [
    {
      path: "src/first.ts",
      content: "export const first = 'after';\n",
    },
    {
      path: "src/second.ts",
      content: "export const second = 'after';\n",
    },
    {
      path: "src/third.ts",
      content: "export const third = 'after';\n",
    },
  ]);

  assert.throws(
    () =>
      repository.applyProposal(workspaceId, proposal.id, {
        approved: true,
      }),
    /injected middle rename failure/,
  );

  for (const [relative, content] of Object.entries(original)) {
    assert.equal(readFileSync(path.join(root, relative), "utf8"), content);
  }
  assert.equal(repository.getProposal(workspaceId, proposal.id).status, "failed");
  assert.deepEqual(readdirSync(transactionDirectory), []);
});
