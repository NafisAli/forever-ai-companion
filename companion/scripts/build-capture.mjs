// Compiles companion/capture/ForeverAICompanionCapture.cpp into
// companion/dist/ForeverAICompanionCapture.exe using MSVC (cl.exe + Windows SDK)
// and verifies that the PE import table contains zero dynamic CRT DLLs.
//
//   npm run build:capture
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../src/config.js';

export const CAPTURE_SRC = path.join(ROOT, 'capture', 'ForeverAICompanionCapture.cpp');
export const CAPTURE_EXE = path.join(ROOT, 'dist', 'ForeverAICompanionCapture.exe');

const VSWHERE = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
const FORBIDDEN_CRT_RE = /^(vcruntime|msvcp|ucrtbase)/i;

// Parses the PE/PE32+ import directory and returns imported DLL names.
export function readPeImports(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x40 || buf.toString('latin1', 0, 2) !== 'MZ') {
    throw new Error('Not a valid MZ/PE executable');
  }
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 > buf.length || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') {
    throw new Error('Missing PE signature');
  }
  const numSections = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const optOffset = pe + 24;
  const magic = buf.readUInt16LE(optOffset);
  if (magic !== 0x10b && magic !== 0x20b) {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }
  const dirOffset = optOffset + (magic === 0x20b ? 112 : 96);
  const importRva = buf.readUInt32LE(dirOffset + 8);
  const importSize = buf.readUInt32LE(dirOffset + 12);
  if (!importRva || !importSize) return [];

  const sections = [];
  const secBase = optOffset + optSize;
  for (let i = 0; i < numSections; i++) {
    const s = secBase + i * 40;
    sections.push({
      vSize: buf.readUInt32LE(s + 8),
      vAddr: buf.readUInt32LE(s + 12),
      rawSize: buf.readUInt32LE(s + 16),
      rawPtr: buf.readUInt32LE(s + 20),
    });
  }

  const rvaToOffset = (rva) => {
    for (const sec of sections) {
      const span = Math.max(sec.vSize, sec.rawSize);
      if (rva >= sec.vAddr && rva < sec.vAddr + span) {
        return sec.rawPtr + (rva - sec.vAddr);
      }
    }
    return -1;
  };

  const readCString = (offset) => {
    if (offset < 0 || offset >= buf.length) return '';
    let end = offset;
    while (end < buf.length && buf[end] !== 0) end++;
    return buf.toString('ascii', offset, end);
  };

  const imports = [];
  let entry = rvaToOffset(importRva);
  while (entry >= 0 && entry + 20 <= buf.length) {
    const origFirstThunk = buf.readUInt32LE(entry);
    const timeDateStamp = buf.readUInt32LE(entry + 4);
    const forwarderChain = buf.readUInt32LE(entry + 8);
    const nameRva = buf.readUInt32LE(entry + 12);
    const firstThunk = buf.readUInt32LE(entry + 16);
    if (!origFirstThunk && !timeDateStamp && !forwarderChain && !nameRva && !firstThunk) break;
    const name = readCString(rvaToOffset(nameRva));
    if (name) imports.push(name);
    entry += 20;
  }
  return imports;
}

export function findForbiddenCrtImports(imports) {
  return imports.filter((dll) => FORBIDDEN_CRT_RE.test(dll));
}

export function findVcvars64() {
  if (fs.existsSync(VSWHERE)) {
    try {
      const installPath = execFileSync(
        VSWHERE,
        ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
        { encoding: 'utf8', windowsHide: true },
      ).trim();
      if (installPath) {
        const candidate = path.join(installPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // Fall through to standard install paths.
    }
  }

  for (const base of [process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)']) {
    for (const year of ['2022', '2019']) {
      for (const edition of ['BuildTools', 'Community', 'Professional', 'Enterprise']) {
        const candidate = path.join(base, 'Microsoft Visual Studio', year, edition, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error(
    'MSVC x64 C++ Build Tools (vcvars64.bat) not found. Install Visual Studio Build Tools with Desktop development with C++ and the Windows 10/11 SDK.',
  );
}

export function buildCapture({ src = CAPTURE_SRC, out = CAPTURE_EXE } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('build:capture only runs on Windows (requires MSVC and the Windows SDK).');
  }
  if (!fs.existsSync(src)) {
    throw new Error(`Capture helper source not found: ${src}`);
  }

  const vcvars = findVcvars64();
  const outDir = path.dirname(out);
  fs.mkdirSync(outDir, { recursive: true });
  const obj = path.join(outDir, 'ForeverAICompanionCapture.obj');
  const tmpOut = `${out}.tmp-${process.pid}.exe`;

  const clFlags = [
    '/nologo', '/std:c++20', '/O2', '/MT', '/W4', '/WX', '/EHsc',
    '/DUNICODE', '/D_UNICODE', '/DWIN32_LEAN_AND_MEAN', '/DNOMINMAX',
    '/GS', '/guard:cf',
    `/Fo"${obj}"`, `/Fe"${tmpOut}"`, `"${src}"`,
    '/link', '/SUBSYSTEM:CONSOLE', '/NXCOMPAT', '/DYNAMICBASE', '/HIGHENTROPYVA', '/OPT:REF', '/OPT:ICF',
    'windowsapp.lib', 'd3d11.lib', 'dxgi.lib', 'dwmapi.lib', 'user32.lib', 'gdi32.lib',
  ].join(' ');

  const cmdLine = `call "${vcvars}" >nul && cl.exe ${clFlags}`;
  try {
    execFileSync('cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      stdio: 'inherit',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const bytes = fs.readFileSync(tmpOut);
    const imports = readPeImports(bytes);
    const forbidden = findForbiddenCrtImports(imports);
    if (forbidden.length) {
      throw new Error(`ForeverAICompanionCapture.exe imports forbidden dynamic CRT DLL(s): ${forbidden.join(', ')}`);
    }
    fs.renameSync(tmpOut, out);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const kb = (bytes.length / 1024).toFixed(1);
    console.log(`Built ${out} (${kb} KB, sha256=${sha256.slice(0, 12)}…, imports=${imports.join(', ')})`);
    return { out, size: bytes.length, sha256, imports };
  } finally {
    fs.rmSync(obj, { force: true });
    fs.rmSync(tmpOut, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildCapture();
}
