import fs from 'node:fs';
import path from 'node:path';
import {
  classifyDirentKind,
  isStrictUtf8,
  pathExistsNoFollow,
  detectBlockingSpecialEntry,
  type GitBlockingHit,
  GIT_ALTERNATES_DIR_SCAN_MAX_ENTRIES,
  GIT_ALTERNATES_MAX_DEPTH,
  GIT_ALTERNATES_MAX_LINES,
  HEAD_SYMREF_MAX_HOPS,
  readRegularFileSafeFollow,
  readSmallRegularFileTrimmed,
  safeRealpathOrSelf,
} from './git-fs-primitives.js';

function parseAlternatesEntries(
  rawContent: string,
  maxEntries: number,
):
  | { readonly exceeded: true; readonly invalidUtf8: false }
  | { readonly exceeded: false; readonly invalidUtf8: true }
  | { readonly exceeded: false; readonly invalidUtf8: false; readonly entries: readonly string[] } {
  const buf = Buffer.from(rawContent, 'utf8');
  const entries: string[] = [];
  let pos = 0;

  const decodeEntryBytes = (bytes: Uint8Array): string | null =>
    isStrictUtf8(bytes) ? Buffer.from(bytes).toString('utf8') : null;

  while (pos < buf.length) {
    if (buf[pos] === 0x0a /* '\n' */) {
      pos += 1;
      continue;
    }

    if (buf[pos] === 0x22 /* '"' */) {
      const outBytes: number[] = [];
      let i = pos + 1;
      let closed = false;
      while (i < buf.length) {
        const b = buf[i]!;
        if (b === 0x22 /* '"' */) {
          closed = true;
          i += 1;
          break;
        }
        if (b === 0x5c /* '\\' */ && i + 1 < buf.length) {
          const next = buf[i + 1]!;
          if (next === 0x61 /* 'a' */) {
            outBytes.push(0x07);
            i += 2;
            continue;
          }
          if (next === 0x62 /* 'b' */) {
            outBytes.push(0x08);
            i += 2;
            continue;
          }
          if (next === 0x66 /* 'f' */) {
            outBytes.push(0x0c);
            i += 2;
            continue;
          }
          if (next === 0x6e /* 'n' */) {
            outBytes.push(0x0a);
            i += 2;
            continue;
          }
          if (next === 0x72 /* 'r' */) {
            outBytes.push(0x0d);
            i += 2;
            continue;
          }
          if (next === 0x74 /* 't' */) {
            outBytes.push(0x09);
            i += 2;
            continue;
          }
          if (next === 0x76 /* 'v' */) {
            outBytes.push(0x0b);
            i += 2;
            continue;
          }
          if (next === 0x22 /* '"' */ || next === 0x5c /* '\\' */) {
            outBytes.push(next);
            i += 2;
            continue;
          }
          if (
            next >= 0x30 &&
            next <= 0x33 &&
            i + 3 < buf.length &&
            buf[i + 2]! >= 0x30 &&
            buf[i + 2]! <= 0x37 &&
            buf[i + 3]! >= 0x30 &&
            buf[i + 3]! <= 0x37
          ) {
            const octVal =
              ((next - 0x30) << 6) | ((buf[i + 2]! - 0x30) << 3) | (buf[i + 3]! - 0x30);
            outBytes.push(octVal);
            i += 4;
            continue;
          }
          outBytes.push(next);
          i += 2;
          continue;
        }
        outBytes.push(b);
        i += 1;
      }

      if (closed) {
        // Octal escapes can synthesise byte sequences that are not valid UTF-8 (e.g. `\377`).
        // Such a name cannot be represented losslessly, so fail closed instead of inspecting
        // a U+FFFD-substituted pathname that differs from the one Git would open.
        const decoded = decodeEntryBytes(Buffer.from(outBytes));
        if (decoded === null) {
          return { exceeded: false, invalidUtf8: true };
        }
        entries.push(decoded);
        if (entries.length > maxEntries) {
          return { exceeded: true, invalidUtf8: false };
        }
        pos = i < buf.length ? i + 1 : buf.length;
        continue;
      }
    }

    const nlIdx = buf.indexOf(0x0a, pos);
    const end = nlIdx === -1 ? buf.length : nlIdx;
    if (end > pos && buf[pos] !== 0x23 /* '#' */) {
      const decoded = decodeEntryBytes(buf.subarray(pos, end));
      if (decoded === null) {
        return { exceeded: false, invalidUtf8: true };
      }
      entries.push(decoded);
      if (entries.length > maxEntries) {
        return { exceeded: true, invalidUtf8: false };
      }
    }
    pos = nlIdx === -1 ? buf.length : nlIdx + 1;
  }

  return { exceeded: false, invalidUtf8: false, entries };
}

