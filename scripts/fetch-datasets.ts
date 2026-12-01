import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, unzipSync } from "fflate";
import { parquetReadObjects } from "hyparquet";
import { extractText, getDocumentProxy } from "unpdf";

import {
  MODEL_DIR,
  TASK_TYPE_VERIFIER,
  VERIFIER_PARAMS,
  loadPins,
  sha256Hex,
  type AgenticInstance,
  type CodegenInstance,
  type CorpusQaExpectedOutcome,
  type CorpusQaInstance,
  type DatasetPin,
  type DatasetPins,
  type ExtractionInstance,
  type GpqaInstance,
  type MmluProFewShot,
  type MmluProInstance,
  type ModelAssetPin,
  type ModelDatasetPin,
  type SeedRef,
  type TaskInstance,
} from "../src/core/datasets";
import {
  applyDifficultyToInstancesText,
  baselineRatesFromVerifications,
  difficultyRecord,
  type DifficultyRecord,
  type DifficultyTier,
} from "../src/core/difficulty";
import { canonicalJson } from "../src/core/artifacts";
import { seededPermutation } from "../src/benchmarks/model/mcq/shuffle";
import { buildHumanEvalInstance } from "../src/benchmarks/model/human-eval/freeze";
import { INSTRUCTION_IDS } from "../src/benchmarks/model/ifeval/instructions";
import { SYNTHETIC_PER_TEMPLATE, generateSyntheticInstances } from "./seeds/synthetic-extraction";

/**
 * Re-freeze the v1 Task Dataset (ADR-0003, amended by ADR-0007).
 *
 *   bun run datasets:fetch                # fetch seeds (cached), derive, write JSONL + pins.json
 *   bun run datasets:fetch --refresh      # re-download every seed artifact
 *   bun run datasets:fetch --pin-digests  # also resolve SWE-bench image digests from a registry
 *
 * Nothing here is part of the harness: this script is the reproducible path from
 * the upstream Seed Datasets to the frozen files CI validates. Derived output is
 * deterministic — a second run against the same seeds produces identical bytes,
 * which is what `pins.json`'s sha256s assert.
 */

const CACHE_DIR = ".cache/datasets";
const DATASETS_DIR = "datasets";
const GENERATED_AT = new Date().toISOString();

const args = new Set(process.argv.slice(2));
const argv = process.argv.slice(2);
const REFRESH = args.has("--refresh");
const PIN_DIGESTS = args.has("--pin-digests");
/** Re-derive only the model layer and merge into the existing pins (no task re-freeze). */
const MODEL_ONLY = args.has("--model-only");
/**
 * Re-freeze ONE model benchmark and merge into the existing pins (`--model-benchmark
 * human_eval`): adding a model benchmark must not re-download every other seed —
 * same spirit as `--model-only`, one level down. Only vendored benchmarks have a
 * scoped path; the fetched ones (GPQA) need the HF mirror of a full re-freeze.
 */
const MODEL_SCOPE = valueFlag("--model-benchmark");
/** Fill mode: `--difficulty <run-id>` reads a Calibration Run's verifications (ticket #26). */
const DIFFICULTY_RUN_ID = valueFlag("--difficulty");
const DIFFICULTY_RUNS_DIR_DEFAULT = ".cache/runs";
const REGISTRY = process.env["SWEBENCH_REGISTRY"] ?? "https://registry-1.docker.io";
const TOKEN = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"] ?? null;

/** Reads `--flag value` (the freeze's other flags are boolean; these two carry values). */
function valueFlag(name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

// ---------------------------------------------------------------- transport

async function request(url: string, init: RequestInit = {}, attempts = 4): Promise<Response> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(180_000),
        headers: { "user-agent": "tokencamp-benchmarks-dataset-freeze", ...init.headers },
      });
      if (response.ok) return response;
      if (response.status < 500 && response.status !== 429) {
        throw new Error(`${url}: HTTP ${response.status} ${await response.text()}`);
      }
      lastError = new Error(`${url}: HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
  }
  throw new Error(`fetch failed: ${(lastError as Error | null)?.message ?? "unknown"}`);
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await request(url);
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchText(url: string): Promise<string> {
  const response = await request(url);
  return await response.text();
}

function cachePath(name: string): string {
  return join(CACHE_DIR, name);
}

async function cachedBytes(name: string, url: string): Promise<Uint8Array> {
  const path = cachePath(name);
  if (!REFRESH && existsSync(path)) return new Uint8Array(readFileSync(path));
  const bytes = await fetchBytes(url);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

/** Stream a large artifact to the cache with a progress-free resume. */
async function cachedLargeFile(name: string, url: string): Promise<Uint8Array> {
  const path = cachePath(name);
  if (!REFRESH && existsSync(path)) {
    const bytes = new Uint8Array(readFileSync(path));
    if (bytes.byteLength > 0) return bytes;
  }
  mkdirSync(dirname(path), { recursive: true });
  const response = await request(url);
  const stream = createWriteStream(path);
  const reader = response.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    stream.write(Buffer.from(value));
  }
  await new Promise((resolve) => stream.end(resolve));
  return new Uint8Array(readFileSync(path));
}

// ---------------------------------------------------------------- seeds

interface MbppProblem {
  readonly task_id: number;
  readonly text: string;
  readonly code: string;
  readonly test_setup_code: string;
  readonly test_list: readonly string[];
}

const MBPP_REPO = "google-research/google-research";
const MBPP_PATH = "mbpp/mbpp.jsonl";

async function fetchMbpp(): Promise<{ problems: MbppProblem[]; revision: string }> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (TOKEN) headers["authorization"] = `Bearer ${TOKEN}`;

  const contentsUrl = `https://api.github.com/repos/${MBPP_REPO}/contents/${MBPP_PATH}`;
  const contents = (await (await request(contentsUrl, { headers })).json()) as {
    content: string;
    sha: string;
  };
  const text = Buffer.from(contents.content, "base64").toString("utf8");
  writeFileSync(join(CACHE_DIR, "mbpp.jsonl"), text);

  const commitsUrl = `https://api.github.com/repos/${MBPP_REPO}/commits?path=${MBPP_PATH}&per_page=1`;
  const commits = (await (await request(commitsUrl, { headers })).json()) as { sha: string }[];
  const revision = commits[0]?.sha ?? contents.sha;

  const problems = text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as MbppProblem);
  return { problems, revision };
}

interface DropQa {
  readonly passage: string;
  readonly question: string;
  readonly query_id: string;
  readonly answer: {
    readonly spans: readonly string[];
    readonly number: string;
    readonly date: { readonly day: string; readonly month: string; readonly year: string };
  };
  readonly validated_answers?: readonly DropQa["answer"][];
}

async function fetchDrop(): Promise<DropQa[]> {
  const bytes = await cachedLargeFile(
    "drop_dataset.zip",
    "https://s3-us-west-2.amazonaws.com/allennlp/datasets/drop/drop_dataset.zip",
  );
  const files = unzipSync(bytes);
  const devFile = files["drop_dataset/drop_dataset_dev.json"];
  if (!devFile) throw new Error("drop_dataset.zip: drop_dataset_dev.json missing");
  const sections = JSON.parse(Buffer.from(devFile).toString("utf8")) as Record<
    string,
    { passage: string; qa_pairs: Omit<DropQa, "passage">[] }
  >;
  const qas: DropQa[] = [];
  for (const section of Object.values(sections)) {
    for (const qa of section.qa_pairs) qas.push({ ...qa, passage: section.passage });
  }
  return qas;
}

const EXTRACTBENCH_REPO = "llamaindex/ExtractBench";
const HF_MIRROR = process.env["HF_ENDPOINT"] ?? "https://hf-mirror.com";

interface ExtractBenchRow {
  readonly id: string;
  readonly category: string;
  readonly pdf: string;
  readonly data_schema: string;
  readonly expected_output: string;
  readonly field_rules: string;
  readonly repeated_structure: string;
  readonly tags: readonly string[];
}

async function fetchExtractBenchRows(): Promise<{ rows: ExtractBenchRow[]; revision: string }> {
  const apiUrl = `${HF_MIRROR}/api/datasets/${EXTRACTBENCH_REPO}`;
  const meta = (await (await request(apiUrl)).json()) as { sha: string };
  const rows: ExtractBenchRow[] = [];
  // Candidates come from all three splits; selection scans short → medium → long
  // in id order and stops at the target (the v1 freeze is 94 short + 6 medium).
  for (const split of ["short", "medium", "long"]) {
    const text = await fetchText(
      `${HF_MIRROR}/datasets/${EXTRACTBENCH_REPO}/resolve/main/${split}.jsonl`,
    );
    for (const line of text.split("\n")) {
      if (line.trim().length > 0) rows.push(JSON.parse(line) as ExtractBenchRow);
    }
  }
  return { rows, revision: meta.sha };
}

const SWE_DATASET = "princeton-nlp/SWE-bench_Lite";
const SWE_PARQUET = "data/test-00000-of-00001.parquet";

interface SweBenchRow {
  readonly instance_id: string;
  readonly repo: string;
  readonly base_commit: string;
  readonly problem_statement: string;
  readonly test_patch: string;
  readonly FAIL_TO_PASS: string;
  readonly PASS_TO_PASS: string;
  readonly version: string;
  readonly created_at: string;
  readonly environment_setup_commit: string;
}

async function fetchSweBench(): Promise<{ rows: SweBenchRow[]; revision: string }> {
  const meta = (await (await request(`${HF_MIRROR}/api/datasets/${SWE_DATASET}`)).json()) as {
    sha: string;
  };
  const bytes = await cachedBytes(
    "swe-bench-lite.parquet",
    `${HF_MIRROR}/datasets/${SWE_DATASET}/resolve/main/${SWE_PARQUET}`,
  );
  const rows = (await parquetReadObjects({
    file: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  })) as unknown as SweBenchRow[];
  return { rows, revision: meta.sha };
}

