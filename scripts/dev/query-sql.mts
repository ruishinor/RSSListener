// Print the AST and the compiled SQL for search queries. Usage: npx tsx scripts/dev/query-sql.mts 'carbon -tax' 'title:oil'
import { parseQuery } from "../../src/query/ast.ts";
import { compileSql } from "../../src/query/sql.ts";
const queries = process.argv.slice(2).length ? process.argv.slice(2) : ["carbon -tax", "oil -title:gas", "carbon NOT tax"];
for (const q of queries) {
  const ast = parseQuery(q);
  console.log(q, "\n  AST:", JSON.stringify(ast), "\n  SQL:", compileSql(ast, 1));
}
