#!/usr/bin/env python3
"""Check the app-owned system bar path in a built Android App Bundle."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile


APP = "Lcom/tarobot/client/"
APPEARANCE = APP + "NativeAppearance;"
LEGACY_HELPER = "Landroidx/activity/EdgeToEdge;.enable:"
DEPRECATED_WINDOW_CALL = re.compile(
    r"L(?:android/view/Window|androidx/core/view/WindowCompat);\."
    r"(?:(?:get|set)(?:StatusBarColor|NavigationBarColor|NavigationBarDividerColor)"
    r"|(?:is|set)StatusBarContrastEnforced|setDecorFitsSystemWindows|enableEdgeToEdge):"
)
CLASS = re.compile(r"  Class descriptor\s+: '([^']+)'")
NAME = re.compile(r"      name\s+: '([^']+)'")
INSTRUCTION = re.compile(r"\|([\da-f]+): (.*)")
SDK_READ = re.compile(r"sget (v\d+), Landroid/os/Build\$VERSION;\.SDK_INT:I")
SDK_THRESHOLD = re.compile(r"const/16 (v\d+), #int 35\b")
CONST = re.compile(r"const/4 (v\d+),")
BRANCH = re.compile(r"if-ge (v\d+), (v\d+), ([\da-f]+)")


def read_app_methods(dexdump, dex_path):
    with subprocess.Popen(
        [dexdump, "-d", str(dex_path)], stdout=subprocess.PIPE, text=True, errors="replace"
    ) as process:
        owner = None
        method = None
        for line in process.stdout:
            if match := CLASS.match(line):
                if method is not None:
                    yield method
                owner = match[1] if match[1].startswith(APP) else None
                method = None
            elif owner and (match := NAME.match(line)):
                if method is not None:
                    yield method
                method = owner, match[1], []
            elif method is not None and (match := INSTRUCTION.search(line)):
                method[2].append((int(match[1], 16), match[2]))
        if method is not None:
            yield method
        if process.wait():
            raise ValueError(f"dexdump failed for {dex_path.name}")


def below_api_35(instructions, call_address):
    # D8 emits SDK_INT >= 35 as a forward jump over the legacy block.
    for index, (read, threshold) in enumerate(zip(instructions, instructions[1:])):
        sdk = SDK_READ.match(read[1])
        limit = SDK_THRESHOLD.match(threshold[1])
        if not (sdk and limit):
            continue
        registers = sdk[1], limit[1]
        for address, instruction in instructions[index + 2:]:
            # D8 may preload shared constants into unrelated registers.
            constant = CONST.match(instruction)
            if constant and constant[1] not in registers:
                continue
            branch = BRANCH.match(instruction)
            return bool(
                branch and registers == (branch[1], branch[2])
                and address < call_address < int(branch[3], 16)
            )
    return False


def check_bundle(bundle, dexdump):
    failures = []
    legacy_calls = 0
    with ZipFile(bundle) as archive, TemporaryDirectory() as directory:
        dex_files = [name for name in archive.namelist() if re.fullmatch(r"[^/]+/dex/classes\d*\.dex", name)]
        if not dex_files:
            raise ValueError("Bundle contains no module DEX files")
        dex_path = Path(directory, "classes.dex")
        for name in dex_files:
            with archive.open(name) as source, dex_path.open("wb") as target:
                shutil.copyfileobj(source, target)
            for owner, method, instructions in read_app_methods(dexdump, dex_path):
                for address, instruction in instructions:
                    invokes = instruction.startswith("invoke")
                    if (invokes and DEPRECATED_WINDOW_CALL.search(instruction)) or (
                        instruction.startswith("iput")
                        and "Landroid/view/WindowManager$LayoutParams;.layoutInDisplayCutoutMode:" in instruction
                    ):
                        failures.append(f"{owner} {method}: {instruction}")
                    if invokes and LEGACY_HELPER in instruction:
                        legacy_calls += 1
                        if (owner, method) != (APPEARANCE, "apply") or not below_api_35(instructions, address):
                            failures.append(f"{owner} {method}: EdgeToEdge.enable must be guarded below API 35")
    if legacy_calls != 1:
        failures.append(f"Expected one legacy EdgeToEdge.enable call, found {legacy_calls}")
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--dexdump", required=True, help="Android SDK build-tools dexdump executable")
    args = parser.parse_args()
    failures = check_bundle(args.bundle, args.dexdump)
    if failures:
        parser.exit(1, "\n".join(failures) + "\n")
    print("App-owned DEX uses EdgeToEdge.enable only below API 35.")


if __name__ == "__main__":
    main()