// ---------------------------------------------------------------- derivation helpers

const CONTAMINATION = {
  mbpp: "Pre-2021 public dataset, heavily represented in model training data. Disclosed, not mitigated: reproducibility over novelty (ADR-0003).",
  drop: "Pre-2019 public dataset, heavily represented in model training data. Disclosed, not mitigated: reproducibility over novelty (ADR-0003).",
  extractbench:
    "Published enterprise-document extraction benchmark; documents are public records, so contamination cannot be ruled out. Disclosed, not mitigated (ADR-0003).",
  synthetic:
    "Generated in-house at freeze time from no model output — no upstream training exposure. The generator ships in-repo, so later models trained on this repository could see it. Disclosed, not mitigated (ADR-0003).",
  swebench:
    "Public GitHub issues and test patches (2023), heavily represented in model training data. Disclosed, not mitigated: reproducibility over novelty (ADR-0003).",
} as const;

function corpusQaAnswerSurfaces(answer: DropQa["answer"]): string[] {
  const surfaces: string[] = [];
  for (const span of answer.spans) if (span.trim().length > 0) surfaces.push(span.trim());
  if (answer.number && answer.number.trim().length > 0) surfaces.push(answer.number.trim());
  const date = answer.date;
  const dateParts = [date.day, date.month, date.year]
    .map((part) => part?.trim() ?? "")
    .filter(Boolean);
  if (dateParts.length > 0) surfaces.push(dateParts.join(" "));
  return surfaces;
}

function corpusQaAnswerTypes(answer: DropQa["answer"]): CorpusQaExpectedOutcome["answer_types"] {
  const types: ("span" | "number" | "date")[] = [];
  if (
    answer.date &&
    (answer.date.year?.trim() || answer.date.month?.trim() || answer.date.day?.trim())
  ) {
    types.push("date");
  }
  if (answer.number && answer.number.trim().length > 0) types.push("number");
  if (answer.spans.some((span) => span.trim().length > 0)) types.push("span");
  return types;
}

/** Stratum assignment for the DROP sample: the rarest label wins, so dates and numbers are visible. */
function corpusQaStratum(types: readonly string[]): "span" | "number" | "date" {
  if (types.includes("date")) return "date";
  if (types.includes("number")) return "number";
  return "span";
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Largest-remainder allocation, so the strata sum exactly to `total`. */
function allocate(populations: ReadonlyMap<string, number>, total: number): Map<string, number> {
  const keys = [...populations.keys()].sort();
  const populationTotal = [...populations.values()].reduce((sum, n) => sum + n, 0);
  const exact = keys.map((key) => (total * (populations.get(key) ?? 0)) / populationTotal);
  const floors = exact.map((value) => Math.floor(value));
  let remaining = total - floors.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of order) {
    if (remaining <= 0) break;
    floors[index] = floors[index]! + 1;
    remaining -= 1;
  }
  return new Map(keys.map((key, index) => [key, floors[index]!]));
}

/** Punctuation/whitespace-free form used only for the answerability check. */
const squash = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Keep the document's line structure (it is the task input) while normalizing whitespace. */
const cleanDocument = (value: string): string =>
  value
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const STRING_COMPARATORS = new Set([
  "exact",
  "case_insensitive",
  "enum",
  "name",
  "address",
  "phone",
]);

interface FieldRule {
  readonly comparator?: string;
}

/** Flatten `expected_output` into dotted leaf paths, dropping arrays (record lists are out of the exact slice). */
function flattenScalars(
  value: unknown,
  prefix = "",
  into = new Map<string, unknown>(),
): Map<string, unknown> {
  if (Array.isArray(value)) return into;
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      flattenScalars(child, prefix ? `${prefix}.${key}` : key, into);
    }
    return into;
  }
  if (prefix) into.set(prefix, value);
  return into;
}

/** Rule lookup tolerates rules keyed at a parent path (arrays/counters) by matching the longest prefix. */
function ruleFor(rules: Record<string, FieldRule>, path: string): FieldRule | undefined {
  if (rules[path]) return rules[path];
  const segments = path.split(".");
  for (let i = segments.length - 1; i > 0; i--) {
    const prefix = segments.slice(0, i).join(".");
    if (rules[prefix]) return rules[prefix];
  }
  return undefined;
}

interface ExtractBenchSelection {
  readonly row: ExtractBenchRow;
  readonly document: string;
  readonly fields: Record<string, string>;
}

async function extractBenchText(row: ExtractBenchRow): Promise<string> {
  const slug = row.id.replace(/[^A-Za-z0-9._-]+/g, "_");
  const textPath = cachePath(`extractbench-text/${slug}.txt`);
  if (!REFRESH && existsSync(textPath)) return readFileSync(textPath, "utf8");
  const pdfUrl = `${HF_MIRROR}/datasets/${EXTRACTBENCH_REPO}/resolve/main/${encodeURI(row.pdf)}`;
  const bytes = await cachedBytes(`extractbench/${slug}.pdf`, pdfUrl);
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: false });
  const document = cleanDocument((Array.isArray(text) ? text : [text]).join("\n\n"));
  mkdirSync(dirname(textPath), { recursive: true });
  writeFileSync(textPath, document);
  return document;
}

const MIN_ANSWERABLE_FIELDS = 3;

/**
 * The ExtractBench slice (ADR-0003: string-comparator fields only; the
 * "exact-match" label is corrected in that ADR's #24 wrap-up amendment). A
 * document qualifies when PDF text extraction preserves at least
 * MIN_ANSWERABLE_FIELDS golden values that are plain strings compared with a string
 * comparator (record lists are out of the slice); only those answerable under
 * the punctuation/whitespace-insensitive squash check are kept. That check is
 * looser than ADR-0005's exact comparison, so 164 frozen values still miss the
 * vendored text literally (disclosed in the same amendment).
 *
 * Candidates are scanned short → medium → long, each in id order: deterministic,
 * and it keeps the slice biased toward the cheapest documents (the long split is
 * 20 documents over 1,816 pages, reached only if the cheaper splits fall short).
 */
async function selectExtractBench(
  rows: readonly ExtractBenchRow[],
  target: number,
): Promise<ExtractBenchSelection[]> {
  const selections: ExtractBenchSelection[] = [];
  const splitOrder = new Map([
    ["short", 0],
    ["medium", 1],
    ["long", 2],
  ]);
  const candidates = [...rows]
    .filter((row) => splitOrder.has(row.category))
    .sort(
      (a, b) =>
        (splitOrder.get(a.category) ?? 0) - (splitOrder.get(b.category) ?? 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

  for (const row of candidates) {
    if (selections.length >= target) break;
    const rules = JSON.parse(row.field_rules) as Record<string, FieldRule>;
    const leaves = flattenScalars(JSON.parse(row.expected_output));
    const candidatesFields: Record<string, string> = {};
    for (const [path, value] of leaves) {
      if (typeof value !== "string") continue;
      const rule = ruleFor(rules, path);
      if (!rule?.comparator || !STRING_COMPARATORS.has(rule.comparator)) continue;
      const trimmed = value.trim();
      if (trimmed.length === 0) continue;
      candidatesFields[path] = trimmed;
    }
    if (Object.keys(candidatesFields).length < MIN_ANSWERABLE_FIELDS) continue;

    const document = await extractBenchText(row);
    if (document.length < 500) continue;
    const haystack = squash(document);
    const fields: Record<string, string> = {};
    for (const [path, value] of Object.entries(candidatesFields)) {
      if (haystack.includes(squash(value))) fields[path] = value;
    }
    if (Object.keys(fields).length < MIN_ANSWERABLE_FIELDS) continue;
    selections.push({ row, document, fields });
  }
  return selections;
}

async function pinImageDigests(
  instanceIds: readonly string[],
): Promise<Map<string, { x86_64: string | null; arm64: string | null }>> {
  const digests = new Map<string, { x86_64: string | null; arm64: string | null }>();
  const registryHost = new URL(REGISTRY).host;
  for (const instanceId of instanceIds) {
    const result = { x86_64: null as string | null, arm64: null as string | null };
    for (const arch of ["x86_64", "arm64"] as const) {
      const repository = `swebench/sweb.eval.${arch}.${instanceId.toLowerCase()}`;
      try {
        const unauth = await fetch(`${REGISTRY}/v2/${repository}/manifests/latest`, {
          signal: AbortSignal.timeout(30_000),
          headers: {
            accept:
              "application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json",
          },
        });
        let authorization: string | null = null;
        const challenge = unauth.headers.get("www-authenticate");
        if (unauth.status === 401 && challenge) {
          const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
          const service = /service="([^"]+)"/.exec(challenge)?.[1];
          if (realm) {
            const tokenUrl = `${realm}?service=${service ?? registryHost}&scope=repository:${repository}:pull`;
            const token = (await (
              await fetch(tokenUrl, { signal: AbortSignal.timeout(30_000) })
            ).json()) as {
              token?: string;
              access_token?: string;
            };
            authorization = `Bearer ${token.token ?? token.access_token ?? ""}`;
          }
        }
        const response = await fetch(`${REGISTRY}/v2/${repository}/manifests/latest`, {
          signal: AbortSignal.timeout(30_000),
          headers: {
            accept:
              "application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json",
            ...(authorization ? { authorization } : {}),
          },
        });
        const digest = response.headers.get("docker-content-digest");
        if (response.ok && digest?.startsWith("sha256:")) result[arch] = digest;
      } catch {
        // Registry unreachable for this arch: the instance keeps a null digest.
      }
    }
    digests.set(instanceId, result);
  }
  return digests;
}

// ---------------------------------------------------------------- builders

function seedRef(name: string, version: string, license: string, sourceUrl: string): SeedRef {
  return { name, version, license, source_url: sourceUrl };
}

