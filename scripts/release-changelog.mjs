#!/usr/bin/env node
// 校验根目录 CHANGELOG.md 中的目标版本段落，或输出该段落供 GitHub Release 使用。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const changelogFile = join(root, 'CHANGELOG.md');
const packageFile = join(root, 'package.json');

function fail(message) {
  console.error(`release-changelog: ${message}`);
  process.exit(1);
}

function parseArgs() {
  const [command, requested] = process.argv.slice(2);
  if (command !== 'check' && command !== 'notes') {
    console.error('Usage: node scripts/release-changelog.mjs <check|notes> [version-or-tag]');
    process.exit(2);
  }

  let raw = requested;
  if (!raw) {
    try {
      raw = JSON.parse(readFileSync(packageFile, 'utf8')).version;
    } catch (error) {
      fail(`cannot read version from package.json: ${error.message}`);
    }
  }
  if (typeof raw !== 'string' || raw.length === 0) {
    fail('version is missing; pass a version/tag or set package.json#version');
  }
  return { command, version: raw.startsWith('v') ? raw.slice(1) : raw };
}

function collectHeadings(lines) {
  const headings = [];
  let fence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);

    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ''
      ) {
        fence = null;
      }
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      continue;
    }

    const heading = line.match(/^##\s+(.*?)\s*$/);
    if (heading) {
      headings.push({ line: index, text: heading[1] });
    }
  }
  return headings;
}

function findReferenceStart(lines, start, end) {
  let fence = null;

  for (let index = start; index < end; index += 1) {
    const line = lines[index];
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);

    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ''
      ) {
        fence = null;
      }
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      continue;
    }
    if (/^\[[^\]]+\]:\s+\S/.test(line)) {
      return index;
    }
  }
  return end;
}

function isValidDate(value) {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const { command, version } = parseArgs();

let source;
try {
  source = readFileSync(changelogFile, 'utf8');
} catch (error) {
  fail(`cannot read CHANGELOG.md: ${error.message}`);
}

const lines = source.split(/\r?\n/);
const headings = collectHeadings(lines);
const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const versionHeading = new RegExp(`^\\[v?${escapedVersion}\\]\\s+-\\s+(\\d{4}-\\d{2}-\\d{2})$`);
const matches = headings
  .map((heading) => ({ ...heading, match: heading.text.match(versionHeading) }))
  .filter((heading) => heading.match);

if (matches.length === 0) {
  fail(
    `CHANGELOG.md is missing "## [${version}] - YYYY-MM-DD"; add the release notes before publishing`,
  );
}
if (matches.length > 1) {
  fail(`CHANGELOG.md has multiple sections for ${version}; keep only one release entry`);
}

const releaseHeading = matches[0];
const date = releaseHeading.match[1];
if (!isValidDate(date)) {
  fail(
    `CHANGELOG.md has an invalid release date "${date}" for ${version}; use a real YYYY-MM-DD date`,
  );
}

const nextHeading = headings.find((heading) => heading.line > releaseHeading.line);
const referenceStart = findReferenceStart(
  lines,
  releaseHeading.line + 1,
  nextHeading ? nextHeading.line : lines.length,
);
let notes = lines
  .slice(releaseHeading.line + 1, referenceStart)
  .join('\n')
  .replace(/<!--[\s\S]*?-->/g, '')
  .trim();
notes = notes.replace(/\n+---\s*$/, '').trim();

const meaningfulLines = notes
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !/^#{3,6}\s+/.test(line) && !/^-{3,}$/.test(line));

if (meaningfulLines.length === 0) {
  fail(`CHANGELOG.md section for ${version} has no release notes; add user-visible changes first`);
}

if (command === 'check') {
  console.log(`CHANGELOG.md contains release notes for ${version} (${date}).`);
} else {
  process.stdout.write(`${notes}\n`);
}
