import {readFileSync, realpathSync} from "node:fs";
import {resolveProduct} from "./description-graph.ts";

const [root, source, data] = process.argv.slice(2);
if (!root || !source) throw new Error("Usage: cli-product-context.ts PROJECT SOURCE [AUTHORIZED_DATA_ROOT]");
const path = realpathSync(source);
const result = resolveProduct({path, content: readFileSync(path, "utf8")}, realpathSync(root), {
  dataRepo: data && realpathSync(data),
});
if (result.omitted) console.error("Some optional product context was unavailable or outside limits.");
console.log(JSON.stringify(result, null, 2));