function verifierFor(taskType: keyof typeof TASK_TYPE_VERIFIER) {
  const name = TASK_TYPE_VERIFIER[taskType];
  return { name, params: VERIFIER_PARAMS[name] };
}

function toLines(instances: readonly unknown[]): string {
  return `${instances.map((instance) => JSON.stringify(instance)).join("\n")}\n`;
}

const MBPP_SIGNATURE = /^[ \t]*def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/m;

function mbppEntryPoint(code: string): { entryPoint: string; signature: string } {
  const match = MBPP_SIGNATURE.exec(code);
  if (!match)
    throw new Error(
      `MBPP: cannot derive a function signature from ${JSON.stringify(code.slice(0, 60))}`,
    );
  const params = (match[2] ?? "").replace(/\s+/g, " ").trim();
  return { entryPoint: match[1]!, signature: `def ${match[1]}(${params})` };
}

function buildMbpp(problems: readonly MbppProblem[], revision: string): CodegenInstance[] {
  const seed = seedRef(
    "mbpp",
    `${MBPP_REPO}@${revision} (${MBPP_PATH})`,
    "Apache-2.0",
    `https://github.com/${MBPP_REPO}/blob/${revision}/${MBPP_PATH}`,
  );
  const testSplit = problems
    .filter((problem) => problem.task_id >= 11 && problem.task_id <= 510)
    .sort((a, b) => a.task_id - b.task_id);

  return testSplit.map((problem) => {
    const { entryPoint, signature } = mbppEntryPoint(problem.code);
    return {
      id: `mbpp-test-${problem.task_id}`,
      task_type: "code_generation" as const,
      seed,
      initial_state: {
        prompt: problem.text.trim(),
        entry_point: entryPoint,
        function_signature: signature,
        test_setup_code: problem.test_setup_code ?? "",
      },
      expected_outcome: { tests: [...problem.test_list], entry_point: entryPoint },
      verifier: verifierFor("code_generation"),
      difficulty: null,
      contamination: { disclosed: true, notes: CONTAMINATION.mbpp },
    };
  });
}

function buildDrop(qas: readonly DropQa[], target = 300): CorpusQaInstance[] {
  const seed = seedRef(
    "drop",
    "drop_dataset_dev.json (allennlp S3 release, fetched 2026-11-26)",
    "CC BY-SA 4.0",
    "https://s3-us-west-2.amazonaws.com/allennlp/datasets/drop/drop_dataset.zip",
  );

  const byStratum = new Map<string, DropQa[]>();
  for (const qa of qas) {
    const stratum = corpusQaStratum(corpusQaAnswerTypes(qa.answer));
    const bucket = byStratum.get(stratum) ?? [];
    bucket.push(qa);
    byStratum.set(stratum, bucket);
  }

  const populations = new Map([...byStratum].map(([stratum, bucket]) => [stratum, bucket.length]));
  const allocation = allocate(populations, target);
  const rand = mulberry32(20261126);
  const selected: DropQa[] = [];
  for (const stratum of [...allocation.keys()].sort()) {
    const bucket = [...(byStratum.get(stratum) ?? [])].sort((a, b) =>
      a.query_id < b.query_id ? -1 : a.query_id > b.query_id ? 1 : 0,
    );
    const wanted = allocation.get(stratum) ?? 0;
    const pool = [...bucket];
    for (let i = 0; i < wanted && pool.length > 0; i++) {
      const index = Math.floor(rand() * pool.length);
      selected.push(pool[index]!);
      pool.splice(index, 1);
    }
  }

  return selected
    .sort((a, b) => (a.query_id < b.query_id ? -1 : a.query_id > b.query_id ? 1 : 0))
    .map((qa) => {
      const answerTypes = corpusQaAnswerTypes(qa.answer);
      const validated = (qa.validated_answers ?? [])
        .map((answer) => corpusQaAnswerSurfaces(answer))
        .filter((surfaces) => surfaces.length > 0);
      return {
        id: `drop-dev-${qa.query_id}`,
        task_type: "corpus_qa" as const,
        seed,
        initial_state: { passage: qa.passage, question: qa.question },
        expected_outcome: {
          answers: corpusQaAnswerSurfaces(qa.answer),
          validated_answers: validated,
          answer_types: answerTypes,
        },
        verifier: verifierFor("corpus_qa"),
        difficulty: null,
        contamination: { disclosed: true, notes: CONTAMINATION.drop },
      };
    });
}

function buildExtractBench(
  selections: readonly ExtractBenchSelection[],
  revision: string,
): ExtractionInstance[] {
  const seed = seedRef(
    "extractbench",
    `llamaindex/ExtractBench@${revision} (short / medium / long splits)`,
    "Apache-2.0",
    `https://huggingface.co/datasets/llamaindex/ExtractBench/tree/${revision}`,
  );
  return selections.map((selection) => {
    const stem = selection.row.id.replace(/[^A-Za-z0-9._-]+/g, "-");
    return {
      id: `extractbench-${stem}`,
      task_type: "structured_extraction" as const,
      seed,
      initial_state: { document: selection.document, keys: Object.keys(selection.fields) },
      expected_outcome: { fields: selection.fields },
      verifier: verifierFor("structured_extraction"),
      difficulty: null,
      contamination: { disclosed: true, notes: CONTAMINATION.extractbench },
    };
  });
}

function buildSynthetic(): ExtractionInstance[] {
  const seed = seedRef(
    "synthetic-extraction-generator",
    `v1 (scripts/seeds/synthetic-extraction.ts, seed 20261126)`,
    "MIT (in-house, this repository)",
    "https://github.com/0xnicholas/tokencamp-benchmarks/blob/main/scripts/seeds/synthetic-extraction.ts",
  );
  return generateSyntheticInstances().map((instance) => ({
    id: instance.id,
    task_type: "structured_extraction" as const,
    seed,
    initial_state: instance.initial_state,
    expected_outcome: instance.expected_outcome,
    verifier: verifierFor("structured_extraction"),
    difficulty: null,
    contamination: { disclosed: true, notes: CONTAMINATION.synthetic },
  }));
}

function imageRef(
  instanceId: string,
  digests: Map<string, { x86_64: string | null; arm64: string | null }> | null,
): AgenticInstance["initial_state"]["image"] {
  const base = instanceId.toLowerCase();
  const pinned = digests?.get(instanceId);
  return {
    tags: {
      x86_64: `swebench/sweb.eval.x86_64.${base}`,
      arm64: `swebench/sweb.eval.arm64.${base}`,
    },
    digests: { x86_64: pinned?.x86_64 ?? null, arm64: pinned?.arm64 ?? null },
    digest_status: pinned?.x86_64 || pinned?.arm64 ? "pinned" : "unpinned",
  };
}

function buildSweBench(
  rows: readonly SweBenchRow[],
  revision: string,
  digests: Map<string, { x86_64: string | null; arm64: string | null }> | null,
): { all: AgenticInstance[]; firstReport: AgenticInstance[] } {
  const seed = seedRef(
    "swebench-lite",
    `princeton-nlp/SWE-bench_Lite@${revision} (test split)`,
    "MIT",
    `https://huggingface.co/datasets/princeton-nlp/SWE-bench_Lite/tree/${revision}`,
  );
  const build = (row: SweBenchRow): AgenticInstance => ({
    id: `swebench-lite-${row.instance_id.toLowerCase()}`,
    task_type: "agentic_repo_task" as const,
    seed,
    initial_state: {
      image: imageRef(row.instance_id, digests),
      repo: row.repo,
      base_commit: row.base_commit,
      problem_statement: row.problem_statement,
    },
    expected_outcome: {
      test_patch: row.test_patch,
      fail_to_pass: JSON.parse(row.FAIL_TO_PASS) as string[],
      pass_to_pass: JSON.parse(row.PASS_TO_PASS) as string[],
    },
    verifier: verifierFor("agentic_repo_task"),
    difficulty: null,
    contamination: { disclosed: true, notes: CONTAMINATION.swebench },
  });

  const all = [...rows]
    .sort((a, b) => (a.instance_id < b.instance_id ? -1 : a.instance_id > b.instance_id ? 1 : 0))
    .map(build);

  // The first report runs a fixed 50-instance subset: a systematic sample
  // (every 6th instance in id order) so all 11 Lite repos stay represented.
  const stride = Math.ceil(all.length / 50);
  const firstReport = all.filter((_, index) => index % stride === 0).slice(0, 50);
  return { all, firstReport };
}

// ---------------------------------------------------------------- model layer

const GPQA_REPO = "nmayorga7/gpqa_diamond";
const GPQA_CSV = "gpqa_diamond.csv";
const MMLU_PRO_REPO = "TIGER-Lab/MMLU-Pro";
const MMLU_PRO_TEST_PARQUET = "data/test-00000-of-00001.parquet";
const MMLU_PRO_VALIDATION_PARQUET = "data/validation-00000-of-00001.parquet";
const MMLU_PRO_FEW_SHOT_PER_CATEGORY = 5;

/**
 * HumanEval (ticket #29): pinned to the tip commit of openai/human-eval. The
 * freeze environment reaches github.com but not raw.githubusercontent.com, so
 * the tarball comes from codeload; the dataset file lives gzipped inside it
 * (`data/HumanEval.jsonl.gz`), unpacked with fflate.
 */
const HUMAN_EVAL_REPO = "openai/human-eval";
const HUMAN_EVAL_SHA = "b9453e8f1865df0a0057a1383767caa400acfbcf";

