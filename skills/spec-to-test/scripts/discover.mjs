#!/usr/bin/env node
// spec-to-test phase 2 discovery: in a single call, shows what the testware
// already has for the operation's terms (domain, resource, route fragment).
// Works on any stack: the language comes from each file's extension.
// No dependencies. Opens the read budget used by the budget-hook.mjs hook.
//
// Usage: node discover.mjs <term> [term...] [--also <path>]... [--budget N]
//                          [--ext <extension>]... [--test-pattern <regex>]
// E.g.:  node discover.mjs job /api/Job --also core/http_client.py --budget 15
//
// --ext           also scan an extension missing from LANGS (e.g. --ext lua)
// --test-pattern  regex on the path, for test files that don't follow the
//                 language's usual naming (e.g. --test-pattern '^checks/')

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const terms = [];
const also = [];
const extraExt = [];
let testPattern = null;
let budget = 15;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--also") also.push(args[++i]);
  else if (args[i] === "--budget") budget = Number(args[++i]);
  else if (args[i] === "--ext") extraExt.push(String(args[++i]).replace(/^\./, "").toLowerCase());
  else if (args[i] === "--test-pattern") testPattern = new RegExp(args[++i]);
  else terms.push(args[i]);
}
if (!terms.length) {
  console.error("usage: discover.mjs <term> [term...] [--also <path>] [--budget N] [--ext <extension>] [--test-pattern <regex>]");
  process.exit(1);
}

const IGNORE = /(^|\/)(node_modules|dist|build|target|obj|vendor|venv|\.venv|__pycache__|\.gradle|\.tox|coverage|playwright-report|test-results|blob-report|allure-results|allure-report|\.test-generation|\.git)\//;

// Extension -> language family.
const LANGS = {
  js: "js", jsx: "js", ts: "js", tsx: "js", mjs: "js", cjs: "js", mts: "js", cts: "js",
  py: "python", rb: "ruby", go: "go", rs: "rust",
  java: "typed", kt: "typed", kts: "typed", groovy: "typed", scala: "typed", cs: "typed", php: "typed", swift: "typed", dart: "typed",
  ex: "elixir", exs: "elixir",
  robot: "robot", resource: "robot", feature: "gherkin",
};
for (const e of extraExt) LANGS[e] ??= "other";
// Contracts and request collections: listed by name only.
const DATA = /\.(json|ya?ml|xsd|wsdl|proto|graphql|gql|bru|http|hurl)$/i;
const LOCKFILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|composer\.lock|packages\.lock\.json)$/;
const MAX_DATA = 30;

const extOf = (f) => path.extname(f).slice(1).toLowerCase();
const langOf = (f) => LANGS[extOf(f)];

const TEST_NAME = [
  /[._-](spec|test|cy|e2e)\.[cm]?[jt]sx?$/, /(^|\/)__tests__\//,
  /(^|\/)test_[^/]*\.py$/, /_test\.(py|go|rb|exs|dart|rs)$/, /_spec\.rb$/, /(^|\/)tests\/[^/]*\.rs$/,
  /(Tests?|IT|Spec|TestCase)\.(java|kts?|groovy|scala|cs|php|swift)$/,
  /\.feature$/,
];
const isTest = (f, text) =>
  !!testPattern?.test(f) ||
  TEST_NAME.some((r) => r.test(f)) ||
  (langOf(f) === "robot" && /^\*+\s*(Test Cases|Tasks)\b/im.test(text));

const wanted = (f) => !IGNORE.test(f) && !f.endsWith(".d.ts") && (langOf(f) || (DATA.test(f) && !LOCKFILE.test(f)));

function listFiles() {
  try {
    return execSync("git ls-files -co --exclude-standard", { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter((f) => f && wanted(f));
  } catch {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (IGNORE.test(p + "/")) continue;
        if (e.isDirectory()) walk(p);
        else if (wanted(p)) out.push(p);
      }
    };
    walk(".");
    return out;
  }
}

const norm = (t) => t.toLowerCase().replace(/^\/+|\/+$/g, "");
const needles = terms.map(norm).filter(Boolean);
const routeNeedles = terms.filter((t) => t.includes("/")).map((t) => "/" + norm(t));
const matches = (s) => needles.some((n) => s.toLowerCase().includes(n));

const CONTROL = /^(if|for|while|switch|catch|return|function|await|new|super|typeof|throw|else)$/;
const MAX_OUTLINE = 60;

