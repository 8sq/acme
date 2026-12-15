import {
  compareMigrationNames,
  getMigrationMajor,
  getMigrationSequence,
} from "@acme/shared/rules";
import type { Migrations } from "./migrate.server.ts";

// The index of the last migration to keep applied, -1 for none.
export const getTargetIndex = (names: readonly string[], target: string) => {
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

// Only a build of the later major has the code to revert its migrations.
const checkLaterMajors = (
  database: string,
  notInBuild: readonly string[],
  appMajor: number,
) => {
  const later = notInBuild.find((name) => getMigrationMajor(name) > appMajor);
  if (later === undefined) return;

  const major = String(appMajor).padStart(2, "0");
  const command = `node build/server/migrate.js ${major} --db ${database}`;
  const message = `applied ${later} is past this build's major ${major}; roll back with that later build: ${command}`;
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

interface VersionCheck {
  database: string;
  migrations: Migrations;
  targetCount: number;
  appMajor: number;
}

// Steps revert first, then apply; `notInBuild` lists a newer build's.
export const getSteps = (check: VersionCheck, applied: readonly string[]) => {
  const { database, migrations, targetCount, appMajor } = check;
  const names = Object.keys(migrations).toSorted(compareMigrationNames);
  const notInBuild = applied.filter((name) => !names.includes(name));
  checkLaterMajors(database, notInBuild, appMajor);

  const kept = names.slice(0, targetCount);
  const reverted = applied.filter((name) => !kept.includes(name));
  const pending = kept.filter((name) => !applied.includes(name));
  if (notInBuild.length > 0) {
    const isUpToDate =
      pending.length === 0 && reverted.length === notInBuild.length;
    if (isUpToDate) return { steps: [], notInBuild };

    const message = `applied ${notInBuild[0]} is not in this build; migrate with a build that has it`;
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
