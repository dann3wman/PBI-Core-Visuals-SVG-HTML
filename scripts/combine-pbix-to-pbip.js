const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const root = path.resolve(__dirname, "..");
const extractedRoot = path.join(root, ".tmp", "extracted");
const layoutRoot = path.join(root, ".tmp", "layouts");
const scriptsRoot = path.join(root, ".tmp", "scripts");
const exportedDataRoot = path.join(root, ".tmp", "exported-data", "Applied Filters");
const outputRoot = path.join(root, "PBIP Project");
const projectName = "PBI Core Visuals Combined";
const reportDir = path.join(outputRoot, `${projectName}.Report`);
const modelDir = path.join(outputRoot, `${projectName}.SemanticModel`);
const modelDataDir = path.join(modelDir, "Data");
const mergedModelRoot = path.join(root, ".tmp", "merged-model");
const mergedModelJson = path.join(mergedModelRoot, "database.json");

const sources = [
  "Applied Filters",
  "Slicers",
  "Chips & Donuts",
  "Chips (DAX UDF)",
  "Duration DAX UDF)",
  "Info Icon",
  "Matrix Gradient",
  "Report Hub",
  "Tornado Chart",
];

const sourcePrefixes = {
  "Applied Filters": "Applied Filters",
  Slicers: "Slicers",
  "Chips & Donuts": "Chips Donuts",
  "Chips (DAX UDF)": "Chips DAX UDF",
  "Duration DAX UDF)": "Duration DAX UDF",
  "Info Icon": "Info Icon",
  "Matrix Gradient": "Matrix Gradient",
  "Report Hub": "Report Hub",
  "Tornado Chart": "Tornado Chart",
};

const measureRenamesBySourceTable = {
  "Chips & Donuts": {
    Data: {
      CSS: "Chips Donuts CSS",
    },
  },
};

const selfContainedTables = new Set([
  "Customer",
  "Date",
  "Sales Territory",
  "Product",
  "Sales Order",
  "Sales",
  "Reseller",
  "Currency Rate",
  "Currency",
]);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function cleanPath(target) {
  const resolved = path.resolve(target);
  if (!resolved.startsWith(path.resolve(outputRoot)) && !resolved.startsWith(path.resolve(root, ".tmp"))) {
    throw new Error(`Refusing to delete outside workspace output: ${resolved}`);
  }
  if (fs.existsSync(resolved)) fs.rmSync(resolved, { recursive: true, force: true });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function copyRecursive(from, to) {
  if (!fs.existsSync(from)) return;
  const stat = fs.statSync(from);
  if (stat.isDirectory()) {
    ensureDir(to);
    for (const entry of fs.readdirSync(from)) copyRecursive(path.join(from, entry), path.join(to, entry));
  } else {
    ensureDir(path.dirname(to));
    fs.copyFileSync(from, to);
  }
}

function normalizedHash(value) {
  const clone = JSON.parse(JSON.stringify(value));
  delete clone.lineageTag;
  for (const column of clone.columns || []) delete column.lineageTag;
  for (const measure of clone.measures || []) delete measure.lineageTag;
  return crypto.createHash("sha256").update(JSON.stringify(clone)).digest("hex");
}

function replaceAll(text, replacements) {
  let result = text;
  for (const [from, to] of replacements) {
    if (from === to) continue;
    result = result.split(from).join(to);
  }
  return result;
}

function mIdentifier(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `#"${name.replace(/"/g, '""')}"`;
}

function mType(dataType) {
  switch ((dataType || "").toLowerCase()) {
    case "int64":
      return "Int64.Type";
    case "double":
    case "decimal":
      return "type number";
    case "datetime":
      return "type datetime";
    case "date":
      return "type date";
    case "boolean":
      return "type logical";
    case "string":
    default:
      return "type text";
  }
}

function fileCsvPartition(table) {
  if (!selfContainedTables.has(table.name)) return table;
  const csvPath = path.join(exportedDataRoot, `${table.name}.csv`);
  if (!fs.existsSync(csvPath)) return table;
  ensureDir(modelDataDir);
  const targetCsvPath = path.join(modelDataDir, `${table.name}.csv`);
  fs.copyFileSync(csvPath, targetCsvPath);
  const headers = (table.columns || []).map((column) => column.name);
  const columnDefs = headers.map((name) => `${mIdentifier(name)} = _t`).join(", ");
  const typePairs = headers
    .map((name) => {
      const column = (table.columns || []).find((candidate) => candidate.name === name);
      return `{"${name.replace(/"/g, '""')}", ${mType(column?.dataType)}}`;
    })
    .join(", ");
  const escapedPath = targetCsvPath.replace(/\\/g, "\\\\");
  const expression = [
    "let",
    `    Source = Csv.Document(File.Contents("${escapedPath}"), [Delimiter=",", Columns=${headers.length}, Encoding=65001, QuoteStyle=QuoteStyle.Csv]),`,
    `    #"Promoted Headers" = Table.PromoteHeaders(Source, [PromoteAllScalars=true]),`,
    `    #"Changed Type" = Table.TransformColumnTypes(#"Promoted Headers", {${typePairs}})`,
    "in",
    '    #"Changed Type"',
  ];
  const clone = JSON.parse(JSON.stringify(table));
  for (const partition of clone.partitions || []) {
    if (partition.mode === "import" && partition.source?.type === "m") {
      partition.source.expression = expression;
    }
  }
  return clone;
}

function walkStrings(value, replacements) {
  if (typeof value === "string") return replaceAll(value, replacements);
  if (Array.isArray(value)) return value.map((item) => walkStrings(item, replacements));
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) value[key] = walkStrings(value[key], replacements);
  }
  return value;
}

