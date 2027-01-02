import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// MinGW's libclang doesn't discover MSVC headers outside a Developer Prompt.
// Use the installed toolchain without changing the user's shell environment.
if (process.platform === "win32" && !process.env.INCLUDE) {
  const programs = process.env["ProgramFiles(x86)"];
  const vswhere = join(programs, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const kits = join(programs, "Windows Kits", "10", "Include");
  if (existsSync(vswhere) && existsSync(kits)) {
    const vs = execFileSync(vswhere, [
      "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property", "installationPath",
    ], { encoding: "utf8", windowsHide: true }).trim();
    const latest = (dir, header) => readdirSync(dir)
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map(version => join(dir, version))
      .find(path => existsSync(join(path, header)));
    if (vs) {
      const msvc = latest(join(vs, "VC", "Tools", "MSVC"), "include/vcruntime.h");
      const sdk = latest(kits, "ucrt/stdio.h");
      if (msvc && sdk) {
        process.env.BINDGEN_EXTRA_CLANG_ARGS_x86_64_pc_windows_msvc ??=
          `--target=x86_64-pc-windows-msvc -isystem "${join(sdk, "ucrt").replaceAll("\\", "/")}" ` +
          `-isystem "${join(msvc, "include").replaceAll("\\", "/")}"`;
      }
    }
  }
}

if (process.platform === "win32" && ["dev", "build"].includes(process.argv[2])) {
  const sdk = process.env.VULKAN_SDK || resolve("src-tauri/target/vk/Library");
  const files = ["bin/glslc.exe", "Lib/vulkan-1.lib", "Include/vulkan/vulkan.h"];
  if (process.env.ZENITH_CPU_ONLY !== "1" && files.every(file => existsSync(join(sdk, file)))) {
    process.env.VULKAN_SDK = sdk;
    process.env.PATH = join(sdk, "bin") + ";" + process.env.PATH;
    process.env.CMAKE_PROJECT_INCLUDE = resolve("scripts/whisper-vulkan.cmake").replaceAll("\\", "/");
    const end = process.argv.indexOf("--", 3);
    const pos = end < 0 ? process.argv.length : end;
    if (!process.argv.slice(3, pos).includes("vulkan")) {
      process.argv.splice(pos, 0, "--features", "vulkan");
    }
  }
}

await import("@tauri-apps/cli/tauri.js");