function scanAlternateSubdirForBlocking(dirAbs: string, altDisplay: string): GitBlockingHit | null {
  const dirKind = detectBlockingSpecialEntry(dirAbs);
  if (dirKind !== null) {
    return { path: altDisplay, kind: `alternates_${dirKind}` };
  }
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return null;
  }
  let count = 0;
  for (const dirent of dirents) {
    count += 1;
    if (count > GIT_ALTERNATES_DIR_SCAN_MAX_ENTRIES) {
      return { path: altDisplay, kind: 'alternates_dir_limit_exceeded' };
    }
    const info = classifyDirentKind(dirent, path.join(dirAbs, dirent.name));
    if (info.blockingKind !== null) {
      return { path: altDisplay, kind: `alternates_${info.blockingKind}` };
    }
  }
  return null;
}

export function scanAlternatesFileForBlockingEntries(
  altAbs: string,
  objectsDir: string,
  altDisplay: string,
  depth: number,
  visitedAltDirs: Set<string>,
): GitBlockingHit | null {
  if (depth > GIT_ALTERNATES_MAX_DEPTH) {
    if (pathExistsNoFollow(altAbs)) {
      return { path: altDisplay, kind: 'alternates_depth_exceeded' };
    }
    return null;
  }

  const readRes = readRegularFileSafeFollow(altAbs, 65_536, false);
  if (readRes.kind === 'blocking') {
    return {
      path: altDisplay,
      kind: depth === 0 ? readRes.blockingKind : `alternates_${readRes.blockingKind}`,
    };
  }
  if (readRes.kind === 'too_large') {
    return { path: altDisplay, kind: 'alternates_too_large' };
  }
  if (readRes.kind === 'invalid_utf8') {
    return { path: altDisplay, kind: 'alternates_invalid_utf8' };
  }
  if (readRes.kind !== 'file') {
    return null;
  }

  const realObjectsDir = safeRealpathOrSelf(objectsDir);
  const objBases = realObjectsDir !== objectsDir ? [objectsDir, realObjectsDir] : [objectsDir];

  const parsedEntries = parseAlternatesEntries(readRes.content, GIT_ALTERNATES_MAX_LINES);
  if (parsedEntries.exceeded) {
    return { path: altDisplay, kind: 'alternates_limit_exceeded' };
  }
  if (parsedEntries.invalidUtf8) {
    return { path: altDisplay, kind: 'alternates_invalid_utf8' };
  }

  for (const line of parsedEntries.entries) {
    if (line.length === 0 || line.includes('\0')) {
      continue;
    }

    const seenAltDirs = new Set<string>();
    for (const baseObjDir of objBases) {
      const altDir = path.resolve(baseObjDir, line);
      if (seenAltDirs.has(altDir)) {
        continue;
      }
      seenAltDirs.add(altDir);

      const probes = [
        altDir,
        path.join(altDir, 'info'),
        path.join(altDir, 'info', 'commit-graph'),
        path.join(altDir, 'info', 'commit-graphs'),
        path.join(altDir, 'info', 'commit-graphs', 'commit-graph-chain'),
        path.join(altDir, 'pack'),
        path.join(altDir, 'pack', 'multi-pack-index'),
      ];
      for (const probe of probes) {
        const kind = detectBlockingSpecialEntry(probe);
        if (kind !== null) {
          return { path: altDisplay, kind: `alternates_${kind}` };
        }
      }

      const realAltDir = safeRealpathOrSelf(altDir);
      if (visitedAltDirs.has(realAltDir)) {
        continue;
      }
      visitedAltDirs.add(realAltDir);

      // Scan direct entries of `info`, `info/commit-graphs`, and `pack` (catches `graph-*.graph` / `pack-*.idx` FIFOs).
      for (const subRel of ['info', path.join('info', 'commit-graphs'), 'pack']) {
        const subHit = scanAlternateSubdirForBlocking(path.join(altDir, subRel), altDisplay);
        if (subHit !== null) {
          return subHit;
        }
      }

      // Recursively follow chained `<altDir>/info/alternates` (matches Git object-file.c MAX_DEPTH = 5).
      const chainedHit = scanAlternatesFileForBlockingEntries(
        path.join(altDir, 'info', 'alternates'),
        altDir,
        altDisplay,
        depth + 1,
        visitedAltDirs,
      );
      if (chainedHit !== null) {
        return chainedHit;
      }
    }
  }

  return null;
}