function renameTable(table, oldName, newName, replacements) {
  const clone = walkStrings(JSON.parse(JSON.stringify(table)), replacements);
  clone.name = newName;
  for (const partition of clone.partitions || []) {
    if (partition.name === oldName) partition.name = newName;
  }
  return clone;
}

function applyMeasureRenames(table, renames) {
  if (!renames || Object.keys(renames).length === 0) return table;
  const clone = JSON.parse(JSON.stringify(table));
  for (const measure of clone.measures || []) {
    if (renames[measure.name]) measure.name = renames[measure.name];
    if (measure.expression) {
      const lines = Array.isArray(measure.expression) ? measure.expression : [measure.expression];
      const updated = lines.map((line) => {
        let value = line;
        for (const [from, to] of Object.entries(renames)) {
          value = value.split(`[${from}]`).join(`[${to}]`);
        }
        return value;
      });
      measure.expression = Array.isArray(measure.expression) ? updated : updated[0];
    }
  }
  return clone;
}

function mergeResourcePackages(target, sourcePackages) {
  target.resourcePackages ||= [];
  for (const sourceWrapper of sourcePackages || []) {
    const source = sourceWrapper.resourcePackage;
    if (!source) continue;
    let targetWrapper = target.resourcePackages.find((wrapper) => {
      const pkg = wrapper.resourcePackage;
      return pkg && pkg.name === source.name && pkg.type === source.type;
    });
    if (!targetWrapper) {
      target.resourcePackages.push(JSON.parse(JSON.stringify(sourceWrapper)));
      continue;
    }
    const targetPkg = targetWrapper.resourcePackage;
    targetPkg.items ||= [];
    const seen = new Set(targetPkg.items.map((item) => `${item.type}|${item.name}|${item.path}`));
    for (const item of source.items || []) {
      const key = `${item.type}|${item.name}|${item.path}`;
      if (!seen.has(key)) {
        targetPkg.items.push(JSON.parse(JSON.stringify(item)));
        seen.add(key);
      }
    }
  }
}

function makeGuid() {
  return crypto.randomUUID();
}

