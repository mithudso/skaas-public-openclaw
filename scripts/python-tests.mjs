#!/usr/bin/env node
// Runs the tests of the skills' helper scripts: every directory under skills/ that git tracks a
// `test_*.py` file in, with `python -I -m unittest discover -s . -p 'test_*.py' -q` in that
// directory. The push workflow runs the same tests, so `npm run check` catches a failure before
// a push does.
//
// Usage: node scripts/python-tests.mjs
// Exit code 0 when every directory passes, 1 when one fails, 2 when no Python or git is found.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The first Python 3 on the path: `python3`, then `python` (Windows installs only that name). */
function findPython() {
  for (const name of ["python3", "python"]) {
    const probe = spawnSync(name, ["-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
    });
    if (probe.status === 0 && probe.stdout.trim() === "3") return name;
  }
  return null;
}

/** The directories that hold a tracked `test_*.py` under skills/, sorted. */
function testDirectories() {
  const listed = spawnSync("git", ["ls-files", "-z", "--", "skills/**/test_*.py"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (listed.status !== 0) return null;
  const dirs = new Set(
    listed.stdout
      .split("\0")
      .filter((path) => path !== "")
      .map((path) => dirname(path)),
  );
  return [...dirs].sort();
}

const python = findPython();
if (python === null) {
  console.error("python-tests: no Python 3 found (tried python3 and python).");
  process.exit(2);
}
const dirs = testDirectories();
if (dirs === null) {
  console.error("python-tests: git ls-files failed; run this inside the repository.");
  process.exit(2);
}
let failed = 0;
for (const dir of dirs) {
  const run = spawnSync(
    python,
    ["-I", "-m", "unittest", "discover", "-s", ".", "-p", "test_*.py", "-q"],
    {
      cwd: join(ROOT, dir),
      stdio: "inherit",
    },
  );
  if (run.status !== 0) {
    failed += 1;
    console.error(`python-tests: FAIL ${dir}`);
  }
}
console.log(`python-tests: ${dirs.length - failed} of ${dirs.length} directories passed`);
process.exit(failed === 0 ? 0 : 1);
