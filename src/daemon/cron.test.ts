import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cronHourInterval,
  generateCronLine,
  install,
  parseCronCadence,
  removeVirLines,
  status,
  uninstall,
  VIR_CRON_MARKER,
} from "./cron.js";

describe("generateCronLine", () => {
  it("produces the correct schedule for a 3h cadence", () => {
    const line = generateCronLine(3, "vir run --yes");
    expect(line).toBe("0 */3 * * * vir run --yes # vir-cli");
  });

  it("tags every line with the vir-cli marker", () => {
    expect(generateCronLine(6, "vir run --yes")).toContain(VIR_CRON_MARKER);
  });

  it("clamps fractional cadence to a valid integer hour field", () => {
    expect(generateCronLine(1.4, "cmd")).toBe("0 */1 * * * cmd # vir-cli");
    expect(generateCronLine(0.2, "cmd")).toBe("0 */1 * * * cmd # vir-cli");
  });

  it("clamps cadence above 23h to 23 so the hour field stays valid", () => {
    expect(generateCronLine(48, "cmd")).toBe("0 */23 * * * cmd # vir-cli");
  });
});

describe("cronHourInterval", () => {
  it("rounds to the nearest hour", () => {
    expect(cronHourInterval(2.6)).toBe(3);
  });

  it("never returns less than 1", () => {
    expect(cronHourInterval(0)).toBe(1);
    expect(cronHourInterval(0.4)).toBe(1);
  });

  it("never exceeds 23", () => {
    expect(cronHourInterval(100)).toBe(23);
  });
});

describe("parseCronCadence", () => {
  it("extracts the cadence from a vir cron line", () => {
    expect(parseCronCadence("0 */3 * * * vir run --yes # vir-cli")).toBe(3);
  });

  it("parses a generated line round-trip", () => {
    expect(parseCronCadence(generateCronLine(8, "vir run --yes"))).toBe(8);
  });

  it("returns null when the hour field is not an interval", () => {
    expect(parseCronCadence("0 4 * * * some-job")).toBeNull();
  });

  it("returns null for a malformed line", () => {
    expect(parseCronCadence("")).toBeNull();
  });
});

describe("removeVirLines", () => {
  it("preserves the user's other crontab entries", () => {
    const crontab = [
      "0 9 * * * /usr/bin/backup.sh",
      "0 */3 * * * vir run --yes # vir-cli",
      "30 2 * * 0 /usr/bin/cleanup.sh",
    ].join("\n");
    const result = removeVirLines(crontab);
    expect(result).toContain("/usr/bin/backup.sh");
    expect(result).toContain("/usr/bin/cleanup.sh");
    expect(result).not.toContain(VIR_CRON_MARKER);
  });

  it("removes every vir line if multiple are somehow present", () => {
    const crontab = [
      "0 */3 * * * old vir cmd # vir-cli",
      "0 */6 * * * new vir cmd # vir-cli",
      "0 9 * * * keep-me",
    ].join("\n");
    const result = removeVirLines(crontab).trim();
    expect(result).toBe("0 9 * * * keep-me");
  });

  it("returns an empty string when only vir lines existed", () => {
    expect(removeVirLines("0 */3 * * * vir run # vir-cli")).toBe("");
  });
});

// Runs the real install/uninstall against a fake `crontab` on PATH: `-l`
// prints or fails as scripted, `-` saves stdin to `written`.
describe("install and uninstall never lose the user's other jobs", () => {
  let bin: string;
  let written: string;
  const realPath = process.env.PATH;
  const opts = { nodePath: "/usr/bin/node", cliPath: "/opt/vir/cli.js", cadenceHours: 4 };

  function fakeCrontab(list: string): void {
    const file = join(bin, "crontab");
    writeFileSync(file, `#!/bin/sh\nif [ "$1" = "-l" ]; then\n${list}\nfi\ncat > '${written}'\n`);
    chmodSync(file, 0o755);
  }

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "vir-cron-"));
    written = join(bin, "written");
    process.env.PATH = `${bin}:${realPath}`;
  });
  afterEach(() => {
    process.env.PATH = realPath;
    rmSync(bin, { recursive: true, force: true });
  });

  it("refuses to write when the crontab could not be read", () => {
    fakeCrontab('echo "crontab: Permission denied" >&2; exit 1');
    expect(() => install(opts)).toThrow(/Permission denied/);
    expect(() => uninstall()).toThrow(/Permission denied/);
    expect(existsSync(written)).toBe(false);
  });

  it.each([
    "no crontab for alice",
    "crontab: no crontab for alice",
    "crontab: can't open 'alice': No such file or directory",
  ])("treats %j as an empty crontab", (message) => {
    fakeCrontab(`echo "${message}" >&2; exit 1`);
    install(opts);
    expect(readFileSync(written, "utf8")).toMatch(/^0 \*\/4 .*# vir-cli\n$/);
  });

  it("keeps the user's other entries", () => {
    fakeCrontab('echo "5 4 * * * backup"; exit 0');
    install(opts);
    expect(readFileSync(written, "utf8")).toContain("5 4 * * * backup\n0 */4");
  });

  it("status still answers when the crontab could not be read", () => {
    fakeCrontab('echo "crontab: Permission denied" >&2; exit 1');
    expect(status().installed).toBe(false);
  });
});