/** IFEval pins: the latest commit that touched instruction_following_eval (verified 2026-12-01). */
const IFEVAL_REPO = "google-research/google-research";
const IFEVAL_SHA = "e6890f85757dd84e27ca6df2dd30651dafad28e0";
const IFEVAL_INPUT_PATH = "instruction_following_eval/data/input_data.jsonl";
const IFEVAL_INPUT_CACHE = "model/ifeval-input.jsonl.api.json";
const HUMAN_EVAL_TARBALL_CACHE = "model/human-eval.tar.gz";
const HUMAN_EVAL_DATA_SUFFIX = "data/HumanEval.jsonl.gz";

const MODEL_CONTAMINATION = {
  gpqa_diamond:
    "GPQA Diamond (2023) circulates in papers, blog posts and eval harnesses, so some leakage is expected; the upstream canary string is pinned in datasets/pins.json. Disclosed, not mitigated (ADR-0003's policy applied to the model layer).",
  mmlu_pro:
    "MMLU-Pro (2024) questions are public, and it is adapted from MMLU and other public sources — less saturated than MMLU, but not uncontaminated. Disclosed, not mitigated.",
  human_eval:
    "HumanEval (2021) is one of the most widely used code benchmarks and is heavily represented in public training corpora, including mixes derived from GitHub; scores are contaminated by construction. Disclosed, not mitigated (ADR-0003's disclose-don't-mitigate policy applied to the model layer).",
  ifeval:
    "IFEval (2023) is public and widely reproduced in eval harnesses and papers, so its prompts are heavily represented in public training corpora. Disclosed, not mitigated (ADR-0003's disclose-don't-mitigate policy applied to the model layer).",
} as const;

async function hfDatasetRevision(repo: string): Promise<string> {
  const meta = (await (await request(`${HF_MIRROR}/api/datasets/${repo}`)).json()) as {
    sha: string;
  };
  return meta.sha;
}

/**
 * Minimal RFC 4180 CSV parser: quoted fields, escaped quotes, embedded commas
 * and newlines. GPQA's questions contain all of them.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\r") {
      continue;
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

interface GpqaSeed {
  readonly rows: readonly Readonly<Record<string, string>>[];
  readonly revision: string;
  readonly sourceSha256: string;
}

async function fetchGpqaDiamond(): Promise<GpqaSeed> {
  const revision = await hfDatasetRevision(GPQA_REPO);
  const bytes = await cachedBytes(
    join(MODEL_DIR, "gpqa_diamond.csv"),
    `${HF_MIRROR}/datasets/${GPQA_REPO}/resolve/${revision}/${GPQA_CSV}`,
  );
  const [header, ...body] = parseCsv(new TextDecoder().decode(bytes));
  const names = header!;
  const rows = body
    .filter((row) => row.length > 1)
    .map((row) => Object.fromEntries(names.map((name, index) => [name, row[index] ?? ""])));
  return { rows, revision, sourceSha256: sha256Hex(bytes) };
}

interface MmluProSeedRow {
  readonly question_id: number | bigint;
  readonly question: string;
  readonly options: readonly string[];
  readonly answer: string;
  readonly category: string;
  readonly src: string;
  readonly cot_content?: string;
}

interface MmluProSeed {
  readonly test: readonly MmluProSeedRow[];
  readonly validation: readonly MmluProSeedRow[];
  readonly revision: string;
  readonly testSha256: string;
}

async function fetchMmluPro(): Promise<MmluProSeed> {
  const revision = await hfDatasetRevision(MMLU_PRO_REPO);
  const readParquet = async (
    name: string,
    path: string,
  ): Promise<{ rows: readonly MmluProSeedRow[]; sha256: string }> => {
    const bytes = await cachedBytes(
      join(MODEL_DIR, name),
      `${HF_MIRROR}/datasets/${MMLU_PRO_REPO}/resolve/${revision}/${path}`,
    );
    const rows = (await parquetReadObjects({
      file: bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    })) as unknown as MmluProSeedRow[];
    return { rows, sha256: sha256Hex(bytes) };
  };
  const test = await readParquet("mmlu-pro-test.parquet", MMLU_PRO_TEST_PARQUET);
  const validation = await readParquet("mmlu-pro-validation.parquet", MMLU_PRO_VALIDATION_PARQUET);
  return {
    test: test.rows,
    validation: validation.rows,
    revision,
    testSha256: test.sha256,
  };
}

const GPQA_OPTION_FIELDS = [
  "Correct Answer",
  "Incorrect Answer 1",
  "Incorrect Answer 2",
  "Incorrect Answer 3",
] as const;
const GPQA_CORRECT_ORIGINAL_INDEX = 0;
const GPQA_CANARY = /^gpqa:[0-9a-f:-]+$/;

function requiredCsv(row: Readonly<Record<string, string>>, field: string): string {
  const value = row[field];
  if (value === undefined || value.trim() === "") {
    throw new Error(`gpqa diamond row is missing "${field}"`);
  }
  return value;
}

/**
 * GPQA-Diamond in the reference's shape: options [correct, incorrect 1..3],
 * shuffled by `seededPermutation(4, rowIndex)` — the same function the
 * reference applies at load time, applied once here so the frozen file carries
 * the presented order and its target letter.
 */
function buildGpqaDiamond(seed: GpqaSeed): GpqaInstance[] {
  const seedRef: SeedRef = {
    name: "gpqa-diamond",
    version: `${GPQA_REPO}@${seed.revision}`,
    license: "CC-BY-4.0",
    source_url: `https://huggingface.co/datasets/${GPQA_REPO}/tree/${seed.revision}`,
  };
  return seed.rows.map((row, index) => {
    const original = GPQA_OPTION_FIELDS.map((field) => requiredCsv(row, field));
    const permutation = seededPermutation(original.length, index);
    const options = permutation.map((originalIndex) => original[originalIndex]!);
    const correctPosition = permutation.indexOf(GPQA_CORRECT_ORIGINAL_INDEX);
    return {
      id: `gpqa_diamond-${index}`,
      benchmark: "gpqa_diamond",
      seed: seedRef,
      input: {
        question: requiredCsv(row, "Question"),
        options,
        subdomain: requiredCsv(row, "Subdomain"),
        record_id: requiredCsv(row, "Record ID"),
      },
      target: { answer: "ABCD"[correctPosition]! },
      contamination: { disclosed: true, notes: MODEL_CONTAMINATION.gpqa_diamond },
    };
  });
}

function buildMmluPro(seedRows: readonly MmluProSeedRow[], revision: string): MmluProInstance[] {
  const seedRef: SeedRef = {
    name: "mmlu-pro",
    version: `${MMLU_PRO_REPO}@${revision}`,
    license: "Apache-2.0",
    source_url: `https://huggingface.co/datasets/${MMLU_PRO_REPO}/tree/${revision}`,
  };
  return seedRows.map((row, index) => {
    const options = row.options.filter((option) => option !== "N/A");
    if (!(options.length > "ABCDEFGHIJ".indexOf(row.answer))) {
      throw new Error(`mmlu-pro row ${index}: answer ${row.answer} is outside its options`);
    }
    return {
      id: `mmlu_pro-${index}`,
      benchmark: "mmlu_pro",
      seed: seedRef,
      input: {
        question: row.question,
        options,
        category: row.category,
        source: row.src,
        question_id: Number(row.question_id),
      },
      target: { answer: row.answer },
      contamination: { disclosed: true, notes: MODEL_CONTAMINATION.mmlu_pro },
    };
  });
}

/** The 5-shot CoT examples per category: the validation split's first 5 rows per category. */
function buildMmluProFewShot(validation: readonly MmluProSeedRow[]): MmluProFewShot {
  const byCategory: Record<string, { question: string; options: string[]; cot_content: string }[]> =
    {};
  for (const row of validation) {
    const bucket = (byCategory[row.category] ??= []);
    if (bucket.length >= MMLU_PRO_FEW_SHOT_PER_CATEGORY) continue;
    bucket.push({
      question: row.question,
      options: row.options.filter((option) => option !== "N/A"),
      cot_content: row.cot_content ?? "",
    });
  }
  return byCategory;
}

/**
 * Extracts one file from a POSIX tar archive by name suffix, skipping pax
 * extended headers (`x`/`g`) and everything else. 512-byte header blocks:
 * name @0, size @124 (octal), typeflag @156; data follows, padded to 512.
 */
function tarExtractFile(archive: Uint8Array, nameSuffix: string): Uint8Array {
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break; // end-of-archive block
    const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const sizeField = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
    const size = parseInt(sizeField, 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`human-eval tarball: unreadable header size at offset ${offset}`);
    }
    const typeflag = String.fromCharCode(header[156] ?? 48);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.byteLength) {
      throw new Error(`human-eval tarball: truncated entry ${name}`);
    }
    const isRegularFile = typeflag === "0" || typeflag === "\0";
    if (isRegularFile && name.endsWith(nameSuffix)) {
      return archive.subarray(dataStart, dataEnd);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error(`human-eval tarball: no entry named *${nameSuffix}`);
}

interface HumanEvalSeed {
  readonly rows: readonly {
    readonly task_id: string;
    readonly prompt: string;
    readonly entry_point: string;
    readonly test: string;
  }[];
  readonly sourceSha256: string;
}

async function fetchHumanEval(): Promise<HumanEvalSeed> {
  const tarball = await cachedBytes(
    HUMAN_EVAL_TARBALL_CACHE,
    `https://codeload.github.com/${HUMAN_EVAL_REPO}/tar.gz/${HUMAN_EVAL_SHA}`,
  );
  const archive = gunzipSync(tarball);
  const dataGz = tarExtractFile(archive, HUMAN_EVAL_DATA_SUFFIX);
  const jsonl = new TextDecoder().decode(gunzipSync(dataGz));
  const rows = jsonl
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as HumanEvalSeed["rows"][number]);
  return { rows, sourceSha256: sha256Hex(dataGz) };
}

