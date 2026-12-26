import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath, readFile, writeFile, rename, unlink, open } from "node:fs/promises";
import { resolveIn } from "../local/paths";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { unzipSync, strFromU8, strToU8, zipSync } from "fflate";
import { parse } from "csv-parse/sync";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";

export const deliverySchema = z
  .array(
    z.object({
      path: z.string().trim().min(1).describe("工作区内的文件名，或用户指定的工作区相对路径"),
      fields: z.array(z.string().trim().min(1)).optional().describe("用户指定的必要列名或章节"),
      minRows: z.number().int().positive().optional().describe("表格最少数据行数，表头另计"),
      sourceTaskId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("从手机清单导出标题、作者、点赞数时填写已完成的手机任务 ID，逐行核对首见顺序与单位"),
    }),
  )
  .min(1)
  .max(24)
  .describe("需要创建或修改文件时列出最终交付物。纯文字回答、只读查询和视频不填");
type Requirement = z.infer<typeof deliverySchema>[number] & { sourceRows?: string[][] };

function sourceRows(text?: string) {
  if (typeof text !== "string" || !text.trim()) throw Error("找不到已核实的手机来源");
  const rows = text.trim().split(/\r?\n/);
  return rows.map((line, index) => {
    const match = /^(\d+)[.、）)]\s*(.+)$/.exec(line.trim());
    if (!match || Number(match[1]) !== index + 1) throw Error("手机来源缺少有序清单");
    const sep = match[2].includes(" · ") ? " · " : "｜";
    const columns = match[2].split(sep).map((s) => s.trim());
    const likes = columns.pop();
    const author = columns.pop();
    if (!columns.join(sep).trim() || !author || !likes || !/^\d+(?:\.\d+)?[万亿wW]?\+?$/.test(likes))
      throw Error("手机来源缺少标题、作者或点赞数");
    return [columns.join(sep), author, likes];
  });
}

export async function deliveredFiles(dir: string): Promise<string[]> {
  try {
    if (!(await lstat(dir)).isDirectory()) return [];
    return (await readdir(dir, { withFileTypes: true }))
      .filter((file) => file.isFile() && !file.name.startsWith("."))
      .map((file) => join(dir, file.name));
  } catch {
    return [];
  }
}

