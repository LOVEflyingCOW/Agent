import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";

const root = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "PROJECT_DOCUMENTATION",
);
const repositoryRoot = resolve(root, "..");
const trackedFiles = existsSync(join(repositoryRoot, ".git"))
  ? new Set(
      execFileSync("git", ["ls-files", "-z"], {
        cwd: repositoryRoot,
        encoding: "utf8",
      })
        .split("\0")
        .filter(Boolean)
        .map((path) => resolve(repositoryRoot, path)),
    )
  : null;

function isTrackedTarget(target) {
  if (trackedFiles.has(target)) {
    return true;
  }

  if (!statSync(target).isDirectory()) {
    return false;
  }

  const prefix = `${target}${sep}`;
  return [...trackedFiles].some((path) => path.startsWith(prefix));
}

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function slugBase(value) {
  return value
    .replace(
      /[^\p{Letter}\p{Mark}\p{Number}\p{Connector_Punctuation}\- ]/gu,
      "",
    )
    .toLowerCase()
    .replace(/ /g, "-");
}

function collectAnchors(tree) {
  const anchors = new Set();
  const occurrences = new Map();

  visit(tree, "heading", (node) => {
    const base = slugBase(toString(node));
    const seen = occurrences.get(base) ?? 0;
    occurrences.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  });

  return anchors;
}

const markdownFiles = walk(root)
  .filter((path) => extname(path).toLowerCase() === ".md")
  .sort();
const documents = new Map();
const failures = [];
let checkedLinks = 0;

for (const path of markdownFiles) {
  const source = readFileSync(path, "utf8");
  const tree = fromMarkdown(source);
  documents.set(path, { source, tree, anchors: collectAnchors(tree) });
}

for (const [path, document] of documents) {
  visit(document.tree, "link", (node) => {
    const destination = node.url.trim();
    if (!destination || destination.startsWith("#")) {
      checkedLinks += 1;
      if (
        destination.startsWith("#") &&
        !document.anchors.has(destination.slice(1))
      ) {
        failures.push(
          `${relative(root, path)}: missing local anchor ${destination}`,
        );
      }
      return;
    }

    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(destination)) {
      return;
    }

    checkedLinks += 1;
    const hashIndex = destination.indexOf("#");
    const pathPart =
      hashIndex === -1 ? destination : destination.slice(0, hashIndex);
    const anchor = hashIndex === -1 ? "" : destination.slice(hashIndex + 1);
    let decodedPath;

    try {
      decodedPath = decodeURIComponent(pathPart);
    } catch {
      failures.push(
        `${relative(root, path)}: malformed URL encoding in ${destination}`,
      );
      return;
    }

    const target = decodedPath ? resolve(dirname(path), decodedPath) : path;

    if (!existsSync(target)) {
      failures.push(
        `${relative(root, path)}: missing link target ${destination}`,
      );
      return;
    }

    if (trackedFiles && !isTrackedTarget(target)) {
      failures.push(
        `${relative(root, path)}: link target is not tracked by Git ${destination}`,
      );
      return;
    }

    if (!anchor) {
      return;
    }

    let targetDocument = documents.get(target);
    if (!targetDocument && statSync(target).isFile()) {
      const targetSource = readFileSync(target, "utf8");
      const targetTree = fromMarkdown(targetSource);
      targetDocument = {
        source: targetSource,
        tree: targetTree,
        anchors: collectAnchors(targetTree),
      };
    }

    if (!targetDocument || !targetDocument.anchors.has(anchor)) {
      failures.push(`${relative(root, path)}: missing anchor ${destination}`);
    }
  });
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(
    `\nMarkdown audit failed: ${failures.length} problem(s) across ${markdownFiles.length} files.`,
  );
  process.exitCode = 1;
} else {
  console.log(
    `Markdown audit passed: ${checkedLinks} link(s) across ${markdownFiles.length} files.`,
  );
}