function sourceKey(index) {
  return `s${String(index + 1).padStart(2, "0")}`;
}

function daxFunctionToTmdl(text) {
  const match = text.match(/((?:\s*\/\/\/[^\r\n]*(?:\r?\n))+)?\s*FUNCTION\s+([A-Za-z0-9_.']+)\s*=\s*([\s\S]*?)(?:\r?\n\s*EVALUATE\b|$)/i);
  if (!match) return null;
  const comments = (match[1] || "").trimEnd();
  const rawName = match[2].replace(/^'|'$/g, "");
  const body = match[3].trim();
  const quotedName = rawName.includes(".") || rawName.includes(" ") ? `'${rawName}'` : rawName;
  return `${comments}\nfunction ${quotedName} = \`\`\`\n${body}\n\`\`\``.trim();
}

function normalizeTmdlFunctionBlock(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*\/\/\//.test(line)) return line.replace(/^\s+/, "");
      if (/^\s*function\b/i.test(line)) return line.replace(/^\s+/, "");
      return line;
    })
    .join("\n")
    .trim();
}

cleanPath(reportDir);
cleanPath(modelDir);
cleanPath(path.join(outputRoot, `${projectName}.pbip`));
cleanPath(mergedModelRoot);
ensureDir(reportDir);
ensureDir(modelDir);
ensureDir(mergedModelRoot);

const tableByName = new Map();
const tableHashes = new Map();
const tableRenamesBySource = new Map();
let mergedDb = null;

for (const [index, source] of sources.entries()) {
  const db = readJson(path.join(extractedRoot, source, "Model", "database.json"));
  if (!mergedDb) {
    mergedDb = JSON.parse(JSON.stringify(db));
    mergedDb.name = projectName;
    mergedDb.compatibilityLevel = Math.max(mergedDb.compatibilityLevel || 0, 1702);
    mergedDb.model.tables = [];
    mergedDb.model.relationships = [];
    mergedDb.model.expressions = [];
    mergedDb.model.cultures = [];
    mergedDb.model.annotations = [
      { name: "PBI_Core_Visuals_Merge", value: "Combined from source PBIX files" },
    ];
  } else {
    mergedDb.compatibilityLevel = Math.max(mergedDb.compatibilityLevel || 0, db.compatibilityLevel || 0);
  }

  const renames = new Map();
  const replacements = [];
  for (const table of db.model.tables || []) {
    const measureRenames = measureRenamesBySourceTable[source]?.[table.name] || {};
    const preparedTable = fileCsvPartition(applyMeasureRenames(table, measureRenames));
    const hash = normalizedHash(preparedTable);
    if (!tableByName.has(preparedTable.name)) {
      tableByName.set(preparedTable.name, preparedTable);
      tableHashes.set(preparedTable.name, hash);
      mergedDb.model.tables.push(JSON.parse(JSON.stringify(preparedTable)));
      continue;
    }

    if (tableHashes.get(preparedTable.name) === hash) continue;

    const existing = tableByName.get(preparedTable.name);
    const existingMeasures = new Set((existing.measures || []).map((measure) => measure.name));
    const sourceMeasures = (preparedTable.measures || []).map((measure) => measure.name);
    const isSubset = sourceMeasures.length > 0 && sourceMeasures.every((measure) => existingMeasures.has(measure));
    if (isSubset) continue;

    const newName = `${sourcePrefixes[source]} ${preparedTable.name}`.trim();
    renames.set(preparedTable.name, newName);
    replacements.push([preparedTable.name, newName]);
    tableByName.set(newName, preparedTable);
    tableHashes.set(newName, hash);
    mergedDb.model.tables.push(renameTable(preparedTable, preparedTable.name, newName, replacements));
  }

  tableRenamesBySource.set(source, renames);

  const relationshipKeys = new Set(
    mergedDb.model.relationships.map((rel) =>
      [rel.fromTable, rel.fromColumn, rel.toTable, rel.toColumn].join("|")
    )
  );
  for (const relationship of db.model.relationships || []) {
    const rel = walkStrings(JSON.parse(JSON.stringify(relationship)), replacements);
    const key = [rel.fromTable, rel.fromColumn, rel.toTable, rel.toColumn].join("|");
    if (!relationshipKeys.has(key)) {
      relationshipKeys.add(key);
      mergedDb.model.relationships.push(rel);
    }
  }

  const expressionKeys = new Set(mergedDb.model.expressions.map((expr) => expr.name));
  for (const expression of db.model.expressions || []) {
    if (["SqlServerInstance", "SqlServerDatabase"].includes(expression.name)) continue;
    const expr = walkStrings(JSON.parse(JSON.stringify(expression)), replacements);
    if (!expressionKeys.has(expr.name)) {
      expressionKeys.add(expr.name);
      mergedDb.model.expressions.push(expr);
    }
  }

  copyRecursive(path.join(extractedRoot, source, "CustomVisuals"), path.join(reportDir, "CustomVisuals"));
  copyRecursive(path.join(extractedRoot, source, "StaticResources"), path.join(reportDir, "StaticResources"));
}

writeJson(mergedModelJson, mergedDb);

const combinedReport = readJson(path.join(layoutRoot, "Report Hub.json"));
combinedReport.id = 0;
combinedReport.sections = [];
combinedReport.publicCustomVisuals = [];
combinedReport.resourcePackages = [];
const customVisuals = new Set();

for (const [index, source] of sources.entries()) {
  const layout = readJson(path.join(layoutRoot, `${source}.json`));
  mergeResourcePackages(combinedReport, layout.resourcePackages);
  for (const visual of layout.publicCustomVisuals || []) customVisuals.add(visual);

  const replacements = [...tableRenamesBySource.get(source).entries()];
  const pageMap = new Map();
  for (const section of layout.sections || []) {
    pageMap.set(section.name, `${sourceKey(index)}_${section.name}`);
  }
  for (const [from, to] of pageMap.entries()) replacements.push([from, to]);

  for (const section of layout.sections || []) {
    const mergedSection = walkStrings(JSON.parse(JSON.stringify(section)), replacements);
    mergedSection.name = pageMap.get(section.name);
    mergedSection.ordinal = combinedReport.sections.length;
    mergedSection.displayName = `${sourcePrefixes[source]} - ${section.displayName || section.name}`;
    combinedReport.sections.push(mergedSection);
  }
}

combinedReport.publicCustomVisuals = [...customVisuals].sort();
const config = JSON.parse(combinedReport.config);
config.activeSectionIndex = 0;
combinedReport.config = JSON.stringify(config);

writeJson(path.join(reportDir, "report.json"), combinedReport);

writeJson(path.join(outputRoot, `${projectName}.pbip`), {
  version: "1.0",
  artifacts: [{ report: { path: `${projectName}.Report` } }],
  settings: { enableAutoRecovery: true },
});

writeJson(path.join(reportDir, "definition.pbir"), {
  $schema: "https://developer.microsoft.com/json-schemas/fabric/item/report/definitionProperties/2.0.0/schema.json",
  version: "4.0",
  datasetReference: { byPath: { path: `../${projectName}.SemanticModel` } },
});

writeJson(path.join(reportDir, ".platform"), {
  $schema: "https://developer.microsoft.com/json-schemas/fabric/gitIntegration/platformProperties/2.0.0/schema.json",
  metadata: { type: "Report", displayName: projectName },
  config: { version: "2.0", logicalId: makeGuid() },
});

writeJson(path.join(modelDir, "definition.pbism"), {
  $schema: "https://developer.microsoft.com/json-schemas/fabric/item/semanticModel/definitionProperties/1.0.0/schema.json",
  version: "4.0",
  settings: {},
});

writeJson(path.join(modelDir, ".platform"), {
  $schema: "https://developer.microsoft.com/json-schemas/fabric/gitIntegration/platformProperties/2.0.0/schema.json",
  metadata: { type: "SemanticModel", displayName: projectName },
  config: { version: "2.0", logicalId: makeGuid() },
});

const tmdlScriptDir = path.join(modelDir, "TMDLScripts");
const daxQueryDir = path.join(modelDir, "DAXQueries");
const tmdlTabs = [];
const daxTabs = [];
for (const source of sources) {
  const sourceScriptDir = path.join(scriptsRoot, source);
  if (!fs.existsSync(sourceScriptDir)) continue;
  const renames = [...tableRenamesBySource.get(source).entries()];
  const daxSource = path.join(sourceScriptDir, "DAXQueries");
  if (fs.existsSync(daxSource)) {
    for (const file of fs.readdirSync(daxSource).filter((name) => name.endsWith(".dax"))) {
      const tabName = `${sourcePrefixes[source]} - ${file.replace(/\.dax$/i, "")}`;
      const text = walkStrings(fs.readFileSync(path.join(daxSource, file), "utf8"), renames);
      fs.mkdirSync(daxQueryDir, { recursive: true });
      fs.writeFileSync(path.join(daxQueryDir, `${tabName}.dax`), text, "utf8");
      daxTabs.push(tabName);
    }
  }
  const tmdlSource = path.join(sourceScriptDir, "TMDLScripts");
  if (fs.existsSync(tmdlSource)) {
    for (const file of fs.readdirSync(tmdlSource).filter((name) => name.endsWith(".tmdl"))) {
      const tabName = `${sourcePrefixes[source]} - ${file.replace(/\.tmdl$/i, "")}`;
      const text = walkStrings(fs.readFileSync(path.join(tmdlSource, file), "utf8"), renames);
      fs.mkdirSync(tmdlScriptDir, { recursive: true });
      fs.writeFileSync(path.join(tmdlScriptDir, `${tabName}.tmdl`), text, "utf8");
      tmdlTabs.push(tabName);
    }
  }
}

if (daxTabs.length) {
  writeJson(path.join(modelDir, ".pbi", "daxQueries.json"), {
    version: "1.0.0",
    tabOrder: daxTabs,
    defaultTab: daxTabs[0],
  });
}
if (tmdlTabs.length) {
  writeJson(path.join(modelDir, ".pbi", "tmdlScripts.json"), {
    version: "1.0.0",
    tabOrder: tmdlTabs,
    defaultTab: tmdlTabs[0],
  });
}

const functionBlocks = [];
const durationFunctionScript = path.join(scriptsRoot, "Duration DAX UDF)", "TMDLScripts", "Script 1.tmdl");
if (fs.existsSync(durationFunctionScript)) {
  functionBlocks.push(
    normalizeTmdlFunctionBlock(
      fs.readFileSync(durationFunctionScript, "utf8").replace(/^\s*createOrReplace\s*/i, "")
    )
  );
}
for (const [source, query] of [
  ["Chips (DAX UDF)", "Query 2.dax"],
  ["Tornado Chart", "Query 3.dax"],
]) {
  const file = path.join(scriptsRoot, source, "DAXQueries", query);
  if (!fs.existsSync(file)) continue;
  const block = daxFunctionToTmdl(fs.readFileSync(file, "utf8"));
  if (block) functionBlocks.push(normalizeTmdlFunctionBlock(block));
}
if (functionBlocks.length) {
  fs.writeFileSync(path.join(mergedModelRoot, "functions.tmdl"), `${functionBlocks.join("\n\n")}\n`, "utf8");
}

console.log(JSON.stringify({
  project: path.relative(root, path.join(outputRoot, `${projectName}.pbip`)),
  pages: combinedReport.sections.length,
  tables: mergedDb.model.tables.length,
  relationships: mergedDb.model.relationships.length,
  daxTabs: daxTabs.length,
  tmdlTabs: tmdlTabs.length,
  functions: functionBlocks.length,
}, null, 2));
