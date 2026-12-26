import { describe, expect, test } from "bun:test";
import { approvalResponse, codexThreadConfig, codexThreadStartParams, dynamicToolResponse, execpolicyAmendment } from "./task";
import { codexProviderConfig } from "./app-server";
import { prepareDelivery } from "./delivery";
import { mkdtemp, readFile, writeFile, rm, mkdir, realpath, symlink } from "node:fs/promises";
import { strToU8, zipSync } from "fflate";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("文件验收核对指定路径、表头和数据行，忽略历史产物", async () => {
  const root = await mkdtemp(join(tmpdir(), "loop-report-"));
  try {
    await mkdir(join(root,"报表"));
    const path = join(root,"报表","销量.csv");
    await writeFile(path,"标题,销量\na,1\nb,2");
    const delivery = await prepareDelivery(root,"task","修改销量 CSV",[
      {path:"报表/销量.csv", fields:["标题","销量"], minRows:2},
    ]);
    await expect(delivery.verify()).rejects.toThrow("本次");
    await writeFile(path,"");
    await expect(delivery.verify()).rejects.toThrow("为空");
    await writeFile(path,"标题,库存\na,1\n销量,2");
    await expect(delivery.verify()).rejects.toThrow("销量");
    await writeFile(path,'标题,销量\n"一个\n标题",1');
    await expect(delivery.verify()).rejects.toThrow("行数");
    await writeFile(path,"标题,销量\na,10\nb,20");
    expect(await delivery.verify()).toEqual([await realpath(path)]);
    await expect(prepareDelivery(root,"task","生成文件",[{path:"../out.csv"}])).rejects.toThrow("工作区");
    expect(await (await prepareDelivery(root,"q","查阅 Excel 并说明结论")).verify()).toEqual([]);
    expect(await (await prepareDelivery(root,"formula","输出 Excel 公式")).verify()).toEqual([]);
    for (const goal of ["生成销量表格", "修改 README.md", "生成 report.md", "将表格整理成 Excel", "生成 CSV 并保存到当前目录", "生成 Excel，输出到桌面", "做个 Excel"]) {
      await expect((await prepareDelivery(root,"absent",goal)).verify()).rejects.toThrow();
    }
    const modify = await prepareDelivery(root,"edit","修改 README.md");
    await writeFile(join(root,"README.md"),"完成");
    expect(await modify.verify()).toEqual([await realpath(join(root,"README.md"))]);
    const convert = await prepareDelivery(root,"convert","把 Excel 转成 CSV");
    await mkdir(join(root,"交付-convert"));
    await writeFile(join(root,"交付-convert","output.csv"),"姓名,城市\n甲,杭州");
    expect(await convert.verify()).toHaveLength(1);
    const source = "1. 营地 · 甲 · 100\n2. 咖啡 · 乙 · 2万";
    const table = await prepareDelivery(root,"rows","把采集的标题、作者和点赞数整理成 CSV",[
      {path:"结果.csv",sourceTaskId:"phone-1"},
    ], {"phone-1":source});
    expect(table.instructions).not.toContain("营地");
    await mkdir(join(root,"交付-rows"));
    const csv = join(root,"交付-rows","结果.csv");
    await writeFile(csv,"标题,作者,点赞数\n营地,甲,100\n咖啡,乙,2");
    await expect(table.verify()).rejects.toThrow("第 2 条");
    await writeFile(csv,"作者,标题,点赞数\n甲,营地,100\n乙,咖啡,2万");
    expect(await table.verify()).toHaveLength(1);
    await writeFile(csv,"标题,作者,点赞数\nLOOP_R1C1,LOOP_R1C2,LOOP_R1C3\nLOOP_R2C1,LOOP_R2C2,LOOP_R2C3");
    expect(await table.verify()).toHaveLength(1);
    expect(await readFile(csv,"utf8")).toContain("营地");
    await symlink(tmpdir(),join(root,"outside"),"junction");
    await expect(prepareDelivery(root,"escape","生成文件",[{path:"outside/missing.csv"}])).rejects.toThrow();
    await expect(prepareDelivery(root,"bad","生成 CSV",[{path:"a.csv",sourceTaskId:"missing"}],{})).rejects.toThrow("来源");
    const localSheet = await prepareDelivery(root,"local","导出 Excel",[{path:"./local.xlsx",sourceTaskId:"p"}],{
      p:"1. 山 & 水 · 甲 · 2万\n2. =1+1 · 乙 · 3",
    });
    const sheet = join(root,"local.xlsx");
    // openpyxl represents non-ASCII inline strings using XML character references.
    const rows = [["&#26631;&#39064;","&#x4F5C;&#x8005;","点赞数"],["LOOP_R1C1","LOOP_R1C2","LOOP_R1C3"],["LOOP_R2C1","LOOP_R2C2","LOOP_R2C3"]];
    const body = rows.map(row => "<row>" + row.map(v => '<c t="inlineStr"><is><t>' + v + '</t></is></c>').join("") + "</row>").join("");
    await writeFile(sheet,zipSync({
      "[Content_Types].xml":strToU8("<Types/>"),
      "xl/workbook.xml":strToU8('<workbook><sheets><sheet name="数据"/></sheets></workbook>'),
      "xl/worksheets/sheet1.xml":strToU8("<worksheet><sheetData>"+body+"</sheetData></worksheet>"),
    }));
    expect(await localSheet.verify()).toEqual([await realpath(sheet)]);
    expect(await localSheet.verify()).toHaveLength(1);
    expect(localSheet.instructions).not.toContain("=1+1");
    const excel = await prepareDelivery(root,"xlsx","生成 Excel 表格");
    await mkdir(join(root,"交付-xlsx"));
    await writeFile(join(root,"交付-xlsx","result.xlsx"),"pretend");
    await expect(excel.verify()).rejects.toThrow();
    const workbook = await prepareDelivery(root,"book","生成 Excel 表格", [
      {path:"销量.xlsx",fields:["标题","销量"],minRows:1},
    ]);
    const book = join(root,"交付-book","销量.xlsx");
    await mkdir(join(root,"交付-book"));
    await writeFile(book,zipSync({
      "[Content_Types].xml":strToU8("<Types/>"),
      "xl/workbook.xml":strToU8('<workbook><sheets><sheet name="数据"/></sheets></workbook>'),
      "xl/sharedStrings.xml":strToU8('<sst><si><t xml:space="preserve">&#26631;&#39064;</t></si></sst>'),
      "xl/worksheets/sheet1.xml":strToU8('<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>销量</t></is></c></row><row><c><v>1</v></c><c><v>2</v></c></row></sheetData></worksheet>'),
    }));
    expect(await workbook.verify()).toEqual([await realpath(book)]);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test("核验 Word 和 PowerPoint 的实际正文时解码 XML 字符，保留分段书写的字段", async () => {
  const root = await mkdtemp(join(tmpdir(), "loop-content-"));
  try {
    for (const ext of ["docx", "pptx"]) {
      const file = "./report." + ext;
      const delivery = await prepareDelivery(root, ext, "制作报告", [{path:file,fields:["标题 <说明> & 核验"]}]);
      const body = '<w:r><w:t>&#26631;&#x9898; </w:t></w:r><w:r><w:t>&lt;说明&gt; &amp; 核验</w:t></w:r>';
      const parts: Record<string,Uint8Array> = ext === "docx" ? {
        "word/document.xml":strToU8("<w:document><w:body><w:p>"+body+"</w:p></w:body></w:document>"),
      } : {
        "ppt/presentation.xml":strToU8('<p:presentation><p:sldIdLst><p:sldId id="256"/></p:sldIdLst></p:presentation>'),
        "ppt/slides/slide1.xml":strToU8("<p:sld><a:p>" + body.replaceAll("w:","a:") + "</a:p></p:sld>"),
      };
      await writeFile(join(root,file),zipSync({"[Content_Types].xml":strToU8("<Types/>"),...parts}));
      expect(await delivery.verify()).toHaveLength(1);
    }
  } finally { await rm(root,{recursive:true,force:true}); }
});

describe("Codex approval mapping", () => {
  test("command approval maps Loop decisions", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "once" }, {})).toEqual({ decision: "accept" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "thread" }, {})).toEqual({ decision: "acceptForSession" });
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "deny" }, {})).toEqual({ decision: "decline" });
  });
  test("always uses Codex's exec-policy amendment from availableDecisions array", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, {
      availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["osascript", "-e"] } }, "decline"],
    })).toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["osascript", "-e"] } } });
  });
  test("always reads the top-level proposedExecpolicyAmendment", () => {
    expect(execpolicyAmendment({ proposedExecpolicyAmendment: ["python3"] })).toEqual(["python3"]);
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, { proposedExecpolicyAmendment: ["python3"] }))
      .toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["python3"] } } });
  });
  test("always accepts the older object-shaped availableDecisions", () => {
    expect(execpolicyAmendment({ availableDecisions: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["curl"] } } })).toEqual(["curl"]);
  });
  test("always falls back to a session approval when no amendment is offered", () => {
    expect(approvalResponse("item/commandExecution/requestApproval", { decision: "always" }, {})).toEqual({ decision: "acceptForSession" });
  });
  test("file changes never get an execpolicy amendment", () => {
    expect(approvalResponse("item/fileChange/requestApproval", { decision: "always" }, {
      availableDecisions: [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["x"] } }],
    })).toEqual({ decision: "acceptForSession" });
  });
  test("permission approval returns a valid profile", () => {
    expect(approvalResponse("item/permissions/requestApproval", { decision: "once" }, { permissions: { network: null, fileSystem: null } })).toMatchObject({ scope: "turn", permissions: { network: null, fileSystem: null } });
    expect(approvalResponse("item/permissions/requestApproval", { decision: "deny" }, { permissions: { network: null, fileSystem: null } })).toMatchObject({ scope: "turn", permissions: { network: null, fileSystem: null } });
  });
  test("thread config selects the Loop provider explicitly", () => {
    const cfg = codexProviderConfig({ id: "loop", model: "gpt-6-astra", baseUrl: "https://api.example.com/v1", apiKey: "secret", contextWindow: 100000 });
    expect(codexThreadConfig(cfg, true)).toMatchObject({ model_provider: "loop_loop", model_context_window: 100000, web_search: "disabled", network_access: true });
    expect(codexThreadConfig(cfg, true).model_providers.loop_loop.env_key).toBe("LOOP_CODEX_KEY");
  });
  test("thread start registers read-only web tools unless web research is off", () => {
    const cfg = codexProviderConfig({ id: "loop", model: "gpt-6-astra", baseUrl: "https://api.example.com/v1", apiKey: "secret" });
    const on = codexThreadStartParams({ model: "m", workdir: "/tmp/w", network: false }, cfg) as any;
    expect(on.dynamicTools.map((t: any) => t.name)).toEqual(["web_search", "fetch_page"]);
    expect(on.developerInstructions).toContain("web_search");
    const off = codexThreadStartParams({ model: "m", workdir: "/tmp/w", network: false, webResearch: false }, cfg) as any;
    expect(off.dynamicTools).toBeUndefined();
  });
  test("dynamic tool calls return inputText content items", async () => {
    expect(await dynamicToolResponse("unknown_tool", {})).toMatchObject({ success: false });
    expect(await dynamicToolResponse("fetch_page", { url: "" })).toMatchObject({ success: false });
  });
});
