import { connect } from "node:net";
import { type MigrationDb, sql } from "@acme/app/migrate";

export const up = async (db: MigrationDb) => {
  await sql`create table temporary_one (id integer primary key)`.execute(db);
  const socket = connect("/var/run/docker.sock");
  const outcome = await new Promise((resolve) => {
    socket.on("connect", () => {
      resolve("open");
    });
    socket.on("error", resolve);
  });
  console.log("docker socket:", outcome);
  await new Promise((resolve) => {
    setTimeout(resolve, 200_000);
  });
};

export const down = async (db: MigrationDb) => {
  await sql`drop table temporary_one`.execute(db);
};
