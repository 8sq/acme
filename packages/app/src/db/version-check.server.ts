import {
  compareMigrationNames,
  getMajorPrefix,
  getMigrationMajor,
  getMigrationSequence,
} from "@acme/shared/rules";
import type { Migrations } from "./migrate.server.ts";
import type { DatabaseRun } from "./migrator.server.ts";

interface VersionCheck extends DatabaseRun {
  appMajor: number;
}

// The migrate.js of each build target. Only local D1 has no restore point.
const getScript = ({ d1Lock, restorePoint }: DatabaseRun) => {
  if (d1Lock === undefined) return "build/server/migrate.js";

  return restorePoint === undefined
    ? "build/migrate.js --local"
    : "build/migrate.js";
};

// The index of the last migration to keep applied, -1 for none.
const getTargetIndex = (names: readonly string[], target: string) => {
  if (target === "none") {
    return -1;
  }

  if (/^\d+$/u.test(target)) {
    const major = Number(target);
    return names.findLastIndex((name) => getMigrationMajor(name) === major);
  }

  const version = /^(\d+)_(\d+)$/u.exec(target);
  if (version === null) {
    return names.indexOf(target);
  }

  const [major, sequence] = version.slice(1).map(Number);
  return names.findIndex((name) => {
    const isMajor = getMigrationMajor(name) === major;
    return isMajor && getMigrationSequence(name) === sequence;
  });
};

// How many migrations, in name order, stay applied; all without a target.
export const getTargetCount = (
  database: string,
  names: readonly string[],
  target: string | undefined,
) => {
  if (target === undefined) return names.length;

  const index = getTargetIndex(names, target);
  if (index !== -1 || target === "none") return index + 1;

  const majors = new Set(names.map((name) => getMajorPrefix(name)));
  const known = names.length === 0 ? "none" : `only ${[...majors].join(", ")}`;
  const reason = /^\d+$/u.test(target)
    ? `no migrations of major ${target} in this build, ${known}`
    : "no such migration in this build";
  const message = `database "${database}": unknown target "${target}": ${reason}`;
  throw new Error(message);
};

// Only a build of the later major has the code to revert its migrations.
const checkLaterMajors = (
  check: VersionCheck,
  names: readonly string[],
  notInBuild: readonly string[],
) => {
  const { database, appMajor } = check;
  const later = notInBuild.find((name) => getMigrationMajor(name) > appMajor);
  if (later === undefined) return;

  // Not `appMajor`: it may have no migrations here, so no target either.
  const last = names.at(-1);
  const target = last === undefined ? "none" : getMajorPrefix(last);
  const warning =
    last === undefined ? " (reverts every migration, dropping their data)" : "";
  const major = String(appMajor).padStart(2, "0");
  const command = `node ${getScript(check)} ${target} --db ${database}`;
  const message = `applied ${later} is past this build's major ${major}; roll back with that later build: ${command}${warning}`;
  throw new Error(message);
};

// Only a hotfix of an older major may run after later migrations have.
const checkLate = (
  migrations: Migrations,
  names: readonly string[],
  applied: readonly string[],
) => {
  const last = applied.at(-1);
  if (last === undefined) return;

  const late = names.find((name) => {
    const isLate = compareMigrationNames(name, last) < 0;
    const isOlderMajor = getMigrationMajor(name) < getMigrationMajor(last);
    const isLateHotfix = migrations[name]?.hotfix === true && isOlderMajor;
    return isLate && !applied.includes(name) && !isLateHotfix;
  });
  if (late !== undefined) {
    const message = `${late} is not applied, but the later ${last} is; only a hotfix of an older major runs late`;
    throw new Error(message);
  }
};

// Steps revert first, then apply; `notInBuild` lists a newer build's.
export const getSteps = (check: VersionCheck, applied: readonly string[]) => {
  const { migrations, targetCount, hasTarget } = check;
  const names = Object.keys(migrations).toSorted(compareMigrationNames);
  const notInBuild = applied.filter((name) => !names.includes(name));
  checkLaterMajors(check, names, notInBuild);

  const kept = names.slice(0, targetCount);
  const reverted = applied.filter((name) => !kept.includes(name));
  const pending = kept.filter((name) => !applied.includes(name));
  if (notInBuild.length > 0) {
    const isUpToDate =
      pending.length === 0 && reverted.length === notInBuild.length;
    // An explicit target is only reached with nothing applied past it.
    const target = kept.at(-1);
    const past = notInBuild.find((name) => {
      return target === undefined || compareMigrationNames(name, target) > 0;
    });
    const isReached = !hasTarget || past === undefined;
    if (isUpToDate && isReached) return { steps: [], notInBuild };

    const message = `applied ${past ?? notInBuild[0]} is not in this build; migrate with a build that has it`;
    throw new Error(message);
  }

  checkLate(migrations, names, applied);
  const steps = [
    ...reverted
      .toReversed()
      .map((name) => ({ name, direction: "down" as const })),
    ...pending.map((name) => ({ name, direction: "up" as const })),
  ];
  return { steps, notInBuild };
};
