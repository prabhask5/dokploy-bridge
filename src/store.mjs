// Persistent state in one JSON file, written atomically (temp file, flushed to disk, renamed). Its
// shape is a compatibility promise to running installs: add fields, never rename or repurpose
// them. ARCHITECTURE.md "State" describes every key.
//
// The file before each write is kept as `<file>.bak`. A state file that can't be read (a power
// cut on a file system that lost the last write) falls back to that copy, a few seconds older,
// and says so. With neither readable the bridge refuses to start: starting over would forget which
// checks are open and which monitors are its own.
import fs from "node:fs";
import path from "node:path";

const EMPTY = () => ({ baselined: false, apps: {}, reported: {}, previews: {}, pending: {} });

function read(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("not a JSON object");
    return { parsed };
  } catch (e) {
    return { error: e };
  }
}

export function createStore(file, { log } = {}) {
  let state = EMPTY();
  const main = read(file);
  if (main.parsed) state = { ...state, ...main.parsed };
  else if (main.error.code !== "ENOENT") {
    const backup = read(`${file}.bak`);
    if (!backup.parsed)
      throw new Error(`cannot read state file ${file}: ${main.error.message}`, {
        cause: main.error,
      });
    state = { ...state, ...backup.parsed };
    // The damaged file is kept beside it for a look, never overwritten.
    fs.copyFileSync(file, `${file}.damaged-${Date.now()}`);
    // The good copy takes the damaged file's place, so the next write keeps a good .bak.
    fs.copyFileSync(`${file}.bak`, file);
    (log?.info || console.info)(
      `state file ${file} could not be read (${main.error.message}); using ${file}.bak, the copy from the write before`,
    );
  }

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, JSON.stringify(state, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.copyFileSync(file, `${file}.bak`);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    fs.renameSync(tmp, file);
  };
  return { state, save };
}