/**
 * Freezes HumanEval into the vendored model-layer tree: 164 Model Instances
 * carrying the prompt, the canonical entry point, the tests' import lines and
 * the check body — the reference solution is never vendored (the upstream
 * `canonical_solution` field is dropped here, at the only place it exists).
 * Shared by the full re-freeze and the `--model-benchmark human_eval` scope.
 */
/**
 * Freezes IFEval into the vendored model-layer tree: 541 Model Instances
 * carrying the upstream prompt verbatim and the instruction ids + kwargs that
 * grade it. The instruction-checking Python is not vendored — it is ported to
 * `src/benchmarks/model/ifeval/` — so the freeze validates each row's ids
 * against the ported registry and refuses a freeze the checkers could not
 * score. Shared by the full re-freeze and the `--model-benchmark ifeval` scope.
 */
interface IfEvalRow {
  readonly key: number;
  readonly prompt: string;
  readonly instruction_id_list: readonly string[];
  readonly kwargs: readonly (Readonly<Record<string, string | number | readonly string[] | null>> &
    object)[];
}

interface IfEvalSeed {
  readonly rows: readonly IfEvalRow[];
  readonly sourceSha256: string;
}

/**
 * Fetches `input_data.jsonl` through GitHub's contents API — the freeze
 * environment blocks `raw.githubusercontent.com` (the pins discipline applied
 * to IFEval; the response is the pinned blob's base64).
 */
async function fetchIfEvalInput(): Promise<IfEvalSeed> {
  const apiResponse = await cachedBytes(
    IFEVAL_INPUT_CACHE,
    `https://api.github.com/repos/${IFEVAL_REPO}/contents/${IFEVAL_INPUT_PATH}?ref=${IFEVAL_SHA}`,
  );
  const { content } = JSON.parse(new TextDecoder().decode(apiResponse)) as { content: string };
  const jsonl = Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8");
  const rows = jsonl
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as IfEvalRow);
  return { rows, sourceSha256: sha256Hex(jsonl) };
}

async function buildIfEvalPin(): Promise<ModelDatasetPin> {
  const ifeval = await fetchIfEvalInput();
  for (const row of ifeval.rows) {
    if (row.kwargs.length !== row.instruction_id_list.length) {
      throw new Error(
        `ifeval key ${row.key}: ${row.instruction_id_list.length} instructions but ${row.kwargs.length} kwarg objects`,
      );
    }
    for (const instructionId of row.instruction_id_list) {
      if (!(INSTRUCTION_IDS as readonly string[]).includes(instructionId)) {
        throw new Error(
          `ifeval key ${row.key}: instruction id "${instructionId}" is not in the ported registry (instructions.ts INSTRUCTION_IDS)`,
        );
      }
    }
    // The canonical build_description draws *random* defaults when a kwarg is
    // None; a frozen dataset with one could not be scored reproducibly.
    for (const kw of row.kwargs) {
      for (const [key, value] of Object.entries(kw)) {
        if (value === null) {
          throw new Error(
            `ifeval key ${row.key}: kwarg "${key}" is null — the canonical checker would randomize`,
          );
        }
      }
    }
  }
  const seedRef: SeedRef = {
    name: "ifeval",
    version: `${IFEVAL_REPO}@${IFEVAL_SHA}`,
    license: "Apache-2.0",
    source_url: `https://github.com/${IFEVAL_REPO}/tree/${IFEVAL_SHA}`,
  };
  const instances = ifeval.rows.map((row) => ({
    id: `ifeval-${row.key}`,
    benchmark: "ifeval" as const,
    seed: seedRef,
    input: { prompt: row.prompt },
    target: { instruction_id_list: row.instruction_id_list, kwargs: row.kwargs },
    contamination: { disclosed: true, notes: MODEL_CONTAMINATION.ifeval },
  }));
  const path = join(MODEL_DIR, "ifeval", "instances.jsonl");
  const sha256 = writeFileWithHash(join(DATASETS_DIR, path), toLines(instances));
  console.log(`  ${instances.length} instances (instruction-checking Python ported, not vendored)`);
  return {
    benchmark: "ifeval",
    seed: "ifeval",
    path: `datasets/${path}`,
    vendored: true,
    instances: instances.length,
    sha256,
    license: "Apache-2.0",
    attribution:
      "IFEval (Zhou et al. 2023), Google Research — https://github.com/google-research/google-research/tree/master/instruction_following_eval. Apache-2.0.",
    derivation:
      "The 541 prompts of instruction_following_eval/data/input_data.jsonl in file order, fetched through GitHub's contents API at the pinned commit. id = ifeval-<upstream key>; input.prompt = the upstream prompt verbatim; target carries instruction_id_list and kwargs verbatim (validated complete at freeze: no nulls, every id in the ported registry — the canonical build_description's random defaults never fire, so scoring is deterministic). The instruction-checking Python is not vendored; it is ported to src/benchmarks/model/ifeval/ (25 checkers, strict/loose composition, four run-level metrics), with the punkt sentence tokenizer parameters and langdetect profiles vendored alongside.",
    source: {
      url: `https://github.com/${IFEVAL_REPO}/blob/${IFEVAL_SHA}/${IFEVAL_INPUT_PATH}`,
      revision: IFEVAL_SHA,
      license: "Apache-2.0",
      sha256: ifeval.sourceSha256,
    },
    contamination: { disclosed: true, notes: MODEL_CONTAMINATION.ifeval },
    canary: null,
  };
}

async function buildHumanEvalPin(): Promise<ModelDatasetPin> {
  const humanEval = await fetchHumanEval();
  const seedRef: SeedRef = {
    name: "human-eval",
    version: `${HUMAN_EVAL_REPO}@${HUMAN_EVAL_SHA}`,
    license: "MIT",
    source_url: `https://github.com/${HUMAN_EVAL_REPO}/tree/${HUMAN_EVAL_SHA}`,
  };
  const instances = humanEval.rows.map((row, index) =>
    buildHumanEvalInstance(row, index, seedRef, {
      disclosed: true,
      notes: MODEL_CONTAMINATION.human_eval,
    }),
  );
  const path = join(MODEL_DIR, "human_eval", "instances.jsonl");
  const sha256 = writeFileWithHash(join(DATASETS_DIR, path), toLines(instances));
  console.log(`  ${instances.length} instances (reference solutions never vendored)`);
  return {
    benchmark: "human_eval",
    seed: "human-eval",
    path: `datasets/${path}`,
    vendored: true,
    instances: instances.length,
    sha256,
    license: "MIT",
    attribution:
      "HumanEval (Chen et al. 2021), OpenAI — https://github.com/openai/human-eval. MIT.",
    derivation:
      "The 164 problems of data/HumanEval.jsonl.gz in file order, fetched via codeload from the pinned commit. input.prompt = the canonical completion prompt verbatim (it ends with a newline). target.entry_point = the canonical entry point; target.imports = the test module's import lines, hoisted from wherever they sat (module preamble or check body) and deduplicated in first-appearance order; target.check_body = the check function's body dedented one level with blank lines dropped — the benchmark rebuilds the official check program `def check(candidate): <body>; check(<entry_point>)` and execs it as ONE module per attempt (procedural bodies — seeded-RNG loops, for-loops, setup lines — do not decompose into per-assert units). The inert METADATA dict is dropped; the upstream `canonical_solution` is never vendored.",
    source: {
      url: `https://codeload.github.com/${HUMAN_EVAL_REPO}/tar.gz/${HUMAN_EVAL_SHA}`,
      revision: HUMAN_EVAL_SHA,
      license: "MIT",
      sha256: humanEval.sourceSha256,
    },
    contamination: { disclosed: true, notes: MODEL_CONTAMINATION.human_eval },
    canary: null,
  };
}

function writeFileWithHash(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return sha256Hex(text);
}

/**
 * Freezes the model layer. MMLU-Pro is vendored under `datasets/model/` (Apache-2.0);
 * GPQA is written to the gitignored `.cache` only — its upstream dataset is
 * gated and asks that examples not be republished in plain text, so the public
 * repo holds nothing but the seeded-shuffle derivation, the pin and the canary.
 */
