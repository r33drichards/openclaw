import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  rmdirSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(fileURLToPath(new URL("./state/mode-", import.meta.url)));
try {
  const fd = openSync(directory, "r");
  try {
    for (const requested of [0o700, 0o500, 0o700]) {
      chmodSync(directory, requested);
      const byPath = lstatSync(directory).mode & 0o777;
      const byHandle = fstatSync(fd).mode & 0o777;
      const octal = (mode) => mode.toString(8).padStart(3, "0");
      console.log("Requested", octal(requested), "lstat", octal(byPath), "fstat", octal(byHandle));
      if (byPath !== requested || byHandle !== requested) {
        process.exitCode = 1;
      }
    }
  } finally {
    closeSync(fd);
  }
} finally {
  rmdirSync(directory);
}
