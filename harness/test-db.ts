/**
 * Run the whole test suite including the Postgres integration tests.
 * Starts a throwaway Postgres container (pricing-test-db, port 55432) if it is not running, and
 * removes it again afterwards if this script started it. Set TEST_DATABASE_URL to use another
 * scratch database instead. The tests wipe it.
 */
import { execSync, spawnSync } from "node:child_process";

const sh = (cmd: string) => execSync(cmd, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();

let startedHere = false;
if (!process.env.TEST_DATABASE_URL) {
  process.env.TEST_DATABASE_URL = "postgres://pricing:pricing@localhost:55432/pricing_test";
  let state = "";
  try {
    state = sh("docker inspect -f {{.State.Running}} pricing-test-db");
  } catch {}
  if (state !== "true") startedHere = true;
  if (state === "false") sh("docker start pricing-test-db");
  if (state === "") {
    sh(
      "docker run -d --name pricing-test-db -e POSTGRES_USER=pricing -e POSTGRES_PASSWORD=pricing " +
        "-e POSTGRES_DB=pricing_test -p 55432:5432 postgres:17-alpine",
    );
  }
  for (let i = 0; ; i++) {
    try {
      sh("docker exec pricing-test-db pg_isready -U pricing -d pricing_test -h 127.0.0.1");
      break;
    } catch {
      if (i > 60) throw new Error("test database did not become ready");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

const res = spawnSync("npx", ["vitest", "run", ...process.argv.slice(2)], { stdio: "inherit", shell: true });
if (startedHere) spawnSync("docker", ["rm", "-f", "pricing-test-db"], { stdio: "ignore" });
process.exit(res.status ?? 1);