async function buildModelPins(): Promise<{
  readonly datasets: readonly ModelDatasetPin[];
  readonly assets: readonly ModelAssetPin[];
}> {
  console.log(
    "→ GPQA-Diamond (nmayorga7/gpqa_diamond mirror, upstream gated → fetched, never vendored)",
  );
  const gpqa = await fetchGpqaDiamond();
  const gpqaInstances = buildGpqaDiamond(gpqa);
  const gpqaPath = join(CACHE_DIR, MODEL_DIR, "gpqa_diamond", "instances.jsonl");
  const gpqaSha256 = writeFileWithHash(gpqaPath, toLines(gpqaInstances));
  const canary = Object.values(gpqa.rows[0] ?? {}).find((value) => GPQA_CANARY.test(value)) ?? null;
  console.log(
    `  ${gpqaInstances.length} instances @ ${gpqa.revision.slice(0, 12)} (cached, not vendored)`,
  );

  console.log("→ MMLU-Pro (TIGER-Lab/MMLU-Pro, test + validation split)");
  const mmlu = await fetchMmluPro();
  const mmluInstances = buildMmluPro(mmlu.test, mmlu.revision);
  const fewShot = buildMmluProFewShot(mmlu.validation);
  const mmluPath = join(MODEL_DIR, "mmlu_pro", "instances.jsonl");
  const mmluSha256 = writeFileWithHash(join(DATASETS_DIR, mmluPath), toLines(mmluInstances));
  const fewShotPath = join(MODEL_DIR, "mmlu_pro", "few-shot.json");
  const fewShotSha256 = writeFileWithHash(
    join(DATASETS_DIR, fewShotPath),
    `${JSON.stringify(fewShot, null, 2)}\n`,
  );
  console.log(
    `  ${mmluInstances.length} instances + ${Object.keys(fewShot).length} categories × ${MMLU_PRO_FEW_SHOT_PER_CATEGORY} CoT examples @ ${mmlu.revision.slice(0, 12)}`,
  );

  console.log(`→ HumanEval (${HUMAN_EVAL_REPO} @ ${HUMAN_EVAL_SHA.slice(0, 12)}, vendored — MIT)`);
  const humanEvalPin = await buildHumanEvalPin();

  return {
    datasets: [
      {
        benchmark: "gpqa_diamond",
        seed: "gpqa-diamond-mirror",
        path: gpqaPath,
        vendored: false,
        instances: gpqaInstances.length,
        sha256: gpqaSha256,
        license: "CC-BY-4.0",
        attribution:
          "GPQA (Rein et al. 2024), Diamond subset — https://github.com/idavidrein/gpqa; frozen through the ungated HuggingFace mirror nmayorga7/gpqa_diamond. The official dataset card carries CC-BY-4.0 and is gated; this file is fetched into .cache and never committed.",
        derivation:
          "The 198 Diamond rows in file order. Options are the upstream [correct, incorrect 1..3] order permuted by seededPermutation(4, rowIndex) (the reference harness's shuffle, applied once at freeze), so target.answer is the correct option's presented letter. The upstream question-writing and validation metadata is not vendored; the canary string is recorded here, not in the rows.",
        source: {
          url: `https://huggingface.co/datasets/${GPQA_REPO}/tree/${gpqa.revision}`,
          revision: gpqa.revision,
          license: "CC-BY-4.0 (official card; MIT covers the repository's code)",
          sha256: gpqa.sourceSha256,
        },
        contamination: { disclosed: true, notes: MODEL_CONTAMINATION.gpqa_diamond },
        canary,
      },
      {
        benchmark: "mmlu_pro",
        seed: "mmlu-pro-test",
        path: `datasets/${mmluPath}`,
        vendored: true,
        instances: mmluInstances.length,
        sha256: mmluSha256,
        license: "Apache-2.0",
        attribution:
          "MMLU-Pro (Wang et al. 2024), TIGER-AI-Lab — https://github.com/TIGER-AI-Lab/MMLU-Pro. Apache-2.0.",
        derivation:
          "The 12,032 test rows in file order. options = the upstream list with N/A placeholders filtered, presented in upstream order (A..J); target.answer = the upstream answer letter. The 5-per-category CoT few-shot examples come from the validation split and live in few-shot.json (a pinned asset, not instances).",
        source: {
          url: `https://huggingface.co/datasets/${MMLU_PRO_REPO}/tree/${mmlu.revision}`,
          revision: mmlu.revision,
          license: "Apache-2.0",
          sha256: mmlu.testSha256,
        },
        contamination: { disclosed: true, notes: MODEL_CONTAMINATION.mmlu_pro },
        canary: null,
      },
      humanEvalPin,
      await buildIfEvalPin(),
    ],
    assets: [
      {
        path: `datasets/${fewShotPath}`,
        sha256: fewShotSha256,
        description:
          "MMLU-Pro 5-shot CoT examples per category — the validation split's first 5 rows per category, in file order. Prompt material, not instances: the benchmark renders them into each prompt.",
      },
    ],
  };
}

// ---------------------------------------------------------------- writer

