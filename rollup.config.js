import terser from "@rollup/plugin-terser";
import typescript from "@rollup/plugin-typescript";
import dts from "rollup-plugin-dts";

function reader(browser) {
  const name = browser ? "index.browser" : "index";
  return {
    input: browser ? "src/index.browser.ts" : "src/index.node.ts",
    external: [/^node:/],
    output: [
      { file: `dist/esm/${name}.js`, format: "es", sourcemap: true },
      { file: `dist/cjs/${name}.cjs`, format: "cjs", sourcemap: true },
    ],
    plugins: [
      typescript({ moduleSuffixes: browser ? [".browser", ""] : [""] }),
      process.env.NODE_ENV === "production" && terser(),
    ],
  };
}

export default [
  reader(true),
  reader(false),
  { input: "src/index.node.ts", output: { file: "dist/index.d.ts", format: "es" }, plugins: [dts()] },
];
