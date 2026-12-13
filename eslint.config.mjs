import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // 本机部署与验收产生的目录（已在 .gitignore 中），不属于源码
    "output/**",
    ".playwright-cli/**",
    // 浏览器端扫描版 PDF 渲染按需加载的自托管 PDF.js worker（来自 node_modules/pdfjs-dist）
    "public/pdf.worker.min.mjs",
  ]),
]);

export default eslintConfig;