const open = (s) => (s.match(/\(/g) || []).length - (s.match(/\)/g) || []).length;
// Join a multi-line signature while there is an open "(" (and the return type, if it comes on the next line).
function joinSig(lines, i) {
  let s = lines[i].trim(), j = i;
  while (open(s) > 0 && j + 1 < lines.length && j - i < 8) s += " " + lines[++j].trim();
  if (j + 1 < lines.length && /^\s*:/.test(lines[j + 1])) s += " " + lines[++j].trim();
  s = s.replace(/\s+/g, " ").replace(/\(\s/g, "(").replace(/,?\s\)/g, ")").replace(/\s*[;{]\s*$/, "");
  return [s, j];
}

// File skeleton: declarations, members with signatures, type fields.
function outline(f, lines) {
  const lang = langOf(f) || "other";
  const out = lang === "js" ? outlineJs(lines) : lang === "robot" ? outlineRobot(lines) : outlineDecl(lines, DECL[lang] || DECL.other);
  return out.length > MAX_OUTLINE ? [...out.slice(0, MAX_OUTLINE), `... (+${out.length - MAX_OUTLINE} lines)`] : out;
}

const MODS = "(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|suspend|open|data|sealed|readonly|partial|default|synchronized|inline|lateinit|required|implicit|case|const|late|factory)\\s+)";
const STATEMENT = /^(return|new|await|throw|else|if|for|foreach|while|switch|catch|yield|assert|using|import|package|when|case|do|try|echo|print|raise|not|and|or|in|is|as)\b/;
// One declaration regex list per language family; "other" is a best-effort mix.
const DECL = {
  python: [/^class\s/, /^\s*(async\s+)?def\s/, /^( {4}|\t)[A-Za-z_]\w*\s*:\s*[\w"'\[]/, /^[A-Z][A-Z0-9_]+\s*(:.*)?=/],
  ruby: [/^\s*(class|module|def|attr_\w+)\s/, /^\s*[A-Z][A-Z0-9_]+\s*=/],
  go: [/^(func|type)\s/, /^\t[A-Z]\w*\s+[\w*\[\].]+(\s+`.*`)?\s*$/, /^\t[A-Z]\w*\([^)]*\)\s*[\w*(\[]/],
  rust: [/^\s*(pub(\([^)]*\))?\s+)?(async\s+)?(fn|struct|enum|trait|type|const)\s/, /^impl\b/, /^\s+pub\s+\w+\s*:/],
  elixir: [/^\s*(defmodule|defp?|defstruct|@spec|@type)\b/],
  typed: [
    new RegExp(`^\\s*${MODS}*(class|interface|enum|record|object|struct|trait|protocol|extension|mixin|typealias)\\s+\\w`),
    new RegExp(`^\\s*${MODS}*(fun|func|function|def)\\s`),
    new RegExp(`^\\s*${MODS}*(<[^>]+>\\s*)?[A-Za-z_][\\w<>\\[\\],.? ]*\\s+[A-Za-z_]\\w*\\s*\\(`),
    new RegExp(`^\\s*${MODS}+\\w+\\s*\\(`),
    new RegExp(`^\\s*${MODS}+\\??[\\w<>\\[\\],.? ]+\\s+\\$?\\w+\\s*(;|=|\\{\\s*get)`),
    /^( {2,4}|\t)?(private\s+|override\s+|lateinit\s+|const\s+)*(val|var|let)\s+\w+\s*:/,
  ],
  gherkin: [],
};
DECL.other = [/^\s*(export\s+|pub\s+|public\s+|local\s+)?(class|interface|struct|enum|module|trait|type|func|function|fn|def|sub|proc)\s+\w/];

function outlineDecl(lines, decl) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || STATEMENT.test(l) && !/^case\s+(class|object)\b/.test(l) || !decl.some((r) => r.test(lines[i]))) continue;
    const [s, j] = joinSig(lines, i);
    out.push(`${i + 1}: ${/^\s/.test(lines[i]) ? "  " : ""}${s}`);
    i = j;
  }
  return out;
}

