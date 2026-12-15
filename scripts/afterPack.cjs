const fs = require("node:fs");
const path = require("node:path");

function normalizeModificationTimes(directory, timestamp) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      normalizeModificationTimes(entryPath, timestamp);
      fs.utimesSync(entryPath, timestamp, timestamp);
    } else if (entry.isSymbolicLink()) {
      fs.lutimesSync(entryPath, timestamp, timestamp);
    } else {
      fs.utimesSync(entryPath, timestamp, timestamp);
    }
  }
  fs.utimesSync(directory, timestamp, timestamp);
}

exports.afterPack = async (context) => {
  const sourceDateEpoch = process.env.SOURCE_DATE_EPOCH;
  if (sourceDateEpoch === undefined || !/^[0-9]+$/u.test(sourceDateEpoch)) {
    throw new Error("SOURCE_DATE_EPOCH is not set");
  }
  normalizeModificationTimes(
    context.appOutDir,
    new Date(Number(sourceDateEpoch) * 1000),
  );
};
