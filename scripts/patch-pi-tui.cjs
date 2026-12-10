const fs = require("node:fs");
const path = require("node:path");

const nodeModules = process.argv[2];
const agentDist = path.join(nodeModules, "@earendil-works/pi-coding-agent/dist");
const tuiDist = path.join(nodeModules, "@earendil-works/pi-tui/dist");
const bundleChunks = path.join(agentDist, "bundle/chunks");
const patches = new Map();

function patch(file, name, original, replacement, previous = []) {
  const source = patches.get(file) ?? fs.readFileSync(file, "utf8");
  if (source.includes(replacement)) return;
  const before = [original, ...previous].find((candidate) => source.includes(candidate));
  if (!before || source.indexOf(before) !== source.lastIndexOf(before)) {
    throw new Error(`Pi TUI: could not locate ${name} in ${file}`);
  }
  patches.set(file, source.replace(before, () => replacement));
}

const imageIntersection = (line, column, width) =>
  `const extent = getImageLineExtent(${line});
        if (!extent || (${column} < extent.endCol && extent.startCol < ${column} + ${width}))`;
const tui = path.join(tuiDist, "tui.js");
const layout = path.join(tuiDist, "layout.js");
const compositeHeader = "export function compositeTuiLine(baseLine, overlayLine, startCol, overlayWidth, totalWidth) {";
const scrollbarHeader = "function replaceScrollbarCell(line, column, totalWidth, replacement, preserveTargetBackground) {";
const composedRow = "screen[box.rect.y] = compositeTuiLine(screen[box.rect.y] ?? \"\", cropped, box.rect.x, box.rect.width, totalWidth);";
const originalCrop = `if (box.rect.x === 0 && box.rect.width >= totalWidth)
                    screen[box.rect.y] = cropped;`;
const clippedCrop = `if (box.rect.y >= 0 && box.rect.y < screen.length) {
                    if (box.rect.x === 0 && box.rect.width >= totalWidth)
                        screen[box.rect.y] = cropped;
                    else if (box.rect.x >= 0 && box.rect.x < totalWidth && box.rect.width > 0)
                        ${composedRow}
                }`;

patch(tui, "image and sibling row",
  `${compositeHeader}
    if (isImageLine(baseLine))
        return baseLine;`,
  `${compositeHeader}
    if (isImageLine(baseLine)) {
        ${imageIntersection("baseLine", "startCol", "overlayWidth")}
            return baseLine;
    }`, [`${compositeHeader}
    if (isImageLine(baseLine)) {
        // Passthrough exists so overlays do not erase images; gate it on the
        // overlay actually intersecting the image rect, so a sibling column
        // (e.g. a side panel beside a transcript image) still paints its row.
        const extent = getImageLineExtent(baseLine);
        if (extent === undefined || (startCol < extent.endCol && extent.startCol < startCol + overlayWidth))
            return baseLine;
    }`]);

patch(layout, "image beside scrollbar",
  'getKittyImageMetadata, getMaxKittyImageRows, isImageLine } from "./terminal-image.js";',
  'getImageLineExtent, getKittyImageMetadata, getMaxKittyImageRows, isImageLine } from "./terminal-image.js";');
patch(layout, "image and scrollbar cell",
  `${scrollbarHeader}
    if (isImageLine(line))
        return line;`,
  `${scrollbarHeader}
    if (isImageLine(line)) {
        ${imageIntersection("line", "column", "1")}
            return line;
    }`);
patch(layout, "cropped image row", originalCrop, clippedCrop);

// Pi's CLI embeds its own copy of pi-tui. Patching just the standalone module
// changes extension imports and leaves the renderer in the CLI untouched.
if (fs.existsSync(bundleChunks)) {
  const files = fs.readdirSync(bundleChunks).filter((name) => name.endsWith(".js"))
    .map((name) => path.join(bundleChunks, name));
  const bundle = files.find((file) => fs.readFileSync(file, "utf8").includes("function compositeTuiLine("));
  if (!bundle) throw new Error("Pi TUI: could not locate the renderer in the CLI bundle");
  const bundledComposite = "function compositeTuiLine(baseLine,overlayLine,startCol,overlayWidth,totalWidth){";
  const bundledScrollbar = "function replaceScrollbarCell(line,column,totalWidth,replacement,preserveTargetBackground){";
  patch(bundle, "bundled image and sibling row",
    bundledComposite + "if(isImageLine(baseLine))return baseLine;",
    `${bundledComposite}if(isImageLine(baseLine)){
        ${imageIntersection("baseLine", "startCol", "overlayWidth")} return baseLine;
    }`);
  patch(bundle, "bundled image and scrollbar cell",
    bundledScrollbar + "if(isImageLine(line))return line;",
    `${bundledScrollbar}if(isImageLine(line)){
        ${imageIntersection("line", "column", "1")} return line;
    }`);
  patch(bundle, "bundled cropped image row",
    "box.rect.x===0&&box.rect.width>=totalWidth&&(screen[box.rect.y]=cropped)",
    `if (box.rect.y >= 0 && box.rect.y < screen.length) {
        if (box.rect.x === 0 && box.rect.width >= totalWidth) screen[box.rect.y] = cropped;
        else if (box.rect.x >= 0 && box.rect.x < totalWidth && box.rect.width > 0) ${composedRow}
    }`);
}

if (process.argv[3] === "--check") {
  if (patches.size > 0) {
    console.error(`Pi TUI: image compositor fix missing from ${[...patches.keys()].join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("Pi TUI: image compositor fix installed");
  }
  return;
}

for (const [file, source] of patches) {
  const temporary = `${file}.pi-config-${process.pid}`;
  try {
    fs.writeFileSync(temporary, source, { mode: fs.statSync(file).mode, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  console.log(`Pi TUI: patched ${file}`);
}