// Names at column 0 inside a "*** <section> ***" block.
function robotNames(lines, section) {
  const out = [];
  let inside = false;
  lines.forEach((l, i) => {
    if (/^\*+/.test(l)) inside = section.test(l);
    else if (inside && /^[^\s#]/.test(l)) out.push(`${i + 1}: ${l.trim()}`);
  });
  return out;
}
const outlineRobot = (lines) => robotNames(lines, /^\*+\s*(Keywords?|Variables?)\b/i);

function outlineJs(lines) {
  const out = [];
  let inType = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const l = raw.trim();
    const n = i + 1;
    if (/^export\s/.test(l) || /^(abstract\s+)?class\s|^interface\s|^type\s/.test(l)) {
      out.push(`${n}: ${l}`);
      inType = /\b(type|interface)\b/.test(l) && /\{\s*$/.test(l);
      continue;
    }
    if (inType) {
      if (/^\}/.test(l)) { inType = false; continue; }
      if (/^[A-Za-z_]\w*\??\s*(<[^>]*>)?\s*\(/.test(l)) {
        const [s, j] = joinSig(lines, i);
        out.push(`${n}:   ${s}`);
        i = j;
      } else if (/^[\w"']+\??\s*:/.test(l)) out.push(`${n}:   ${l}`);
      continue;
    }
    const m = l.match(/^(public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_]\w*)\s*(<[^>]*>)?\s*\(/);
    if (m && !CONTROL.test(m[2]) && /^\s{1,8}\S/.test(raw)) {
      const [s, j] = joinSig(lines, i);
      out.push(`${n}:   ${s}`);
      i = j;
    }
  }
  return out;
}

// Test titles, with line numbers.
const CALL_TITLE = /(?:^|[^\w.]|\bRSpec\.)(test|it|describe|context|suite|scenario|feature|specify)(?:\.(?:describe|only|skip|serial|parallel|concurrent|fixme|todo|failing))*\s*\(?\s*(["'`])(.*?)\2/;
const TEST_MARK = /^\s*(@(Test|ParameterizedTest|RepeatedTest|TestFactory)\b|\[(Fact|Theory|Test|TestCase|TestMethod|DataTestMethod)\b|#\[(\w+::)?(test|Test)\b)/;
function testTitles(f, lines) {
  const lang = langOf(f);
  if (lang === "robot") return robotNames(lines, /^\*+\s*(Test Cases|Tasks)\b/i);
  const out = [];
  let marked = false; // a test annotation was seen; the next method is the test
  lines.forEach((l, i) => {
    const add = (t) => out.push(`${i + 1}: ${t}`);
    let m;
    if (lang === "gherkin") {
      if (/^\s*(Feature|Rule|Scenario|Scenario Outline|Scenario Template|Example|Funcionalidade|Regra|Cen[áa]rio|Esquema do Cen[áa]rio|Exemplo)\s*:/i.test(l)) add(l.trim());
      return;
    }
    if (/^\s*(\/\/|\*|#(?!\[))/.test(l)) return;
    if ((m = l.match(/@DisplayName\(\s*"(.*?)"/))) add(`display name: ${m[1]}`);
    if (TEST_MARK.test(l)) marked = true;
    const rest = l.replace(/^\s*((@\w+(\([^)]*\))?|#?\[[^\]]*\])\s*)+/, "");
    if ((m = rest.match(/\b(?:fun|func|function|def|fn)\s+(?:\([^)]*\)\s*)?(`[^`]+`|"[^"]+"|\w+)/) || (marked && rest.match(/(\w+)\s*\(/)))) {
      if (marked || /^["`]?test/i.test(m[1])) add(m[1].replace(/[`"]/g, ""));
      marked = false;
    } else if (lang === "python" && (m = l.match(/^\s*class\s+(Test\w*)/))) add(`class ${m[1]}`);
    else if ((m = l.match(/\bt\.Run\(\s*"(.*?)"/))) add(`  ${m[1]}`);
    else if ((m = l.match(CALL_TITLE))) add(`${/describe|context|suite|feature/.test(l.slice(0, l.indexOf(m[2]))) ? "describe " : ""}${m[3]}`);
  });
  return out;
}

const files = listFiles();
const prod = [];
const tests = [];
const routes = [];
const data = [];

for (const f of files) {
  let text;
  try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
  const lines = text.split("\n");
  if (!langOf(f)) {
    if (matches(f) || matches(text)) data.push(f);
    continue;
  }
  const test = isTest(f, text);
  if (routeNeedles.length && !test) {
    lines.forEach((l, i) => {
      if (/^\s*(import|export\s+type|from|using|package|use)\b/.test(l)) return;
      if (langOf(f) !== "robot" && !/["'`]/.test(l)) return;
      if (routeNeedles.some((r) => l.toLowerCase().includes(r))) routes.push(`${f}:${i + 1}: ${l.trim()}`);
    });
  }
  if (!matches(f) && !matches(text)) continue;
  (test ? tests : prod).push({ f, lines });
}

const hr = (t) => console.log(`\n## ${t}\n`);

console.log(`# Discovery: ${terms.join(" ")}`);
console.log(`(${files.filter(langOf).length} code files scanned; none needs to be opened to know what is listed here)`);

hr(`Routes in production code containing ${routeNeedles.join(", ") || "(no term with /)"}`);
console.log(routes.length ? routes.join("\n") : "none");

hr("Production code mentioning the terms (skeleton with lines)");
if (!prod.length) console.log("none");
for (const { f, lines } of prod.sort((a, b) => a.f.localeCompare(b.f))) {
  console.log(`### ${f}`);
  console.log(outline(f, lines).join("\n") || "(no declarations)");
  console.log();
}

hr("Tests mentioning the terms");
if (!tests.length) console.log("none");
for (const { f, lines } of tests.sort((a, b) => a.f.localeCompare(b.f))) {
  console.log(`### ${f}`);
  console.log(testTitles(f, lines).join("\n") || "(no titles recognized: grep this file)");
  console.log();
}

hr("Contracts and collections mentioning the terms (names only)");
console.log(data.length ? data.slice(0, MAX_DATA).join("\n") : "none");
if (data.length > MAX_DATA) console.log(`... (+${data.length - MAX_DATA} files)`);

for (const a of also) {
  hr(`Skeleton of ${a}`);
  try { console.log(outline(a, fs.readFileSync(a, "utf8").split("\n")).join("\n") || "(no declarations)"); }
  catch { console.log("not found"); }
}

// Open the phase 2 read budget (read by budget-hook.mjs).
fs.mkdirSync(".test-generation", { recursive: true });
if (!fs.existsSync(".test-generation/.gitignore")) fs.writeFileSync(".test-generation/.gitignore", "*\n");
fs.writeFileSync(".test-generation/.read-budget", JSON.stringify({ used: 0, limit: budget }) + "\n");
console.log(`\n---\nBudget opened: ${budget} reads until 02-plan.md is written.`);
