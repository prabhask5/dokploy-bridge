// Persistent state in one JSON file, written atomically (temp file + rename). Its shape is a
// compatibility promise to running installs: add fields, never rename or repurpose them.
// ARCHITECTURE.md "State" describes every key.
import fs from "node:fs";
import path from "node:path";

export function createStore(file) {
  let state = { baselined: false, apps: {}, reported: {}, previews: {}, pending: {} };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    if (e.code !== "ENOENT")
      throw new Error(`cannot read state file ${file}: ${e.message}`, { cause: e });
  }
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 1));
    fs.renameSync(`${file}.tmp`, file);
  };
  return { state, save };
}