function writeDataset(
  relativePath: string,
  instances: readonly TaskInstance[],
): DatasetPin["sha256"] {
  const path = join(DATASETS_DIR, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  const text = toLines(instances);
  writeFileSync(path, text);
  return sha256Hex(text);
}

async function buildTaskPins(): Promise<{
  readonly datasets: readonly DatasetPin[];
  readonly agenticImages: DatasetPins["agentic_images"];
}> {
  console.log("→ MBPP (google-research/google-research, mbpp/mbpp.jsonl)");
  const mbpp = await fetchMbpp();
  const mbppInstances = buildMbpp(mbpp.problems, mbpp.revision);
  console.log(`  ${mbppInstances.length} test-split instances @ ${mbpp.revision.slice(0, 12)}`);

  console.log("→ DROP (allennlp drop_dataset_dev.json)");
  const dropQas = await fetchDrop();
  const dropInstances = buildDrop(dropQas);
  console.log(`  ${dropInstances.length} stratified instances from ${dropQas.length} dev QA pairs`);

  console.log("→ ExtractBench (llamaindex/ExtractBench, short → medium → long)");
  const extractBench = await fetchExtractBenchRows();
  const selections = await selectExtractBench(extractBench.rows, 100);
  const extractBenchInstances = buildExtractBench(selections, extractBench.revision);
  console.log(
    `  ${extractBenchInstances.length} string-comparator instances @ ${extractBench.revision.slice(0, 12)}`,
  );

  console.log("→ Synthetic extraction generator (in-house)");
  const syntheticInstances = buildSynthetic();
  console.log(
    `  ${syntheticInstances.length} generated instances (${SYNTHETIC_PER_TEMPLATE} per template)`,
  );

  console.log("→ SWE-bench Lite (princeton-nlp/SWE-bench_Lite)");
  const sweBench = await fetchSweBench();
  let digests: Map<string, { x86_64: string | null; arm64: string | null }> | null = null;
  if (PIN_DIGESTS) {
    console.log(`  pinning image digests against ${REGISTRY}`);
    digests = await pinImageDigests(sweBench.rows.map((row) => row.instance_id));
    const pinned = [...digests.values()].filter((entry) => entry.x86_64 || entry.arm64).length;
    console.log(`  digests pinned for ${pinned}/${sweBench.rows.length} instances`);
  }
  const { all: agenticAll, firstReport } = buildSweBench(sweBench.rows, sweBench.revision, digests);
  console.log(
    `  ${agenticAll.length} adopted instances, ${firstReport.length} in the first-report subset`,
  );

  const pins: DatasetPin[] = [
    {
      task_type: "code_generation",
      seed: "mbpp-test",
      path: "datasets/code_generation/mbpp-test/instances.jsonl",
      instances: mbppInstances.length,
      sha256: writeDataset("code_generation/mbpp-test/instances.jsonl", mbppInstances),
      license: "Apache-2.0",
      attribution:
        "MBPP (Mostly Basic Python Problems), Google Research — https://github.com/google-research/google-research/tree/master/mbpp",
      derivation:
        "mbpp.jsonl task IDs 11–510 (the paper's test split, 500 problems). initial_state = prompt + signature derived from the reference solution's def line + test_setup_code; expected_outcome.tests = test_list (3 hidden tests every problem carries); the reference solution itself is never vendored.",
      source: {
        url: `https://github.com/${MBPP_REPO}/blob/${mbpp.revision}/${MBPP_PATH}`,
        revision: mbpp.revision,
        license: "Apache-2.0",
        sha256: sha256Hex(readFileSync(join(CACHE_DIR, "mbpp.jsonl"), "utf8")),
      },
    },
    {
      task_type: "corpus_qa",
      seed: "drop-dev-stratified",
      path: "datasets/corpus_qa/drop-dev-stratified/instances.jsonl",
      instances: dropInstances.length,
      sha256: writeDataset("corpus_qa/drop-dev-stratified/instances.jsonl", dropInstances),
      license: "CC BY-SA 4.0",
      attribution:
        "DROP (Discrete Reasoning Over Paragraphs), Allen Institute for AI — https://allennlp.org/drop. Vendored slice distributed under CC BY-SA 4.0; it carries the upstream share-alike terms.",
      derivation:
        "drop_dataset_dev.json, stratified by answer type (date > number > span, since DROP answers are multi-type) with proportional largest-remainder allocation and a fixed sample seed (20261126). expected_outcome carries gold surfaces plus validated_answers (ADR-0005 takes the max over both).",
      source: {
        url: "https://s3-us-west-2.amazonaws.com/allennlp/datasets/drop/drop_dataset.zip",
        revision: "drop-dataset.zip etag 1f73566ba43a4ec6722967d418c3478c (fetched 2026-11-26)",
        license: "CC BY-SA 4.0",
        sha256: null,
      },
    },
    {
      task_type: "structured_extraction",
      seed: "extractbench-short-exact",
      path: "datasets/structured_extraction/extractbench-short-exact/instances.jsonl",
      instances: extractBenchInstances.length,
      sha256: writeDataset(
        "structured_extraction/extractbench-short-exact/instances.jsonl",
        extractBenchInstances,
      ),
      license: "Apache-2.0",
      attribution:
        "ExtractBench, LlamaIndex — https://huggingface.co/datasets/llamaindex/ExtractBench (Apache-2.0); source documents are public records.",
      derivation:
        "short, then medium, then long split documents in id order, mined for string-comparator fields: leaves of expected_output whose field_rule comparator is a string comparison (exact / case_insensitive / enum / name / address / phone), record lists excluded. A document is adopted when at least 3 such golden values survive PDF text extraction under a punctuation/whitespace-insensitive check; only those answerable under that check are kept as keys (164 frozen values still miss the vendored text literally — ADR-0003's #24 wrap-up amendment). document = normalized PDF text (unpdf).",
      source: {
        url: `https://huggingface.co/datasets/llamaindex/ExtractBench/tree/${extractBench.revision}`,
        revision: extractBench.revision,
        license: "Apache-2.0",
        sha256: null,
      },
    },
    {
      task_type: "structured_extraction",
      seed: "synthetic-v1",
      path: "datasets/structured_extraction/synthetic-v1/instances.jsonl",
      instances: syntheticInstances.length,
      sha256: writeDataset(
        "structured_extraction/synthetic-v1/instances.jsonl",
        syntheticInstances,
      ),
      license: "MIT",
      attribution: "Generated in-house by scripts/seeds/synthetic-extraction.ts (this repository).",
      derivation:
        "Five document templates (invoice, purchase order, lab report, lease summary, support ticket) × 30 seeded variants. Golden values are rendered verbatim into each document; the generator is deterministic (mulberry32, seed 20261126).",
      source: {
        url: "https://github.com/0xnicholas/tokencamp-benchmarks/blob/main/scripts/seeds/synthetic-extraction.ts",
        revision: "scripts/seeds/synthetic-extraction.ts @ repo HEAD of the freeze commit",
        license: "MIT",
        sha256: sha256Hex(readFileSync("scripts/seeds/synthetic-extraction.ts", "utf8")),
      },
    },
    {
      task_type: "agentic_repo_task",
      seed: "swebench-lite",
      path: "datasets/agentic_repo_task/swebench-lite/instances.jsonl",
      instances: agenticAll.length,
      sha256: writeDataset("agentic_repo_task/swebench-lite/instances.jsonl", agenticAll),
      license: "MIT",
      attribution:
        "SWE-bench Lite, Princeton NLP / SWE-bench team — https://www.swebench.com/lite (MIT).",
      derivation:
        "All 300 Lite instances in id order. initial_state = official per-instance eval image tags (x86_64 + arm64) + repo + base_commit + problem_statement; expected_outcome = test_patch + FAIL_TO_PASS/PASS_TO_PASS. Repo snapshots are not vendored: the image is the snapshot (ADR-0007). The gold `patch` is deliberately not vendored.",
      source: {
        url: `https://huggingface.co/datasets/${SWE_DATASET}/tree/${sweBench.revision}`,
        revision: sweBench.revision,
        license: "MIT",
        sha256: sha256Hex(readFileSync(join(CACHE_DIR, "swe-bench-lite.parquet"))),
      },
    },
    {
      task_type: "agentic_repo_task",
      seed: "swebench-lite-first-report",
      path: "datasets/agentic_repo_task/swebench-lite-first-report/instances.jsonl",
      instances: firstReport.length,
      sha256: writeDataset(
        "agentic_repo_task/swebench-lite-first-report/instances.jsonl",
        firstReport,
      ),
      license: "MIT",
      attribution:
        "SWE-bench Lite subset — same attribution and licenses as the full vendored set.",
      derivation:
        "The 50-instance first-report subset: every 6th instance of the 300 in id order (systematic sample), so all 11 Lite repos stay represented. Instance envelope otherwise identical to the full set.",
      source: {
        url: `https://huggingface.co/datasets/${SWE_DATASET}/tree/${sweBench.revision}`,
        revision: sweBench.revision,
        license: "MIT",
        sha256: null,
      },
    },
  ];

  const pinnedInstances = agenticAll.filter(
    (instance) => instance.initial_state.image.digest_status === "pinned",
  );
  return {
    datasets: pins,
    agenticImages: {
      digest_status: pinnedInstances.length === agenticAll.length ? "pinned" : "unpinned",
      note:
        pinnedInstances.length === agenticAll.length
          ? "Every agentic instance carries a manifest digest for both architectures (ADR-0007)."
          : `Image tags are pinned but digests are not: ${pinnedInstances.length}/${agenticAll.length} instances resolved a digest. Re-run \`bun run datasets:fetch --pin-digests\` with a reachable registry (\`SWEBENCH_REGISTRY\`) to fill them.`,
    },
  };
}

/**
 * Re-freezes the task layer and the model layer, then writes one pins file.
 * `--model-only` skips the task derivation and keeps the existing task pins, so
 * adding a model benchmark does not re-download every task seed.
 */
// ---------------------------------------------------------------- difficulty fill (ticket #26)

/**
 * Benchmark id → the frozen dataset files whose instances the benchmark
 * loads. Difficulty is derived per Task Type from that type's Calibration Run
 * (ADR-0003), so a run fills exactly its own benchmark's files. The agentic
 * pair shares instance ids (the first-report 50 are a subset of the full 300):
 * the single-shot form covers all 300 and fills both; the loop form covers
 * only its 50, and instances a run never touched stay as they are (null stays
 * null — ADR-0003: difficulty ships null until calibrated).
 */
const BENCHMARK_DATASET_FILES: Record<string, readonly string[]> = {
  code_generation_mbpp: ["datasets/code_generation/mbpp-test/instances.jsonl"],
  corpus_qa: ["datasets/corpus_qa/drop-dev-stratified/instances.jsonl"],
  structured_extraction: [
    "datasets/structured_extraction/extractbench-short-exact/instances.jsonl",
    "datasets/structured_extraction/synthetic-v1/instances.jsonl",
  ],
  agentic_repo_task_single_shot: [
    "datasets/agentic_repo_task/swebench-lite/instances.jsonl",
    "datasets/agentic_repo_task/swebench-lite-first-report/instances.jsonl",
  ],
  agentic_repo_task: [
    "datasets/agentic_repo_task/swebench-lite/instances.jsonl",
    "datasets/agentic_repo_task/swebench-lite-first-report/instances.jsonl",
  ],
};

interface CalibrationManifest {
  readonly runId: string;
  readonly updatedAt: string;
  readonly configSnapshot: {
    readonly benchmarkId: string;
    readonly model: string;
    readonly params: { readonly epochs: number };
  };
}

interface StoredCalibrationVerification {
  readonly instanceId: string;
  readonly epoch: number;
  readonly attempt: number;
  readonly verification: { readonly gate: boolean } | null;
}

/** One results.jsonl row, only the fields the fill's evidence gate reads. */
interface StoredCalibrationAttemptRow {
  readonly instanceId: string;
  readonly epoch: number;
  readonly attempt: number;
  readonly status: string;
  readonly stopReason?: string | null;
  readonly rawCalls?: readonly { readonly status: string }[];
}

/**
 * One frozen instance as comparable text: `difficulty` dropped and keys sorted
 * (core's canonicalJson), so two files that carry the same instance compare
 * equal exactly when they agree on everything the fill does not rewrite.
 */
function canonicalInstanceJson(instance: Record<string, unknown>): string {
  const { difficulty: _difficulty, ...rest } = instance;
  return canonicalJson(rest);
}

/** The ADR-0002 join key: a verdict joins onto the attempt row it graded. */
function attemptKey(ref: {
  readonly instanceId: string;
  readonly epoch: number;
  readonly attempt: number;
}): string {
  return `${ref.instanceId}\u0000${ref.epoch}\u0000${ref.attempt}`;
}

/**
 * The run's attempt rows by join key, plus how many were upstream content-filter
 * refusals (an instance outcome, ADR-0002) rather than gateway failures.
 */
function readAttemptRows(runId: string, runDir: string): Map<string, StoredCalibrationAttemptRow> {
  const resultsPath = join(runDir, "results.jsonl");
  if (!existsSync(resultsPath)) {
    throw new Error(
      `run ${runId} has no results.jsonl — its verdicts join onto rows it never wrote`,
    );
  }
  const rows = new Map<string, StoredCalibrationAttemptRow>();
  for (const line of readFileSync(resultsPath, "utf8").split("\n")) {
    if (line.length === 0) continue;
    const row = JSON.parse(line) as StoredCalibrationAttemptRow;
    rows.set(attemptKey(row), row);
  }
  return rows;
}

/** True when the attempt row records an upstream content-filter refusal (ADR-0002). */
function isContentFiltered(row: StoredCalibrationAttemptRow): boolean {
  return (
    row.stopReason === "content-filtered" ||
    (row.rawCalls ?? []).some((call) => call.status === "content-filtered")
  );
}

/**
 * The evidence gate (ADR-0003 wrap-up, #26). An epoch the gateway never
 * answered — 429/503, a timeout, a dropped connection — is scored gate-fail
 * exactly like a wrong answer, so a congested gateway becomes Difficulty: the
 * 2026-12-01 calibration runs recorded 61-97% refusals and every tier they
 * produced tracked gateway availability, not the model. Such an attempt is not
 * the Calibration Configuration's attempt at the task, so the fill refuses the
 * run. Resume cannot repair it — a resumed run skips every (instance, epoch)
 * that already has attempt rows, failed ones included — so a contaminated run
 * is discarded and re-run under a fresh run id.
 *
 * Content-filter refusals are exempt: ADR-0002 classifies them as the
 * instance's outcome (deterministic moderation of this input — the
 * configuration cannot serve the instance), so they legitimately tier a run.
 */
function calibrationEvidenceGaps(
  verifications: readonly StoredCalibrationVerification[],
  rows: ReadonlyMap<string, StoredCalibrationAttemptRow>,
): { readonly count: number; readonly first: string; readonly filtered: number } {
  let count = 0;
  let filtered = 0;
  let first = "";
  for (const verification of verifications) {
    const row = rows.get(attemptKey(verification));
    if (row === undefined) {
      throw new Error(
        `verification for ${verification.instanceId} epoch ${verification.epoch} attempt ${verification.attempt} has no attempt row — refusing the fill: the run's evidence streams do not join`,
      );
    }
    if (isContentFiltered(row)) {
      filtered++;
      continue;
    }
    if (row.status === "ok") continue;
    count++;
    if (first === "") {
      first = `${verification.instanceId} epoch ${verification.epoch} attempt ${verification.attempt} (${row.status})`;
    }
  }
  return { count, first, filtered };
}

/**
 * Fill mode (`--difficulty <run-id>`): reads one Calibration Run's artifacts,
 * derives each instance's Baseline Pass Rate (gate-passing attempts ÷ attempts
 * per instance), tiers it per ADR-0003, and rewrites the frozen dataset files
 * in place — instances byte-identical outside `difficulty` — then re-pins the
 * touched files' sha256 in pins.json with the calibration's provenance.
 */
function fillDifficulty(runId: string, runsDir: string): void {
  const runDir = join(runsDir, runId);
  const manifestPath = join(runDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      `no run "${runId}" under ${runsDir} — pass --runs-dir if the calibration artifacts live elsewhere`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as CalibrationManifest;
  const { benchmarkId } = manifest.configSnapshot;
  const files = BENCHMARK_DATASET_FILES[benchmarkId];
  if (files === undefined) {
    throw new Error(
      `run ${runId} ran benchmark "${benchmarkId}", which has no Task Dataset files — difficulty is a task-layer attribute (model instances carry none)`,
    );
  }
  const attemptsPerInstance = manifest.configSnapshot.params.epochs;
  if (!Number.isInteger(attemptsPerInstance) || attemptsPerInstance < 1) {
    throw new Error(`run ${runId} has no attempts-per-instance in its manifest params`);
  }
  // A run is finalized by its summary; an interrupted run's manifest cannot
  // timestamp the calibration, and its attempts may be an arbitrary slice.
  const summaryPath = join(runDir, "summary.json");
  if (!existsSync(summaryPath)) {
    throw new Error(
      `run ${runId} has no summary.json — an unfinished calibration must not derive difficulty (resume the run with --resume-id)`,
    );
  }

  const verificationsPath = join(runDir, "verifications.jsonl");
  if (!existsSync(verificationsPath)) {
    throw new Error(`run ${runId} has no verifications.jsonl — nothing to derive rates from`);
  }
  const verifications = readFileSync(verificationsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as StoredCalibrationVerification);
  const gaps = calibrationEvidenceGaps(verifications, readAttemptRows(runId, runDir));
  if (gaps.count > 0) {
    throw new Error(
      `run ${runId}: ${gaps.count} of ${verifications.length} verified attempt(s) never got a model answer (first: ${gaps.first}) — refusing the fill: a gateway refusal is not a Baseline Pass Rate (ADR-0003). Resume cannot repair it (it skips units that already have rows, failed ones included): start a fresh run.` +
        (gaps.filtered > 0
          ? ` ${gaps.filtered} content-filtered attempt(s) are exempt (admitted as instance outcomes).`
          : ""),
    );
  }

  const attempts = verifications.map((verification) => ({
    instanceId: verification.instanceId,
    gate: verification.verification?.gate ?? null,
  }));
  const rates = baselineRatesFromVerifications(attempts, attemptsPerInstance);
  const calibratedAt = manifest.updatedAt;
  const records = new Map<string, DifficultyRecord>();
  const tierCounts: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  for (const [instanceId, rate] of rates) {
    const record = difficultyRecord(rate, calibratedAt);
    records.set(instanceId, record);
    tierCounts[record.tier]++;
  }

  // Fill the files; a run instance missing from every file is config drift and
  // refuses before anything is written.
  //
  // One benchmark id may span files that share instances on purpose: the
  // agentic single-shot form loads the full 300, and the first-report 50 are a
  // subset of them, so the same run fills both files and the two copies of a
  // shared instance must agree (ADR-0003). A shared id whose content differs
  // outside `difficulty` is drift and refuses.
  const coveredIds = new Set(rates.keys());
  const seenIds = new Map<string, string>();
  const touched: { path: string; text: string; filled: number }[] = [];
  for (const file of files) {
    if (!existsSync(file)) {
      throw new Error(`${file} is missing — the frozen dataset must be on disk to fill`);
    }
    const original = readFileSync(file, "utf8");
    for (const line of original.split("\n")) {
      if (line.length === 0) continue;
      const instance = JSON.parse(line) as Record<string, unknown> & { id: string };
      const canonical = canonicalInstanceJson(instance);
      const previous = seenIds.get(instance.id);
      if (previous !== undefined && previous !== canonical) {
        throw new Error(
          `${file}: instance ${instance.id} differs from the same id in another file of "${benchmarkId}" — refusing the fill: one instance cannot carry two datasets`,
        );
      }
      seenIds.set(instance.id, canonical);
    }
    const { text, changedCount } = applyDifficultyToInstancesText(original, records);
    touched.push({ path: file, text, filled: changedCount });
  }
  const drift = [...coveredIds].filter((id) => !seenIds.has(id));
  if (drift.length > 0) {
    throw new Error(
      `run ${runId} verified instance(s) no dataset file of "${benchmarkId}" contains (first: ${drift[0]}) — config drift, refusing the fill`,
    );
  }

  for (const entry of touched) {
    if (entry.filled === 0) continue;
    writeFileSync(entry.path, entry.text);
  }

  // Re-pin: the touched files' sha256 moves with their bytes; the calibration
  // provenance records which run derived the tiers (ADR-0003).
  const pinsPath = join(DATASETS_DIR, "pins.json");
  type MutableDatasetPin = {
    -readonly [K in keyof DatasetPin]: DatasetPin[K];
  } & { difficulty_calibration?: unknown };
  const pins = JSON.parse(readFileSync(pinsPath, "utf8")) as Omit<DatasetPins, "datasets"> & {
    datasets: MutableDatasetPin[];
  };
  for (const entry of pins.datasets) {
    const change = touched.find((t) => t.path === entry.path && t.filled > 0);
    if (change === undefined) continue;
    entry.sha256 = sha256Hex(change.text);
    entry.difficulty_calibration = {
      run_id: runId,
      calibrated_at: calibratedAt,
      model: manifest.configSnapshot.model,
      attempts_per_instance: attemptsPerInstance,
    };
  }
  writeFileSync(pinsPath, `${JSON.stringify(pins, null, 2)}\n`);

  // The summary is the run's finalization (required above), so its money block
  // is the spend the ticket reports (ADR-0006).
  const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as {
    money?: { totalSpendUsd?: number };
  };
  const spend =
    typeof summary.money?.totalSpendUsd === "number"
      ? `$${summary.money.totalSpendUsd.toFixed(6)} settled`
      : "(summary.json carries no money.totalSpendUsd)";
  const tiers = `${tierCounts.hard} hard / ${tierCounts.medium} medium / ${tierCounts.easy} easy`;
  // Distinct instances, not per-file lines: a shared instance fills in every
  // file that carries it and is one instance (the agentic pair).
  const instances = seenIds.size;
  const unfilled = instances - coveredIds.size;
  console.log(
    `✓ ${benchmarkId}: filled ${coveredIds.size} of ${instances} instance(s) from ${runId} — ${tiers}` +
      (unfilled > 0 ? `; ${unfilled} instance(s) the run never touched stay unfilled` : "") +
      `\n  spend: ${spend}\n  calibrated_at: ${calibratedAt} (${attemptsPerInstance} attempts/instance, ${manifest.configSnapshot.model})`,
  );
  for (const entry of touched) {
    console.log(`  ${entry.filled > 0 ? "✓" : "·"} ${entry.path}: ${entry.filled} filled`);
  }
}

async function main(): Promise<void> {
  if (DIFFICULTY_RUN_ID !== undefined) {
    fillDifficulty(DIFFICULTY_RUN_ID, valueFlag("--runs-dir") ?? DIFFICULTY_RUNS_DIR_DEFAULT);
    return;
  }
  mkdirSync(CACHE_DIR, { recursive: true });

  if (MODEL_SCOPE !== undefined) {
    // Scoped re-freeze: one model benchmark, everything else preserved as-is
    // (task pins, the other model pins and assets, agentic image status).
    if (MODEL_SCOPE !== "human_eval" && MODEL_SCOPE !== "ifeval") {
      throw new Error(
        `--model-benchmark ${MODEL_SCOPE}: only human_eval and ifeval have scoped freezes (gpqa_diamond and mmlu_pro are fetched from the HF mirror — re-run --model-only where it is reachable)`,
      );
    }
    const existing = loadPins();
    let scopedPin: ModelDatasetPin;
    if (MODEL_SCOPE === "ifeval") {
      console.log(`→ IFEval (${IFEVAL_REPO} @ ${IFEVAL_SHA.slice(0, 12)}, vendored — Apache-2.0)`);
      scopedPin = await buildIfEvalPin();
    } else {
      console.log(
        `→ HumanEval (${HUMAN_EVAL_REPO} @ ${HUMAN_EVAL_SHA.slice(0, 12)}, vendored — MIT)`,
      );
      scopedPin = await buildHumanEvalPin();
    }
    const modelDatasets = [
      ...existing.model_datasets.filter((pin) => pin.benchmark !== MODEL_SCOPE),
      scopedPin,
    ];
    const pinsFile: DatasetPins = {
      format_version: existing.format_version,
      generated_at: GENERATED_AT,
      fetch_script: existing.fetch_script,
      verifier_params: existing.verifier_params,
      datasets: existing.datasets,
      model_datasets: modelDatasets,
      model_assets: existing.model_assets,
      agentic_images: existing.agentic_images,
    };
    writeFileSync(join(DATASETS_DIR, "pins.json"), `${JSON.stringify(pinsFile, null, 2)}\n`);
    console.log(
      `\n✓ re-froze ${MODEL_SCOPE} (${scopedPin.instances} instances); ${modelDatasets.length} model dataset pins, ${existing.datasets.length} task pins preserved`,
    );
    return;
  }

  const model = await buildModelPins();
  let task: { datasets: readonly DatasetPin[]; agenticImages: DatasetPins["agentic_images"] };
  if (MODEL_ONLY) {
    const existing = loadPins();
    task = { datasets: existing.datasets, agenticImages: existing.agentic_images };
  } else {
    task = await buildTaskPins();
  }

  const pinsFile: DatasetPins = {
    format_version: 1,
    generated_at: GENERATED_AT,
    fetch_script: "scripts/fetch-datasets.ts",
    verifier_params: VERIFIER_PARAMS,
    datasets: task.datasets,
    model_datasets: model.datasets,
    model_assets: model.assets,
    agentic_images: task.agenticImages,
  };
  writeFileSync(join(DATASETS_DIR, "pins.json"), `${JSON.stringify(pinsFile, null, 2)}\n`);

  console.log(
    `\n✓ wrote ${task.datasets.length} task dataset files, ${model.datasets.length} model dataset files + datasets/pins.json`,
  );
}

await main();
