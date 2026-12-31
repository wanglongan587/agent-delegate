import fs from 'node:fs';
import type { LocalFsEntryStat, LocalFsPort } from '../../ports/local-fs.js';

function toEntryStat(st: fs.Stats): LocalFsEntryStat {
  return {
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
  };
}

export const nodeLocalFs: LocalFsPort = {
  exists: (targetPath) => fs.existsSync(targetPath),
  stat: (targetPath) => toEntryStat(fs.statSync(targetPath)),
  lstat: (targetPath) => toEntryStat(fs.lstatSync(targetPath)),
  realpath: (targetPath) => fs.realpathSync(targetPath),
  realpathNative: (targetPath) => fs.realpathSync.native(targetPath),
  accessReadExecute: (targetPath) =>
    fs.accessSync(targetPath, fs.constants.R_OK | fs.constants.X_OK),
  readFileUtf8: (targetPath) => fs.readFileSync(targetPath, 'utf8'),
  readFileBuffer: (targetPath) => fs.readFileSync(targetPath),
  readDirEntries: (dirPath) =>
    fs.readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
      isSymbolicLink: entry.isSymbolicLink(),
    })),
  unlink: (targetPath) => fs.unlinkSync(targetPath),
  mkdirRecursive: (dirPath) => {
    fs.mkdirSync(dirPath, { recursive: true });
  },
  rmRecursiveForce: (targetPath) => fs.rmSync(targetPath, { recursive: true, force: true }),
};