// Older callers only provide the goal. Never follow a path from the final model answer.
function inferDelivery(goal: string) {
  const formats = new Set<string>();
  const requirements: Requirement[] = [];
  for (const clause of goal.split(/[。！？；\n]/)) {
    // The source in “读取 Excel 导出 PDF” is not a deliverable.
    const actions = [
      ...clause.matchAll(
        /生成|制作|做[一个份]|导出|另存|保存|写入|修改|编辑|新建|创建|输出|交付|整理成|转(?:换)?[为成]|\b(?:create|export|save|generate|write|update|edit|convert to)\b/gi,
      ),
    ];
    const action = actions.findLast(m => !/^(?:保存|输出|另存)$/.test(m[0]) || !/^\s*(?:到|在|至)[^.。]*$/.test(clause.slice(m.index + m[0].length)));
    if (!action || /(?:无需|不要|不必|不用|不需要|不|do not|don't)(?:再)?\s*$/i.test(clause.slice(0, action.index)))
      continue;
    const output = clause.slice(action.index! + action[0].length).trim();
    if (/^(?:一个|一条)?\s*(?:excel|xlsx)\s*(?:的)?(?:公式|函数|用法|教程|步骤|示例代码)/i.test(output)) continue;
    const file = output.match(
      /^(?:为|到|名为)?\s*[“「"']?([\w.\-\/\p{Script=Han}]+\.[a-z][\w]{0,7})(?=$|[”」"'\s，,、])/iu,
    )?.[1];
    if (file && !file.startsWith(".")) {
      const existing = /修改|编辑|写入|update|edit/i.test(action[0]);
      requirements.push({ path: existing && !isAbsolute(file) ? "./" + file : file });
      continue;
    }
    if (/excel|xlsx/i.test(output)) formats.add("xlsx");
    if (/csv/i.test(output)) formats.add("csv");
    if (/\bword\b|docx/i.test(output)) formats.add("docx");
    if (/pptx?|powerpoint/i.test(output)) formats.add("pptx");
    if (/pdf/i.test(output)) formats.add("pdf");
    if (/表格/.test(output) && !/excel|xlsx|csv|pdf|word|docx/i.test(output)) formats.add("sheet");
    if (/文件(?!夹)/.test(output)) formats.add("file");
  }
  return { formats, requirements };
}

export function requiresDelivery(goal: string) {
  const { formats, requirements } = inferDelivery(goal);
  return formats.size > 0 || requirements.length > 0;
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

async function stamp(root: string, file: string) {
  if (!inside(root, file)) throw Error("交付路径超出工作区");
  resolveIn([root], file);
  try {
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || !inside(root, await realpath(file))) throw Error("交付目标必须为工作区内的普通文件");
    return { version: [stat.dev, stat.ino, stat.mtimeNs, stat.size].join("/"), size: Number(stat.size) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

const tableFields = ["标题", "作者", "点赞数"];
const csvLiteral = (value: string) => (/^[=+@\-＝＋＠－]/u.test(value) ? "'" + value : value);

function verifyRows(data: string[][], requirement?: Requirement, csv = false) {
  const [header, ...rows] = data.filter((row) => row.some((value) => value.trim()));
  if (!header) throw Error("表格为空");
  const names = header.map((field) => field.trim());
  const missing = requirement?.fields?.filter((field) => !names.includes(field));
  if (missing?.length) throw Error("缺少必要列：" + missing.join("、"));
  if (requirement?.minRows && rows.length < requirement.minRows) throw Error("表格数据行数不足");
  if (requirement?.sourceRows) {
    const columns = tableFields.map((key) => names.indexOf(key));
    if (columns.includes(-1)) throw Error("需要标题、作者、点赞数三列");
    if (rows.length !== requirement.sourceRows.length) throw Error("行数与手机来源不一致");
    for (const [index, expected] of requirement.sourceRows.entries()) {
      if (columns.some((column, i) => rows[index][column]?.trim() !== (csv ? csvLiteral(expected[i]) : expected[i]))) {
        throw Error("第 " + (index + 1) + " 条记录与手机来源不一致");
      }
    }
  }
}

function officeContent(data: Uint8Array, format: string, requirement?: Requirement) {
  const xml =
    format === "xlsx"
      ? /^xl\/(workbook|sharedStrings|worksheets\/sheet\d+)\.xml$/
      : format === "docx"
        ? /^word\/document\.xml$/
        : /^ppt\/(presentation|slides\/slide\d+)\.xml$/;
  let bytes = 0;
  const files = unzipSync(data, {
    filter: (entry) => {
      if (!xml.test(entry.name) && entry.name !== "[Content_Types].xml") return false;
      bytes += entry.originalSize;
      if (bytes > 64 * 1024 * 1024) throw Error("文件内容过大，无法核验");
      return true;
    },
  });
  const main = { xlsx: "xl/workbook.xml", docx: "word/document.xml", pptx: "ppt/presentation.xml" }[format]!;
  if (!files[main]?.length || !files["[Content_Types].xml"]?.length) throw Error("文档缺少必要结构");
  const parts = Object.keys(files).filter((name) =>
    format === "docx" ? name === main : name.includes(format === "xlsx" ? "/worksheets/" : "/slides/"),
  );
  if (!parts.length) throw Error("文档没有可读取的页面");
  const bodyText: string[] = [];
  const parser = new XMLParser({
    removeNSPrefix: true,
    ignoreAttributes: ["space", "xml:space"],
    parseTagValue: false,
    trimValues: false,
    // Decode decimal and hexadecimal XML references emitted by Office writers.
    htmlEntities: true,
    tagValueProcessor(name, value) {
      if (format !== "xlsx" && name === "t") bodyText.push(value);
      return value;
    },
    isArray: (name) => ["row", "c", "si", "r"].includes(name),
  });
  function readPart(name: string) {
    const source = strFromU8(files[name]);
    if (/<!DOCTYPE/i.test(source) || XMLValidator.validate(source) !== true) throw Error("文档结构无效");
    return parser.parse(source);
  }
  readPart("[Content_Types].xml");
  const document = readPart(main);
  if (format === "xlsx") {
    if (!document.workbook?.sheets?.sheet) throw Error("缺少工作表");
    type RichText = { t?: string; r?: { t: string }[] };
    const text = (item?: RichText) => item?.t ?? item?.r?.map((run) => run.t).join("") ?? "";
    const shared: RichText[] = files["xl/sharedStrings.xml"] ? (readPart("xl/sharedStrings.xml").sst?.si ?? []) : [];
    type Cell = { "@_t"?: string; "@_r"?: string; v?: string; is?: RichText; f?: string };
    let mismatch: unknown;
    for (const part of parts) {
      const sheet = readPart(part).worksheet;
      const rows: { c?: Cell[] }[] = sheet?.sheetData?.row ?? [];
      const values = rows.map((row) => {
        const cells: string[] = [];
        for (const cell of row.c ?? []) {
          const letters = cell["@_r"]?.match(/^[A-Z]{1,3}/)?.[0];
          const index = letters ? [...letters].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0) - 1 : cells.length;
          cells[index] =
            cell["@_t"] === "s" ? String(text(shared[Number(cell.v)])) : String(cell.v ?? cell.f ?? text(cell.is));
        }
        return cells;
      });
      try {
        verifyRows(values, requirement);
        return;
      } catch (error) {
        mismatch = error;
      }
    }
    throw mismatch;
  }
  if (format === "docx" ? !document.document?.body : !document.presentation) throw Error("文档主体无效");
  if (format === "pptx") {
    bodyText.length = 0;
    for (const slide of parts) {
      readPart(slide);
      bodyText.push("\n");
    }
  }
  const content = bodyText.join("");
  if (!content.trim() && !parts.some((name) => /<(?:\w+:)?(?:drawing|pic)\b/.test(strFromU8(files[name]))))
    throw Error("文档没有正文");
  verifyText(content, requirement);
}

const maxBytes = 64 * 1024 * 1024;
const placeholder = (row: number, col: number) => "LOOP_R" + (row + 1) + "C" + (col + 1);

/** The remote template contains only opaque cell references. Validate the completed copy before replacing it. */
async function fillTemplate(root: string, file: string, version: string, requirement: Requirement) {
  const source = requirement.sourceRows!;
  const values = new Map<string, string>();
  source.forEach((row, r) => row.forEach((value, c) => values.set(placeholder(r, c), value)));
  const input = await readFile(file);
  let output: Uint8Array;
  let changed = false;
  if (/\.xlsx$/i.test(file)) {
    let bytes = 0;
    const parts = unzipSync(input, {
      filter(entry) {
        bytes += entry.originalSize;
        if (bytes > maxBytes) throw Error("文件内容过大，无法核验");
        return true;
      },
    });
    for (const name of Object.keys(parts)) {
      if (!/^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/.test(name)) continue;
      const xml = strFromU8(parts[name]).replace(/(<(?:\w+:)?t\b[^>]*>)(LOOP_R\d+C\d+)(?=<\/)/g, (match, tag, key) => {
        const value = values.get(key);
        if (value === undefined) return match;
        changed = true;
        return tag + value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      });
      parts[name] = strToU8(xml);
    }
    if (!changed) return;
    output = zipSync(parts);
    officeContent(output, "xlsx", requirement);
  } else {
    const delimiter = /\.tsv$/i.test(file) ? "\t" : ",";
    const rows: string[][] = parse(input, { delimiter, bom: true, skip_empty_lines: true });
    const filled = rows.map((row) =>
      row.map((cell) => {
        const value = values.get(cell);
        if (value === undefined) return cell;
        changed = true;
        return csvLiteral(value);
      }),
    );
    if (!changed) return;
    verifyRows(filled, requirement, true);
    const quote = (cell: string) => '"' + cell.replaceAll('"', '""') + '"';
    output = strToU8("\ufeff" + filled.map((row) => row.map(quote).join(delimiter)).join("\r\n"));
  }
  if ((await stamp(root, file))?.version !== version) throw Error("交付文件已变更，请重新核对");
  const temporary = file + "." + randomUUID();
  try {
    await writeFile(temporary, output, { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function verifyContent(file: string, size: number, requirement?: Requirement) {
  const ext = extname(file).slice(1).toLowerCase();
  if (!size) throw Error("文件为空");
  if (
    !/^(xlsx|docx|pptx|pdf|txt|md|csv|tsv|json|html)$/.test(ext) &&
    !requirement?.fields?.length &&
    !requirement?.minRows
  )
    return;
  if (ext === "pdf") {
    const pdf = await open(file, "r");
    try {
      const head = await pdf.read(Buffer.alloc(5), 0, 5, 0);
      const tail = await pdf.read(Buffer.alloc(1024), 0, 1024, Math.max(0, size - 1024));
      if (head.buffer.toString() !== "%PDF-" || !tail.buffer.includes("%%EOF")) throw Error("PDF 格式无效");
    } finally {
      await pdf.close();
    }
    if (requirement?.fields?.length || requirement?.minRows) throw Error("PDF 内容条件需另行核对");
    return;
  }
  if (size > maxBytes) throw Error("文件过大，无法核验");
  const data = await readFile(file);
  if (["xlsx", "docx", "pptx"].includes(ext)) return officeContent(data, ext, requirement);
  const content = new TextDecoder("utf8", { fatal: true }).decode(data);
  if (ext === "json") JSON.parse(content);
  if (ext === "csv" || ext === "tsv") {
    const rows = parse(content, { delimiter: ext === "tsv" ? "\t" : ",", skip_empty_lines: true });
    return verifyRows(rows, requirement, true);
  }
  if (!content.trim()) throw Error("文件没有可核对的内容");
  verifyText(content, requirement);
}

function verifyText(content: string, requirement?: Requirement) {
  const missing = requirement?.fields?.filter((field) => !content.includes(field));
  if (missing?.length) throw Error("缺少必要字段或章节：" + missing.join("、"));
  if (requirement?.minRows) throw Error("请使用表格格式核对行数");
}

export async function prepareDelivery(
  workdir: string,
  taskId: string,
  goal: string,
  expected?: unknown,
  sources: Record<string, string> = {},
) {
  const root = await realpath(workdir);
  const dir = join(root, "交付-" + taskId);
  if (!inside(root, dir)) throw Error("交付目录超出工作区");
  const { requirements, formats } =
    expected == null ? inferDelivery(goal) : { requirements: deliverySchema.parse(expected), formats: [] };
  const targets = new Map<string, Requirement>();
  for (const item of requirements) {
    const file = resolve(basename(item.path) === item.path ? dir : root, item.path);
    if (targets.has(file)) throw Error("交付文件路径重复");
    if (item.sourceTaskId) {
      if (!/\.(csv|tsv|xlsx)$/i.test(file)) throw Error("手机清单需要使用表格格式");
      targets.set(file, { ...item, sourceRows: sourceRows(sources[item.sourceTaskId]) });
    } else targets.set(file, item);
  }
  const before = new Map<string, string>();
  for (const file of new Set([...targets.keys(), ...(await deliveredFiles(dir))])) {
    const stat = await stamp(root, file);
    if (stat) before.set(file, stat.version);
  }
  const templates = [...targets].map(([path, { sourceRows, fields, minRows }]) => ({
    fields,
    minRows,
    path,
    ...(sourceRows
      ? { header: tableFields, rows: sourceRows.map((row, r) => row.map((_, c) => placeholder(r, c))) }
      : {}),
  }));
  const sourceTasks = [...new Set(requirements.flatMap((item) => (item.sourceTaskId ? [item.sourceTaskId] : [])))];
  const instructions = targets.size
    ? "请逐项交付文件并核对内容。若给出 header 和 rows，按原顺序逐格写入这些字符串，禁止使用公式。LOOP 在本机填入实际值。路径及验收条件为 " +
      JSON.stringify(templates)
    : "若需要生成文件且用户未指定位置，把最终交付文件直接放在新目录「" + dir + "」内，过程文件留在外面。";
  return {
    instructions,
    sourceTasks,
    explicit: expected != null,
    async verify() {
      const files: string[] = [];
      for (const file of new Set([...targets.keys(), ...(await deliveredFiles(dir))])) {
        const stat = await stamp(root, file);
        if (!stat || before.get(file) === stat.version) {
          if (targets.has(file)) throw Error("未找到本次生成或更新的文件：" + basename(file));
          continue;
        }
        const requirement = targets.get(file);
        if (requirement?.sourceRows && stat.size && stat.size <= maxBytes) {
          await fillTemplate(root, file, stat.version, requirement);
        }
        const current = requirement?.sourceRows ? await stamp(root, file) : stat;
        if (!current) throw Error("交付文件已被移走");
        await verifyContent(file, current.size, requirement);
        files.push(file);
      }
      for (const format of formats) {
        const matches = (path: string) =>
          format === "file" ||
          (format === "sheet" ? /\.(xlsx|csv|tsv)$/i.test(path) : extname(path).toLowerCase() === "." + format);
        if (!files.some(matches)) throw Error("未找到符合本次要求的交付文件（" + format + "）");
      }
      return files;
    },
  };
}
