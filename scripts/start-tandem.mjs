#!/usr/bin/env node
import { runCli } from "./start-tandem/runner.mjs";

const exitCode = await runCli();
process.exitCode = exitCode;
