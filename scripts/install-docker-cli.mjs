import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";

const source =
  "https://download.docker.com/linux/static/stable/x86_64/docker-28.5.2.tgz";
const expectedSha256 =
  "ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d";
const destination = process.argv[2];

if (!destination) {
  throw new Error("Expected a destination path for the Docker CLI archive");
}

let lastError;
for (let attempt = 1; attempt <= 4; attempt += 1) {
  try {
    const response = await fetch(source, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(`Docker CLI download failed with HTTP ${response.status}`);
    }

    const archive = Buffer.from(await response.arrayBuffer());
    const actualSha256 = createHash("sha256").update(archive).digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Docker CLI checksum mismatch: expected ${expectedSha256}, received ${actualSha256}`,
      );
    }

    await writeFile(destination, archive, { mode: 0o600 });
    process.exit(0);
  } catch (error) {
    lastError = error;
    if (attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
    }
  }
}

throw lastError;
