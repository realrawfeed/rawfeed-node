// Marks dist/cjs as CommonJS, since the package itself is "type": "module".
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(path.join(__dirname, "..", "dist", "cjs", "package.json"), '{\n  "type": "commonjs"\n}\n');
