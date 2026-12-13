import type { NextConfig } from "next";

// 向量模型的运行时（onnxruntime-node）由 @huggingface/transformers 通过 createRequire 动态加载，
// 并按平台加载原生库且以 CommonJS 方式加载 onnxruntime-common，静态追踪找不到，要点名带上；只带当前平台的原生库
const ONNX_RUNTIME = [
  "./src/lib/claims/embedding-worker.mjs",
  "./node_modules/@huggingface/transformers/dist/transformers.node.mjs",
  "./node_modules/@huggingface/transformers/package.json",
  "./node_modules/.pnpm/@huggingface+transformers@*/node_modules/onnxruntime-node/package.json",
  "./node_modules/.pnpm/@huggingface+transformers@*/node_modules/onnxruntime-node/dist/**/*",
  `./node_modules/.pnpm/@huggingface+transformers@*/node_modules/onnxruntime-node/bin/napi-v6/${process.platform}/${process.arch}/**/*`,
  "./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/package.json",
  "./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/dist/**/*",
  `./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/${process.platform}/${process.arch}/**/*`,
  "./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-common/package.json",
  "./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-common/dist/cjs/package.json",
  "./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-common/dist/cjs/**/*.js",
];
const OTHER_ONNX_BINARIES = (
  [
    ["darwin", "arm64"],
    ["linux", "arm64"],
    ["linux", "x64"],
    ["win32", "arm64"],
    ["win32", "x64"],
  ] as const
)
  .filter(([platform, arch]) => platform !== process.platform || arch !== process.arch)
  .map(([platform, arch]) => `./node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/**/*`);

// @huggingface/transformers 在 Node 侧入口会静态 import("sharp")；
// sharp 原生模块依赖同目录下的 libvips DLL（Windows）或经由 pnpm 软链定位的 @img/sharp-libvips-<platform>-<arch>（Linux/macOS）
const SHARP_PLATFORM = `${process.platform}-${process.arch}`;
const SHARP_RUNTIME = [
  `./node_modules/.pnpm/sharp@*/node_modules/@img/sharp-${SHARP_PLATFORM}/lib/**/*`,
  `./node_modules/.pnpm/@img+sharp-${SHARP_PLATFORM}@*/node_modules/@img/sharp-${SHARP_PLATFORM}/lib/**/*`,
  `./node_modules/.pnpm/@img+sharp-${SHARP_PLATFORM}@*/node_modules/@img/sharp-libvips-${SHARP_PLATFORM}/**/*`,
  `./node_modules/.pnpm/sharp@*/node_modules/@img/sharp-libvips-${SHARP_PLATFORM}/**/*`,
  `./node_modules/.pnpm/@img+sharp-libvips-${SHARP_PLATFORM}@*/node_modules/@img/sharp-libvips-${SHARP_PLATFORM}/**/*`,
];

const PDFJS_RUNTIME = ["./node_modules/pdfjs-dist/**/*", "./node_modules/@napi-rs/**/*"];

const nextConfig: NextConfig = {
  // Docker builds opt in; platform adapters keep their existing output format.
  output: process.env.DEPLOY_OUTPUT === "standalone" ? "standalone" : undefined,
  poweredByHeader: false,
  cacheComponents: true,
  partialPrefetching: true,
  serverExternalPackages: ["pdfjs-dist", "@napi-rs/canvas", "yauzl", "saxes", "@huggingface/transformers", "onnxruntime-node", "sharp"],
  outputFileTracingIncludes: {
    "/api/import": PDFJS_RUNTIME,
    "/api/claims": [...ONNX_RUNTIME, ...SHARP_RUNTIME, ...PDFJS_RUNTIME],
    "/api/mcp": [...ONNX_RUNTIME, ...SHARP_RUNTIME, ...PDFJS_RUNTIME],
  },
  // 模型文件（约 135 MB）由 Dockerfile 单独复制到运行镜像，不随路由打包再带一份；同时排除非当前平台的 ONNX 原生库
  outputFileTracingExcludes: {
    "*": ["./models/**/*", ...OTHER_ONNX_BINARIES],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
