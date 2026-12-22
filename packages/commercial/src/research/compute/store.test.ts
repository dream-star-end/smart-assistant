import assert from "node:assert/strict";
import { test } from "node:test";
import { cancel, enqueue, get } from "./store.js";

test("malformed external identifiers never reach a PostgreSQL UUID cast", async () => {
  for (const id of ["wrong", "", "123e4567-e89b-12d3-a456-426614174000/garbage"]) {
    assert.equal(await get(1, id), null);
    assert.equal(await cancel(1, id), null);
    await assert.rejects(enqueue(1, "r", {
      title: "test", engine: "octave", script: "disp(1)", params: {},
    }, null, id), /^Error: parent$/);
  }
});
