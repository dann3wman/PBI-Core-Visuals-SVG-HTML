const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..", "PBIP Project");
const extensions = new Set([".json", ".tmdl", ".dax", ".pbip", ".pbir", ".pbism"]);

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(fullPath, files);
    else if (extensions.has(path.extname(entry.name).toLowerCase())) files.push(fullPath);
  }
  return files;
}

let rewritten = 0;
for (const file of walk(root)) {
  const buffer = fs.readFileSync(file);
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    fs.writeFileSync(file, buffer.subarray(3));
    rewritten++;
  }
}

console.log(`Removed UTF-8 BOM from ${rewritten} file(s).`);