export function scanAlternatesForBlockingEntries(dir: string, prefix: string): GitBlockingHit | null {
  const objectsDir = path.join(dir, 'objects');
  const altAbs = path.join(objectsDir, 'info', 'alternates');
  const altDisplay = `.git/${prefix}objects/info/alternates`;
  return scanAlternatesFileForBlockingEntries(
    altAbs,
    objectsDir,
    altDisplay,
    0,
    new Set([safeRealpathOrSelf(objectsDir)]),
  );
}

export function scanHeadSymrefChainAndLooseObject(
  gitDir: string,
  gitCommonDir: string | null,
): GitBlockingHit | null {
  const headAbs = path.join(gitDir, 'HEAD');
  const headRead = readRegularFileSafeFollow(headAbs, 4096);
  if (headRead.kind === 'blocking') {
    return { path: '.git/HEAD', kind: headRead.blockingKind };
  }
  if (headRead.kind !== 'file') {
    return null;
  }

  let content = headRead.content;
  const visitedRefs = new Set<string>();

  for (let hop = 0; hop < HEAD_SYMREF_MAX_HOPS; hop += 1) {
    const symMatch = /^ref:\s*(.+)$/.exec(content);
    if (symMatch === null || symMatch[1] === undefined) {
      break;
    }
    const refTarget = symMatch[1].trim();
    if (
      refTarget.length === 0 ||
      refTarget.includes('\0') ||
      path.isAbsolute(refTarget) ||
      refTarget.split(/[\\/]/).includes('..') ||
      visitedRefs.has(refTarget)
    ) {
      return null;
    }
    visitedRefs.add(refTarget);

    // Check intermediate segments + leaf in gitDir and (if distinct) gitCommonDir.
    const candidates: Array<{ base: string; prefix: string }> = [{ base: gitDir, prefix: '' }];
    if (gitCommonDir !== null && gitCommonDir !== gitDir) {
      candidates.push({ base: gitCommonDir, prefix: 'common/' });
    }

    let nextContent: string | null = null;
    for (const cand of candidates) {
      const segs = refTarget.split('/').filter((s) => s.length > 0);
      let acc = cand.base;
      let accRel = '';
      for (const seg of segs) {
        acc = path.join(acc, seg);
        accRel = accRel.length === 0 ? seg : `${accRel}/${seg}`;
        const segKind = detectBlockingSpecialEntry(acc);
        if (segKind !== null) {
          return { path: `.git/${cand.prefix}${accRel}`, kind: segKind };
        }
      }
      if (nextContent === null) {
        const refRead = readRegularFileSafeFollow(path.join(cand.base, refTarget), 4096);
        if (refRead.kind === 'blocking') {
          return { path: `.git/${cand.prefix}${refTarget}`, kind: refRead.blockingKind };
        }
        if (refRead.kind === 'file') {
          nextContent = refRead.content;
        }
      }
    }

    if (nextContent === null) {
      return null;
    }
    content = nextContent;
  }

  // If HEAD resolved to a loose commit OID (SHA-1 or SHA-256), check its loose object directly
  // so even a massive >50k-object monorepo still catches HEAD loose-object FIFOs.
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(content)) {
    const objRel = `objects/${content.slice(0, 2)}/${content.slice(2)}`;
    const primaryObjKind = detectBlockingSpecialEntry(path.join(gitDir, objRel));
    if (primaryObjKind !== null) {
      return { path: `.git/${objRel}`, kind: primaryObjKind };
    }
    if (gitCommonDir !== null && gitCommonDir !== gitDir) {
      const commonObjKind = detectBlockingSpecialEntry(path.join(gitCommonDir, objRel));
      if (commonObjKind !== null) {
        return { path: `.git/common/${objRel}`, kind: commonObjKind };
      }
    }
  }

  return null;
}
