import { readFileSync } from "node:fs";
import Sqlite from "better-sqlite3";

export function releaseFixture(path = ":memory:", uid = "3"): Sqlite.Database {
  const db = new Sqlite(path);
  const scripts = new URL("../../../../../scripts/", import.meta.url);
  const lib = readFileSync(new URL("v5-lease-lib.sh", scripts), "utf8");
  db.exec(lib.slice(lib.indexOf("CREATE TABLE IF NOT EXISTS lease ("), lib.indexOf("\nSQL\n", lib.indexOf("CREATE TABLE IF NOT EXISTS lease ("))));
  db.exec(readFileSync(new URL("lib/v5-lease-notices.sql", scripts), "utf8").replace(".bail on", ""));
  db.exec(`INSERT INTO release_subscription_v1 VALUES('r','${uid}','agent:main:webchat:dm:original','p','verify');
    INSERT INTO lease(id,owner,owner_uid,resource,mode,status,created_at,updated_at,want_sha)
    VALUES ('r','private','${uid}','deploy:selfhost','ride','satisfied','x','x','abcd1234');
    INSERT INTO event(subject_id,event,actor,detail,created_at) VALUES
      ('r','registered','private','secret','12:01'),('r','satisfied','private','secret','12:00');
    INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,created_at,deadline)
    VALUES('lease:r:satisfied','lsc-1','r','satisfied','session','agent:main:webchat:dm:original','verify','pending','x','2099-01-01T00:00:00Z');`);
  return db;
}
